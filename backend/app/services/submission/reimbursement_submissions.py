"""Lock drafts and advance durable OA submission states under revision and lease checks."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, replace
from datetime import UTC, datetime, time, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import exists, func, select, tuple_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy.sql import ColumnElement

from app.core.errors import ApiError
from app.integrations.dingtalk.client import (
    MAX_OA_PROCESS_INSTANCE_ID_LENGTH,
    normalize_workflow_identifier,
)
from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementDraftFileStatus,
    ReimbursementDraftStatus,
    ReimbursementSubmission,
    ReimbursementSubmissionStatus,
    ReimbursementUpload,
    ReimbursementUploadRole,
    ReimbursementUploadStatus,
    new_uuid,
    utc_now,
)
from app.services.materials.reimbursement_quota import SubmissionLease
from app.services.reimbursement.general_reimbursement import (
    general_options,
    get_general_catalog,
    require_current_subject_categories,
)
from app.services.reimbursement.reimbursement_drafts import (
    DraftActor,
    require_general_draft_options,
)
from app.services.sessions import SessionIdentity
from app.services.submission.reimbursement_submission_guards import (
    PRE_COMMIT_UPLOAD_STATUSES,
    ReimbursementSubmissionConflict,
    lease_conditions,
    naive_utc,
    require_positive_integer,
    required_text,
)

_SHA256 = re.compile(r"[0-9a-f]{64}")
_RETRYABLE_STATUSES = frozenset(
    {
        ReimbursementSubmissionStatus.VALIDATING.value,
        ReimbursementSubmissionStatus.GENERATING_EXCEL.value,
        ReimbursementSubmissionStatus.UPLOADING.value,
        ReimbursementSubmissionStatus.VERIFYING.value,
        ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value,
    }
)
_NORMAL_TRANSITIONS = {
    ReimbursementSubmissionStatus.QUEUED.value: {
        ReimbursementSubmissionStatus.VALIDATING.value,
    },
    ReimbursementSubmissionStatus.VALIDATING.value: {
        ReimbursementSubmissionStatus.GENERATING_EXCEL.value,
    },
    ReimbursementSubmissionStatus.GENERATING_EXCEL.value: {
        ReimbursementSubmissionStatus.UPLOADING.value,
    },
}
_TERMINAL_STATUSES = frozenset(
    {
        ReimbursementSubmissionStatus.SUBMITTED.value,
        ReimbursementSubmissionStatus.FAILED_FINAL.value,
        ReimbursementSubmissionStatus.MANUAL_REVIEW.value,
    }
)
_NO_LIVE_REMOTE_UPLOAD_STATUSES = PRE_COMMIT_UPLOAD_STATUSES | {
    ReimbursementUploadStatus.CLEANED.value,
    ReimbursementUploadStatus.DISCARDED.value,
}


@dataclass(frozen=True, slots=True)
class SubmissionCreateResult:
    submission_id: str
    status: str
    status_version: int
    created: bool
    idempotency_matched: bool


def _require_bundle_manifest(
    submission: ReimbursementSubmission, uploads: list[ReimbursementUpload]
) -> None:
    expected = [
        (ReimbursementUploadRole.GENERATED_PDF.value, 0),
        (ReimbursementUploadRole.GENERATED_EXCEL.value, 1),
    ]
    if submission.snapshot_version >= 10:
        from app.services.oa.oa_reimbursement_payload import (
            generated_upload_manifest,
            parse_snapshot,
        )

        snapshot = parse_snapshot(
            submission.form_snapshot_json,
            expected_sha256=submission.snapshot_sha256,
        )
        if snapshot.snapshot_version != submission.snapshot_version:
            raise ReimbursementSubmissionConflict("submission snapshot version mismatch")
        expected = [(role.value, order) for role, order in generated_upload_manifest(snapshot)]
    if [
        (item.role, item.sort_order) for item in sorted(uploads, key=lambda item: item.sort_order)
    ] != expected:
        raise ReimbursementSubmissionConflict("submission uploads must match its frozen manifest")


def create_submission(
    database: Session,
    *,
    actor: DraftActor,
    draft_id: str,
    expected_revision: int,
    originator_union_id: str,
    originator_name: str,
    idempotency_key: str,
    snapshot_version: int,
    schema_fingerprint: str,
    form_snapshot_json: str,
    snapshot_sha256: str,
    session_identity: SessionIdentity | None = None,
    now: datetime | None = None,
) -> SubmissionCreateResult:
    """Lock one review-ready draft and persist its immutable submit snapshot.

    The caller must build ``form_snapshot_json`` from the same Session directly
    before this call. This function performs the draft CAS and submission insert
    in one transaction, then commits it. Source files remain draft records; only
    generated files from the frozen manifest become remote uploads.
    """

    _require_actor(actor)
    actor.require_current_access(database)
    if session_identity is not None:
        session_identity.require_active(database)
    normalized_draft_id = required_text(draft_id, maximum=36)
    idempotency_hash = _idempotency_hash(idempotency_key)

    existing = _owned_submission_for_draft(
        database,
        actor=actor,
        draft_id=normalized_draft_id,
    )
    if existing is not None:
        return _create_result(existing, created=False, idempotency_hash=idempotency_hash)

    # A draft is a one-shot submission boundary.  Only validate creation-only
    # inputs after the existing lookup so a refresh can recover the durable
    # submission even when its stale page no longer has a usable snapshot or
    # expected draft revision.
    require_positive_integer(expected_revision, name="expected_revision")
    require_positive_integer(snapshot_version, name="snapshot_version")
    _require_sha256(schema_fingerprint)
    normalized_union_id = required_text(originator_union_id, maximum=128)
    normalized_name = required_text(originator_name, maximum=128)
    canonical_snapshot = _validated_json_snapshot(
        form_snapshot_json,
        snapshot_sha256,
        field_name="submission snapshot",
    )
    created_at = naive_utc(now) if now is not None else utc_now()

    draft = database.scalar(
        select(ReimbursementDraft).where(
            ReimbursementDraft.id == normalized_draft_id,
            ReimbursementDraft.corp_id == actor.corp_id,
            ReimbursementDraft.owner_user_id == actor.user_id,
            ReimbursementDraft.operator_user_id == actor.operator_user_id,
        )
    )
    if draft is None:
        raise _draft_not_found_error()
    _require_review_ready_draft(
        draft,
        expected_revision=expected_revision,
        now=created_at,
    )
    source_files = database.scalars(
        select(ReimbursementDraftFile)
        .where(
            ReimbursementDraftFile.draft_id == draft.id,
            ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
        )
        .order_by(ReimbursementDraftFile.sort_order, ReimbursementDraftFile.id)
    ).all()
    excel_only = False
    snapshot = None
    if snapshot_version >= 10:
        from app.services.oa.oa_reimbursement_payload import parse_snapshot

        snapshot = parse_snapshot(canonical_snapshot, expected_sha256=snapshot_sha256)
        if (
            snapshot.snapshot_version != snapshot_version
            or snapshot.draft_id != draft.id
            or snapshot.draft_revision != expected_revision
            or (
                snapshot.oa_initiator is not None
                and snapshot.oa_initiator.user_id != actor.operator_user_id
            )
        ):
            raise ReimbursementSubmissionConflict("submission snapshot identity mismatch")
        excel_only = snapshot.attachment_mode == "excel_only"
        if excel_only and source_files:
            raise ReimbursementSubmissionConflict("Excel-only snapshot cannot omit source files")
    if not source_files and not excel_only:
        raise ApiError(
            "REIMBURSEMENT_DRAFT_NOT_READY",
            "请先上传至少一个有效附件",
            409,
        )
    for source in source_files:
        if source.size_bytes is None or source.sha256 is None:
            raise ApiError(
                "REIMBURSEMENT_DRAFT_CORRUPTED",
                "草稿附件数据损坏，请联系管理员",
                500,
            )

    submission_id = new_uuid()
    try:
        claimed = database.execute(
            update(ReimbursementDraft)
            .where(
                ReimbursementDraft.id == draft.id,
                ReimbursementDraft.corp_id == actor.corp_id,
                ReimbursementDraft.owner_user_id == actor.user_id,
                ReimbursementDraft.operator_user_id == actor.operator_user_id,
                ReimbursementDraft.revision == expected_revision,
                ReimbursementDraft.status == ReimbursementDraftStatus.REVIEW_READY.value,
                ReimbursementDraft.locked_at.is_(None),
                ReimbursementDraft.workspace_retired.is_(False),
                ReimbursementDraft.recovery_pending.is_(False),
                ReimbursementDraft.expires_at > created_at,
                ~exists(
                    select(ReimbursementSubmission.id).where(
                        ReimbursementSubmission.draft_id == ReimbursementDraft.id
                    )
                ),
            )
            .values(
                status=ReimbursementDraftStatus.LOCKED.value,
                revision=expected_revision + 1,
                locked_at=created_at,
                updated_at=created_at,
            )
            .execution_options(synchronize_session=False)
        )
        if claimed.rowcount != 1:
            database.rollback()
            existing = _owned_submission_for_draft(
                database,
                actor=actor,
                draft_id=normalized_draft_id,
            )
            if existing is not None:
                return _create_result(
                    existing,
                    created=False,
                    idempotency_hash=idempotency_hash,
                )
            _raise_current_draft_conflict(
                database,
                actor=actor,
                draft_id=normalized_draft_id,
                expected_revision=expected_revision,
                now=created_at,
            )

        if draft.kind == "general":
            # Validate under the CAS write lock. A stale binding or inactive option
            # must leave the draft editable and prevent enqueueing the snapshot.
            catalog = get_general_catalog(database)
            require_general_draft_options(draft, catalog)
            if snapshot is None or snapshot.kind != "general":
                raise ReimbursementSubmissionConflict("submission snapshot kind mismatch")
            require_current_subject_categories(
                general_options(catalog, "subjects"),
                ((item.subject_value, item.category) for item in snapshot.input.items),
            )
        # Check the caller again while holding the draft CAS write lock.
        if session_identity is not None:
            session_identity.require_active(database)
        actor.require_current_access(database)
        if snapshot is not None:
            from app.services.oa.oa_reimbursement_payload import (
                number_submission_snapshot,
                require_current_subsidies,
                require_current_travel_template,
                serialize_snapshot,
            )
            from app.services.oa.oa_reimbursement_payload import (
                snapshot_sha256 as calculate_snapshot_sha256,
            )

            if draft.kind == "travel":
                require_current_travel_template(database, draft, snapshot)
            if snapshot_version >= 11:
                require_current_subsidies(database, snapshot)

            # The successful draft CAS above holds SQLite's write lock until commit.
            # Submission audit rows are retained even after failure or file cleanup;
            # counting all kinds/operators here therefore never reuses an issued number.
            shanghai = ZoneInfo("Asia/Shanghai")
            submission_date = created_at.replace(tzinfo=UTC).astimezone(shanghai).date()
            start = (
                datetime.combine(submission_date, time.min, shanghai)
                .astimezone(UTC)
                .replace(tzinfo=None)
            )
            end = start + timedelta(days=1)
            issued = (
                database.scalar(
                    select(func.count(ReimbursementSubmission.id)).where(
                        ReimbursementSubmission.corp_id == actor.corp_id,
                        ReimbursementSubmission.originator_user_id == actor.user_id,
                        ReimbursementSubmission.created_at >= start,
                        ReimbursementSubmission.created_at < end,
                    )
                )
                or 0
            )
            snapshot = number_submission_snapshot(
                snapshot, submission_date=submission_date, sequence=issued + 1
            )
            canonical_snapshot = serialize_snapshot(snapshot)
            snapshot_sha256 = calculate_snapshot_sha256(snapshot)
            snapshot_version = snapshot.snapshot_version
        submission = ReimbursementSubmission(
            id=submission_id,
            draft_id=draft.id,
            corp_id=actor.corp_id,
            originator_user_id=actor.user_id,
            operator_user_id=actor.operator_user_id,
            originator_union_id=normalized_union_id,
            originator_name=normalized_name,
            department_id=draft.department_id,
            department_name=draft.department_name,
            template_process_code=draft.template_process_code,
            template_config_version=draft.template_config_version,
            schema_fingerprint=schema_fingerprint,
            snapshot_version=snapshot_version,
            form_snapshot_json=canonical_snapshot,
            related_instance_ids_json=draft.related_instance_ids_json,
            snapshot_sha256=snapshot_sha256,
            idempotency_key_hash=idempotency_hash,
            status=ReimbursementSubmissionStatus.QUEUED.value,
            resume_status=None,
            status_version=1,
            attempt_count=0,
            reconciliation_attempt_count=0,
            next_attempt_at=created_at,
            created_at=created_at,
            updated_at=created_at,
        )
        database.add(submission)
        database.flush()
        database.commit()
        database.expire_all()
    except IntegrityError as exc:
        database.rollback()
        existing = _owned_submission_for_draft(
            database,
            actor=actor,
            draft_id=normalized_draft_id,
        )
        if existing is None:
            raise ReimbursementSubmissionConflict("submission creation lost its draft CAS") from exc
        return _create_result(existing, created=False, idempotency_hash=idempotency_hash)
    except Exception:
        database.rollback()
        raise

    return SubmissionCreateResult(
        submission_id=submission_id,
        status=ReimbursementSubmissionStatus.QUEUED.value,
        status_version=1,
        created=True,
        idempotency_matched=True,
    )


# Keep the API's idempotent name with the same signature as the transaction.
create_or_get_submission = create_submission


def require_owned_submission(
    database: Session,
    *,
    actor: DraftActor,
    submission_id: str,
    allow_submitted_beneficiary: bool = False,
) -> ReimbursementSubmission:
    _require_actor(actor)
    actor.require_current_access(database)
    normalized_id = required_text(submission_id, maximum=36)
    submission = database.scalar(
        select(ReimbursementSubmission).where(
            ReimbursementSubmission.id == normalized_id,
            ReimbursementSubmission.corp_id == actor.corp_id,
            ReimbursementSubmission.originator_user_id == actor.user_id,
            _submission_operator_scope(
                actor, allow_submitted_beneficiary=allow_submitted_beneficiary
            ),
        )
    )
    if submission is None:
        raise ApiError("REIMBURSEMENT_SUBMISSION_NOT_FOUND", "提交记录不存在", 404)
    return submission


def find_owned_submission_for_draft(
    database: Session,
    *,
    actor: DraftActor,
    draft_id: str,
    allow_submitted_beneficiary: bool = False,
) -> ReimbursementSubmission | None:
    """Find the one-shot submission before rebuilding a now-locked snapshot."""

    _require_actor(actor)
    actor.require_current_access(database)
    normalized_draft_id = required_text(draft_id, maximum=36)
    return _owned_submission_for_draft(
        database,
        actor=actor,
        draft_id=normalized_draft_id,
        allow_submitted_beneficiary=allow_submitted_beneficiary,
    )


def reschedule_oa_reconciliation(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    next_attempt_at: datetime,
    error_code: str,
    error_message: str,
    now: datetime | None = None,
) -> int:
    normalized_worker = required_text(worker_id, maximum=128)
    released_at = naive_utc(now) if now is not None else utc_now()
    new_version = lease.expected_status_version + 1
    result = database.execute(
        update(ReimbursementSubmission)
        .where(
            *lease_conditions(lease, worker_id=normalized_worker, now=released_at),
            ReimbursementSubmission.status == ReimbursementSubmissionStatus.RECONCILING.value,
        )
        .values(
            status_version=new_version,
            next_attempt_at=naive_utc(next_attempt_at),
            last_error_code=required_text(error_code, maximum=128),
            last_error_message=required_text(error_message, maximum=500),
            lease_owner=None,
            lease_token=None,
            lease_expires_at=None,
            updated_at=released_at,
        )
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        database.rollback()
        raise ReimbursementSubmissionConflict("submission lease is stale or expired")
    database.commit()
    database.expire_all()
    return new_version


def advance_submission(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    to_status: ReimbursementSubmissionStatus,
    now: datetime | None = None,
) -> SubmissionLease:
    if not isinstance(to_status, ReimbursementSubmissionStatus):
        raise ValueError("to_status is invalid")
    changed_at = naive_utc(now) if now is not None else utc_now()
    current = _require_leased_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
    )
    if to_status.value not in _NORMAL_TRANSITIONS.get(current.status, set()):
        raise ValueError(f"unsafe submission transition {current.status} -> {to_status.value}")
    return _leased_submission_update(
        database,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "status": to_status.value,
            "resume_status": None,
            "next_attempt_at": None,
            "last_error_code": None,
            "last_error_message": None,
        },
    )


def checkpoint_oa_create(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    oa_request_json: str,
    oa_request_hash: str,
    reconciliation_deadline_at: datetime,
    now: datetime | None = None,
) -> SubmissionLease:
    """Persist the exact OA command before invoking the non-idempotent create API."""

    started_at = naive_utc(now) if now is not None else utc_now()
    deadline = naive_utc(reconciliation_deadline_at)
    if deadline <= started_at:
        raise ValueError("reconciliation_deadline_at must be in the future")
    canonical_request = _validated_json_snapshot(
        oa_request_json,
        oa_request_hash,
        field_name="OA request",
    )
    current = _require_leased_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=started_at,
    )
    if current.status != ReimbursementSubmissionStatus.UPLOADING.value:
        raise ValueError("OA create can only start after uploads complete")
    uploads = database.scalars(
        select(ReimbursementUpload).where(
            ReimbursementUpload.submission_id == current.id,
            ReimbursementUpload.draft_id == current.draft_id,
        )
    ).all()
    if not uploads or not any(
        item.role == ReimbursementUploadRole.GENERATED_EXCEL.value for item in uploads
    ):
        raise ReimbursementSubmissionConflict(
            "OA create requires an original/generated upload manifest"
        )
    _require_bundle_manifest(current, uploads)
    if any(item.upload_status != ReimbursementUploadStatus.COMMITTED.value for item in uploads):
        raise ReimbursementSubmissionConflict("OA create requires every upload to be committed")
    return _leased_submission_update(
        database,
        lease=lease,
        worker_id=worker_id,
        now=started_at,
        values={
            "status": ReimbursementSubmissionStatus.OA_CREATING.value,
            "oa_create_started_at": started_at,
            "oa_request_json": canonical_request,
            "oa_request_hash": oa_request_hash,
            "reconciliation_deadline_at": deadline,
            "next_attempt_at": None,
            "last_error_code": None,
            "last_error_message": None,
        },
    )


def mark_oa_create_uncertain(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    error_code: str,
    error_message: str,
    now: datetime | None = None,
) -> SubmissionLease:
    changed_at = naive_utc(now) if now is not None else utc_now()
    current = _require_leased_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
    )
    if current.status != ReimbursementSubmissionStatus.OA_CREATING.value:
        raise ValueError("only OA_CREATING can enter reconciliation")
    return _leased_submission_update(
        database,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "status": ReimbursementSubmissionStatus.RECONCILING.value,
            "next_attempt_at": None,
            "last_error_code": required_text(error_code, maximum=128),
            "last_error_message": required_text(error_message, maximum=500),
        },
    )


def record_oa_instance(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    process_instance_id: str,
    now: datetime | None = None,
) -> SubmissionLease:
    changed_at = naive_utc(now) if now is not None else utc_now()
    current = _require_leased_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
    )
    if current.status not in {
        ReimbursementSubmissionStatus.OA_CREATING.value,
        ReimbursementSubmissionStatus.RECONCILING.value,
    }:
        raise ValueError("OA instance can only be recorded after create or reconciliation")
    instance_id = normalize_workflow_identifier(
        process_instance_id, max_length=MAX_OA_PROCESS_INSTANCE_ID_LENGTH,
    )
    if instance_id is None:
        raise ApiError("OA_INSTANCE_ID_INVALID", "钉钉返回的审批编号无效，请人工核对", 502)
    try:
        return _leased_submission_update(
            database,
            lease=lease,
            worker_id=worker_id,
            now=changed_at,
            values={
                "status": ReimbursementSubmissionStatus.VERIFYING.value,
                "process_instance_id": instance_id,
                "next_attempt_at": None,
                "last_error_code": None,
                "last_error_message": None,
            },
        )
    except IntegrityError:
        database.rollback()
        if database.scalar(select(ReimbursementSubmission.id).where(
            ReimbursementSubmission.process_instance_id == instance_id,
            ReimbursementSubmission.id != lease.submission_id,
        )) is not None:
            raise ApiError(
                "OA_INSTANCE_ALREADY_BOUND", "该审批编号已关联其他提交记录，请人工核对", 409,
            ) from None
        raise


def complete_verified_submission(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    process_instance_id: str,
    business_id: str,
    approval_url: str | None,
    now: datetime | None = None,
) -> int:
    """Finish strict readback and link the frozen attachment manifest in one transaction."""

    submitted_at = naive_utc(now) if now is not None else utc_now()
    current = _require_leased_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=submitted_at,
    )
    if current.status != ReimbursementSubmissionStatus.VERIFYING.value:
        raise ValueError("only a verified OA can be submitted")
    if current.process_instance_id != process_instance_id:
        raise ReimbursementSubmissionConflict("verified OA identity changed")
    uploads = database.scalars(
        select(ReimbursementUpload).where(
            ReimbursementUpload.submission_id == current.id,
            ReimbursementUpload.draft_id == current.draft_id,
        )
    ).all()
    allowed_upload_statuses = {
        ReimbursementUploadStatus.COMMITTED.value,
        ReimbursementUploadStatus.LINKED.value,
    }
    if not uploads or any(item.upload_status not in allowed_upload_statuses for item in uploads):
        raise ReimbursementSubmissionConflict(
            "submission cannot finish before every attachment is committed"
        )
    _require_bundle_manifest(current, uploads)
    normalized_business_id = normalize_workflow_identifier(business_id, max_length=128)
    if normalized_business_id is None:
        raise ApiError(
            "OA_READBACK_BUSINESS_ID_INVALID", "钉钉返回的业务编号无法保存，请人工核对", 502,
        )
    try:
        normalized_approval_url = required_text(approval_url, maximum=2048)
    except ValueError:
        raise ApiError(
            "OA_READBACK_APPROVAL_URL_INVALID", "审批链接无法保存，请联系管理员核对", 502,
        ) from None
    values: dict[str, object] = {
        "business_id": normalized_business_id,
        "approval_url": normalized_approval_url,
        "submitted_at": submitted_at,
        "last_error_code": None,
        "last_error_message": None,
    }
    committed = [
        (item.id, item.status_version) for item in uploads
        if item.upload_status == ReimbursementUploadStatus.COMMITTED.value
    ]
    try:
        if committed:
            result = database.execute(
                update(ReimbursementUpload)
                .where(
                    ReimbursementUpload.submission_id == lease.submission_id,
                    ReimbursementUpload.upload_status == ReimbursementUploadStatus.COMMITTED.value,
                    tuple_(ReimbursementUpload.id, ReimbursementUpload.status_version)
                    .in_(committed),
                    exists(select(ReimbursementSubmission.id).where(
                        *lease_conditions(lease, worker_id=worker_id, now=submitted_at)
                    )),
                )
                .values(
                    upload_status=ReimbursementUploadStatus.LINKED.value,
                    status_version=ReimbursementUpload.status_version + 1,
                    linked_at=submitted_at,
                    updated_at=submitted_at,
                )
                .execution_options(synchronize_session=False)
            )
            if result.rowcount != len(committed):
                raise ReimbursementSubmissionConflict("upload checkpoint changed")
        return _finish_submission(
            database,
            lease=lease,
            worker_id=worker_id,
            now=submitted_at,
            status=ReimbursementSubmissionStatus.SUBMITTED,
            values=values,
        )
    except Exception:
        database.rollback()
        raise


def fail_submission_retryable(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    next_attempt_at: datetime,
    error_code: str,
    error_message: str,
    now: datetime | None = None,
) -> int:
    failed_at = naive_utc(now) if now is not None else utc_now()
    retry_at = naive_utc(next_attempt_at)
    if retry_at <= failed_at:
        raise ValueError("next_attempt_at must be in the future")
    current = _require_leased_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=failed_at,
    )
    if current.status not in _RETRYABLE_STATUSES:
        raise ValueError(f"{current.status} is not a safely retryable submission phase")
    return _finish_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=failed_at,
        status=ReimbursementSubmissionStatus.FAILED_RETRYABLE,
        values={
            "resume_status": current.status,
            "next_attempt_at": retry_at,
            "last_error_code": required_text(error_code, maximum=128),
            "last_error_message": required_text(error_message, maximum=500),
        },
    )


def fail_submission_final(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    error_code: str,
    error_message: str,
    now: datetime | None = None,
) -> int:
    failed_at = naive_utc(now) if now is not None else utc_now()
    current = _require_leased_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=failed_at,
    )
    if current.status in {
        ReimbursementSubmissionStatus.OA_CREATING.value,
        ReimbursementSubmissionStatus.RECONCILING.value,
        ReimbursementSubmissionStatus.VERIFYING.value,
    }:
        raise ValueError("an OA create result cannot be collapsed into final failure")
    unsafe_remote = database.scalar(
        select(ReimbursementUpload.id)
        .where(
            ReimbursementUpload.submission_id == current.id,
            ReimbursementUpload.upload_status.not_in(_NO_LIVE_REMOTE_UPLOAD_STATUSES),
        )
        .limit(1)
    )
    if unsafe_remote is not None:
        raise ReimbursementSubmissionConflict(
            "committed or uncertain remote files require cleanup or manual review"
        )
    return _finish_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=failed_at,
        status=ReimbursementSubmissionStatus.FAILED_FINAL,
        values={
            "last_error_code": required_text(error_code, maximum=128),
            "last_error_message": required_text(error_message, maximum=500),
        },
    )


def mark_submission_manual_review(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    error_code: str,
    error_message: str,
    now: datetime | None = None,
) -> int:
    changed_at = naive_utc(now) if now is not None else utc_now()
    current = _require_leased_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
    )
    if current.status in _TERMINAL_STATUSES:
        raise ValueError("terminal submission cannot enter manual review")
    return _finish_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        status=ReimbursementSubmissionStatus.MANUAL_REVIEW,
        values={
            "last_error_code": required_text(error_code, maximum=128),
            "last_error_message": required_text(error_message, maximum=500),
        },
    )


def begin_orphan_cleanup(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    confirmation_code: str,
    confirmed_by_user_id: str | None = None,
    now: datetime | None = None,
) -> SubmissionLease:
    confirmed_at = naive_utc(now) if now is not None else utc_now()
    current = _require_leased_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=confirmed_at,
    )
    if current.status not in {
        ReimbursementSubmissionStatus.UPLOADING.value,
        ReimbursementSubmissionStatus.OA_CREATING.value,
        ReimbursementSubmissionStatus.RECONCILING.value,
    }:
        raise ValueError("orphan cleanup requires a confirmed pre-instance state")
    uncertain_upload = database.scalar(
        select(ReimbursementUpload.id)
        .where(
            ReimbursementUpload.submission_id == current.id,
            ReimbursementUpload.upload_status.in_(
                {
                    ReimbursementUploadStatus.COMMITTING.value,
                    ReimbursementUploadStatus.COMMIT_UNCERTAIN.value,
                }
            ),
        )
        .limit(1)
    )
    if uncertain_upload is not None:
        raise ReimbursementSubmissionConflict(
            "an uncertain file commit cannot enter automatic cleanup"
        )
    values: dict[str, object] = {
        "status": ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value,
        "orphan_confirmed_at": confirmed_at,
        "orphan_confirmation_code": required_text(confirmation_code, maximum=128),
        "last_error_code": None,
        "last_error_message": None,
    }
    if confirmed_by_user_id is not None:
        values["orphan_confirmed_by_user_id"] = required_text(
            confirmed_by_user_id,
            maximum=128,
        )
    return _leased_submission_update(
        database,
        lease=lease,
        worker_id=worker_id,
        now=confirmed_at,
        values=values,
    )


def complete_orphan_cleanup(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    error_code: str,
    error_message: str,
    now: datetime | None = None,
) -> int:
    completed_at = naive_utc(now) if now is not None else utc_now()
    current = _require_leased_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=completed_at,
    )
    if current.status != ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value:
        raise ValueError("only ORPHAN_CLEANUP can finish cleanup")
    outstanding = database.scalar(
        select(ReimbursementUpload.id)
        .where(
            ReimbursementUpload.submission_id == current.id,
            ReimbursementUpload.upload_status.not_in(_NO_LIVE_REMOTE_UPLOAD_STATUSES),
        )
        .limit(1)
    )
    if outstanding is not None:
        raise ReimbursementSubmissionConflict("orphan cleanup still has live remote files")
    return _finish_submission(
        database,
        lease=lease,
        worker_id=worker_id,
        now=completed_at,
        status=ReimbursementSubmissionStatus.FAILED_FINAL,
        values={
            "last_error_code": required_text(error_code, maximum=128),
            "last_error_message": required_text(error_message, maximum=500),
        },
    )


def _require_leased_submission(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    now: datetime,
) -> ReimbursementSubmission:
    normalized_worker = required_text(worker_id, maximum=128)
    submission = database.scalar(
        select(ReimbursementSubmission).where(
            *lease_conditions(lease, worker_id=normalized_worker, now=now)
        )
    )
    if submission is None:
        database.rollback()
        raise ReimbursementSubmissionConflict("submission lease is stale or expired")
    return submission


def _leased_submission_update(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    now: datetime,
    values: dict[str, object],
) -> SubmissionLease:
    normalized_worker = required_text(worker_id, maximum=128)
    new_version = lease.expected_status_version + 1
    if any(
        forbidden in values
        for forbidden in {
            "id",
            "corp_id",
            "originator_user_id",
            "operator_user_id",
            "status_version",
            "lease_owner",
            "lease_token",
            "lease_expires_at",
            "updated_at",
        }
    ):
        raise ValueError("unsafe leased submission update")
    result = database.execute(
        update(ReimbursementSubmission)
        .where(*lease_conditions(lease, worker_id=normalized_worker, now=now))
        .values(**values, status_version=new_version, updated_at=now)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        database.rollback()
        raise ReimbursementSubmissionConflict("submission lease is stale or expired")
    try:
        database.commit()
        database.expire_all()
    except Exception:
        database.rollback()
        raise
    return replace(lease, expected_status_version=new_version)


def _finish_submission(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    now: datetime,
    status: ReimbursementSubmissionStatus,
    values: dict[str, object],
) -> int:
    normalized_worker = required_text(worker_id, maximum=128)
    new_version = lease.expected_status_version + 1
    payload: dict[str, object] = {
        "status": status.value,
        "resume_status": None,
        "status_version": new_version,
        "next_attempt_at": None,
        "lease_owner": None,
        "lease_token": None,
        "lease_expires_at": None,
        "updated_at": now,
    }
    payload.update(values)
    result = database.execute(
        update(ReimbursementSubmission)
        .where(*lease_conditions(lease, worker_id=normalized_worker, now=now))
        .values(**payload)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        database.rollback()
        raise ReimbursementSubmissionConflict("submission lease is stale or expired")
    try:
        database.commit()
        database.expire_all()
    except Exception:
        database.rollback()
        raise
    return new_version


def _owned_submission_for_draft(
    database: Session,
    *,
    actor: DraftActor,
    draft_id: str,
    allow_submitted_beneficiary: bool = False,
) -> ReimbursementSubmission | None:
    return database.scalar(
        select(ReimbursementSubmission).where(
            ReimbursementSubmission.draft_id == draft_id,
            ReimbursementSubmission.corp_id == actor.corp_id,
            ReimbursementSubmission.originator_user_id == actor.user_id,
            _submission_operator_scope(
                actor, allow_submitted_beneficiary=allow_submitted_beneficiary
            ),
        )
    )


def _submission_operator_scope(
    actor: DraftActor, *, allow_submitted_beneficiary: bool
) -> ColumnElement[bool]:
    operator = ReimbursementSubmission.operator_user_id == actor.operator_user_id
    if allow_submitted_beneficiary and actor.operator_user_id is None:
        return operator | (
            ReimbursementSubmission.status == ReimbursementSubmissionStatus.SUBMITTED.value
        )
    return operator


def _create_result(
    submission: ReimbursementSubmission,
    *,
    created: bool,
    idempotency_hash: str,
) -> SubmissionCreateResult:
    return SubmissionCreateResult(
        submission_id=submission.id,
        status=submission.status,
        status_version=submission.status_version,
        created=created,
        idempotency_matched=submission.idempotency_key_hash == idempotency_hash,
    )


def _require_review_ready_draft(
    draft: ReimbursementDraft,
    *,
    expected_revision: int,
    now: datetime,
) -> None:
    if draft.expires_at <= now or draft.status == ReimbursementDraftStatus.EXPIRED.value:
        raise ApiError("REIMBURSEMENT_DRAFT_EXPIRED", "草稿已过期，请重新创建", 409)
    if draft.revision != expected_revision:
        raise ApiError(
            "REIMBURSEMENT_DRAFT_REVISION_CONFLICT",
            "报销内容版本已更新，请刷新后重试",
            409,
        )
    if (
        draft.workspace_retired
        or draft.recovery_pending
        or draft.status != ReimbursementDraftStatus.REVIEW_READY.value
        or draft.locked_at is not None
    ):
        raise ApiError(
            "REIMBURSEMENT_DRAFT_NOT_READY",
            "请先完成检查并确认报销内容",
            409,
        )


def _raise_current_draft_conflict(
    database: Session,
    *,
    actor: DraftActor,
    draft_id: str,
    expected_revision: int,
    now: datetime,
) -> None:
    current = database.scalar(
        select(ReimbursementDraft).where(
            ReimbursementDraft.id == draft_id,
            ReimbursementDraft.corp_id == actor.corp_id,
            ReimbursementDraft.owner_user_id == actor.user_id,
            ReimbursementDraft.operator_user_id == actor.operator_user_id,
        )
    )
    if current is None:
        raise _draft_not_found_error()
    _require_review_ready_draft(
        current,
        expected_revision=expected_revision,
        now=now,
    )
    raise ReimbursementSubmissionConflict("draft submission CAS changed")


def _require_actor(actor: DraftActor) -> None:
    if not isinstance(actor, DraftActor):
        raise ValueError("draft actor is required")
    required_text(actor.corp_id, maximum=128)
    required_text(actor.user_id, maximum=128)
    if actor.operator_user_id is not None:
        required_text(actor.operator_user_id, maximum=128)


def _idempotency_hash(value: str) -> str:
    normalized = required_text(value, maximum=255)
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def _validated_json_snapshot(value: str, expected_sha256: str, *, field_name: str) -> str:
    if not isinstance(value, str) or not value:
        raise ValueError(f"{field_name} must be non-empty JSON")
    _require_sha256(expected_sha256)
    try:
        decoded = json.loads(value)
    except (TypeError, ValueError):
        raise ValueError(f"{field_name} must be valid JSON") from None
    if not isinstance(decoded, dict):
        raise ValueError(f"{field_name} root must be an object")
    actual = hashlib.sha256(value.encode("utf-8")).hexdigest()
    if actual != expected_sha256:
        raise ValueError(f"{field_name} SHA-256 does not match")
    return value


def _require_sha256(value: str) -> None:
    if not isinstance(value, str) or _SHA256.fullmatch(value) is None:
        raise ValueError("SHA-256 must be 64 lowercase hexadecimal characters")


def _draft_not_found_error() -> ApiError:
    return ApiError("REIMBURSEMENT_DRAFT_NOT_FOUND", "草稿不存在", 404)
