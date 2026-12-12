from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from datetime import UTC, datetime, time, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import and_, delete, exists, func, or_, select, tuple_, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, aliased
from sqlalchemy.sql import ColumnElement

from app.core.errors import ApiError
from app.core.request_diagnostics import EventFields, RequestDiagnostics
from app.core.request_id import submission_request_id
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
    ReimbursementSubmissionRecoveryAudit,
    ReimbursementSubmissionStatus,
    ReimbursementUpload,
    ReimbursementUploadLocalStatus,
    ReimbursementUploadRole,
    ReimbursementUploadStatus,
    new_uuid,
    utc_now,
)
from app.services.general_reimbursement import (
    general_options,
    get_general_catalog,
    require_current_subject_categories,
)
from app.services.reimbursement_drafts import (
    DraftActor,
    require_general_draft_options,
)
from app.services.reimbursement_quota import SubmissionLease
from app.services.sessions import SessionIdentity

_SHA256 = re.compile(r"[0-9a-f]{64}")
_CLAIMABLE_STATUSES = frozenset(
    {
        ReimbursementSubmissionStatus.QUEUED.value,
        ReimbursementSubmissionStatus.VALIDATING.value,
        ReimbursementSubmissionStatus.GENERATING_EXCEL.value,
        ReimbursementSubmissionStatus.UPLOADING.value,
        ReimbursementSubmissionStatus.RECONCILING.value,
        ReimbursementSubmissionStatus.VERIFYING.value,
        ReimbursementSubmissionStatus.FAILED_RETRYABLE.value,
        ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value,
    }
)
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
_FAILED_FINAL_LOCAL_DISCARD_STATUSES = frozenset(
    {
        ReimbursementUploadStatus.PENDING.value,
        ReimbursementUploadStatus.PUTTING.value,
        ReimbursementUploadStatus.PUT_DONE.value,
    }
)


class ReimbursementSubmissionConflict(RuntimeError):
    """A submission or upload changed since the caller's CAS snapshot."""


def request_submission_recheck(
    database: Session, *, actor: DraftActor, submission_id: str,
    diagnostics: RequestDiagnostics | None = None,
) -> ReimbursementSubmission:
    """Resume only readback of an already-known OA; never enqueue creation."""
    from app.services.oa_reimbursement_payload import parse_create_command

    current = require_owned_submission(database, actor=actor, submission_id=submission_id)
    if current.status in {"SUBMITTED", "VERIFYING"}:
        return current
    if current.status != "MANUAL_REVIEW" or not current.process_instance_id:
        raise ApiError("OA_RECHECK_NOT_ALLOWED", "没有可重新核对的已创建审批，请联系管理员", 409)
    if normalize_workflow_identifier(
        current.process_instance_id, max_length=MAX_OA_PROCESS_INSTANCE_ID_LENGTH,
    ) != current.process_instance_id:
        raise ApiError("OA_INSTANCE_ID_INVALID", "已保存的审批编号格式无效，请联系管理员核对", 409)
    if (
        not current.oa_request_json
        or not current.oa_request_hash
        or not current.oa_create_started_at
    ):
        raise ApiError("OA_CREATE_CHECKPOINT_MISSING", "审批提交快照缺失，请联系管理员", 409)
    parse_create_command(current.oa_request_json, expected_sha256=current.oa_request_hash)
    now = utc_now()
    changed = database.execute(
        update(ReimbursementSubmission)
        .where(
            ReimbursementSubmission.id == current.id,
            ReimbursementSubmission.status == "MANUAL_REVIEW",
            ReimbursementSubmission.status_version == current.status_version,
            ReimbursementSubmission.process_instance_id == current.process_instance_id,
            ReimbursementSubmission.lease_token.is_(None),
        )
        .values(
            status="VERIFYING",
            resume_status=None,
            status_version=current.status_version + 1,
            next_attempt_at=now,
            last_error_code=None,
            last_error_message=None,
            updated_at=now,
        )
        .execution_options(synchronize_session=False)
    )
    if changed.rowcount != 1:
        database.rollback()
        raise ApiError("OA_RECHECK_CONFLICT", "提交状态已变化，请刷新后重试", 409)
    database.commit()
    _record_recovered_transition(
        diagnostics, current, ReimbursementSubmissionStatus.VERIFYING, operation="user_recheck",
        observed_at=now,
    )
    database.expire_all()
    return require_owned_submission(database, actor=actor, submission_id=submission_id)


def admin_instance_recovery_candidate(
    database: Session,
    *,
    corp_id: str,
    submission_id: str,
    process_instance_id: str,
) -> tuple[ReimbursementSubmission, str]:
    """Find a recoverable task before fetching the candidate OA instance."""
    normalized_corp = _required_text(corp_id, maximum=128)
    normalized_submission = _required_text(submission_id, maximum=36)
    normalized_instance = normalize_workflow_identifier(
        process_instance_id, max_length=MAX_OA_PROCESS_INSTANCE_ID_LENGTH,
    )
    if normalized_instance is None:
        raise ApiError("OA_INSTANCE_ID_INVALID", "审批编号格式无效，请重新填写后再核对", 422)
    current = database.scalar(
        select(ReimbursementSubmission).where(
            ReimbursementSubmission.id == normalized_submission,
            ReimbursementSubmission.corp_id == normalized_corp,
        )
    )
    if current is None:
        raise ApiError("REIMBURSEMENT_SUBMISSION_NOT_FOUND", "提交记录不存在", 404)
    if (
        current.status
        in {
            ReimbursementSubmissionStatus.VERIFYING.value,
            ReimbursementSubmissionStatus.SUBMITTED.value,
        }
        and current.process_instance_id == normalized_instance
    ):
        return current, normalized_instance
    if (
        current.status != ReimbursementSubmissionStatus.MANUAL_REVIEW.value
        or current.lease_token is not None
    ):
        raise ApiError("OA_ADMIN_RECOVERY_NOT_ALLOWED", "当前提交状态不能绑定审批编号", 409)
    if current.process_instance_id is not None:
        prior_audit = database.scalar(
            select(ReimbursementSubmissionRecoveryAudit.id).where(
                ReimbursementSubmissionRecoveryAudit.submission_id == current.id,
                ReimbursementSubmissionRecoveryAudit.corp_id == normalized_corp,
                ReimbursementSubmissionRecoveryAudit.action == "ATTACH_INSTANCE",
                ReimbursementSubmissionRecoveryAudit.process_instance_id
                == current.process_instance_id,
                ReimbursementSubmissionRecoveryAudit.status_version_before < current.status_version,
            ).limit(1)
        )
        if current.business_id is not None or prior_audit is None:
            raise ApiError("OA_ADMIN_RECOVERY_NOT_ALLOWED", "只能纠正尚未确认的人工补录编号", 409)
    linked_status = ReimbursementUploadStatus.LINKED.value
    blocking_upload = database.scalar(
        select(ReimbursementUpload.upload_status)
        .where(
            ReimbursementUpload.submission_id == current.id,
            ReimbursementUpload.upload_status.in_({
                linked_status,
                ReimbursementUploadStatus.CLEANUP_PENDING.value,
                ReimbursementUploadStatus.CLEANED.value,
            }),
        )
        .order_by(ReimbursementUpload.upload_status == linked_status)
        .limit(1)
    )
    if blocking_upload is not None:
        raise ApiError(
            "OA_ADMIN_RECOVERY_NOT_ALLOWED",
            "附件已关联审批，不能变更审批编号" if blocking_upload == linked_status
            else "附件已进入清理，不能绑定审批；请核实 OA 未创建后继续清理",
            409,
        )
    if (
        not current.oa_request_json
        or not current.oa_request_hash
        or not current.oa_create_started_at
    ):
        raise ApiError("OA_CREATE_CHECKPOINT_MISSING", "审批提交快照缺失，不能自动核对", 409)
    return current, normalized_instance


def admin_resume_manual_review_with_instance(
    database: Session,
    *,
    submission_id: str,
    process_instance_id: str,
    verified_status_version: int,
    administrator: SessionIdentity,
    verification_note: str,
    diagnostics: RequestDiagnostics | None = None,
) -> ReimbursementSubmission:
    """Bind the externally verified instance to the same checkpoint and resume readback."""
    database.connection().exec_driver_sql("BEGIN IMMEDIATE")
    administrator.require_active(database)
    current, normalized_instance = admin_instance_recovery_candidate(
        database, corp_id=administrator.corp_id, submission_id=submission_id,
        process_instance_id=process_instance_id,
    )
    if current.status != ReimbursementSubmissionStatus.MANUAL_REVIEW.value:
        return current
    if current.status_version != verified_status_version:
        raise ApiError("OA_ADMIN_RECOVERY_CONFLICT", "提交状态已变化，请刷新后重试", 409)
    submission_id = current.id
    normalized_admin = _required_text(administrator.user_id, maximum=128)
    normalized_note = _required_text(verification_note, maximum=500)
    changed_at = utc_now()
    try:
        _record_admin_recovery_audit(
            database,
            submission=current,
            action="ATTACH_INSTANCE",
            admin_user_id=normalized_admin,
            verification_note=normalized_note,
            process_instance_id=normalized_instance,
            status_after=ReimbursementSubmissionStatus.VERIFYING.value,
            created_at=changed_at,
        )
        database.flush()
        changed = database.execute(
            update(ReimbursementSubmission)
            .where(
                ReimbursementSubmission.id == current.id,
                ReimbursementSubmission.corp_id == current.corp_id,
                ReimbursementSubmission.status == ReimbursementSubmissionStatus.MANUAL_REVIEW.value,
                ReimbursementSubmission.status_version == current.status_version,
                ReimbursementSubmission.process_instance_id == current.process_instance_id,
                ReimbursementSubmission.lease_token.is_(None),
            )
            .values(
                status=ReimbursementSubmissionStatus.VERIFYING.value,
                process_instance_id=normalized_instance,
                resume_status=None,
                status_version=current.status_version + 1,
                next_attempt_at=changed_at,
                last_error_code=None,
                last_error_message=None,
                updated_at=changed_at,
            )
            .execution_options(synchronize_session=False)
        )
        if changed.rowcount != 1:
            raise ReimbursementSubmissionConflict("manual-review submission changed")
        database.commit()
        _record_recovered_transition(
            diagnostics, current, ReimbursementSubmissionStatus.VERIFYING,
            operation="admin_recovery", observed_at=changed_at,
        )
        database.expire_all()
    except IntegrityError:
        database.rollback()
        raise ApiError("OA_INSTANCE_ALREADY_BOUND", "该审批编号已关联其他提交记录", 409) from None
    except ReimbursementSubmissionConflict:
        database.rollback()
        raise ApiError("OA_ADMIN_RECOVERY_CONFLICT", "提交状态已变化，请刷新后重试", 409) from None
    return database.get(ReimbursementSubmission, submission_id)


def admin_confirm_manual_review_not_created(
    database: Session,
    *,
    corp_id: str,
    submission_id: str,
    admin_user_id: str,
    verification_note: str,
    confirm_uncertain_uploads_absent: bool = False,
    diagnostics: RequestDiagnostics | None = None,
) -> ReimbursementSubmission:
    """Resume cleanup after an administrator confirms no OA was created.

    A Storage commit whose response was lost is never guessed automatically.
    The administrator must separately confirm that those remote files are also
    absent before their checkpoints can safely return to the pre-commit state.
    """

    normalized_corp = _required_text(corp_id, maximum=128)
    normalized_submission = _required_text(submission_id, maximum=36)
    normalized_admin = _required_text(admin_user_id, maximum=128)
    normalized_note = _required_text(verification_note, maximum=500)
    current = database.scalar(
        select(ReimbursementSubmission).where(
            ReimbursementSubmission.id == normalized_submission,
            ReimbursementSubmission.corp_id == normalized_corp,
        )
    )
    if current is None:
        raise ApiError("REIMBURSEMENT_SUBMISSION_NOT_FOUND", "提交记录不存在", 404)
    if (
        current.status == ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value
        and current.process_instance_id is None
        and current.orphan_confirmation_code == "ADMIN_CONFIRMED_NOT_CREATED"
    ):
        return current
    if (
        current.status != ReimbursementSubmissionStatus.MANUAL_REVIEW.value
        or current.process_instance_id is not None
        or current.lease_token is not None
    ):
        raise ApiError("OA_ADMIN_RECOVERY_NOT_ALLOWED", "当前提交状态不能确认未创建", 409)

    uncertain_statuses = {
        ReimbursementUploadStatus.COMMITTING.value,
        ReimbursementUploadStatus.COMMIT_UNCERTAIN.value,
    }
    uncertain_upload = database.scalar(
        select(ReimbursementUpload.id)
        .where(
            ReimbursementUpload.submission_id == current.id,
            ReimbursementUpload.upload_status.in_(uncertain_statuses),
        )
        .limit(1)
    )
    if uncertain_upload is not None and not confirm_uncertain_uploads_absent:
        database.rollback()
        raise ApiError(
            "OA_REMOTE_FILE_CONFIRMATION_REQUIRED",
            "存在提交结果未知的附件，请先确认钉钉文件中不存在后再继续",
            409,
        )

    changed_at = utc_now()
    try:
        changed = database.execute(
            update(ReimbursementSubmission)
            .where(
                ReimbursementSubmission.id == current.id,
                ReimbursementSubmission.corp_id == normalized_corp,
                ReimbursementSubmission.status == ReimbursementSubmissionStatus.MANUAL_REVIEW.value,
                ReimbursementSubmission.status_version == current.status_version,
                ReimbursementSubmission.process_instance_id.is_(None),
                ReimbursementSubmission.lease_token.is_(None),
            )
            .values(
                status=ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value,
                resume_status=None,
                status_version=current.status_version + 1,
                next_attempt_at=changed_at,
                orphan_confirmed_at=changed_at,
                orphan_confirmation_code="ADMIN_CONFIRMED_NOT_CREATED",
                orphan_confirmed_by_user_id=normalized_admin,
                last_error_code=None,
                last_error_message=None,
                updated_at=changed_at,
            )
            .execution_options(synchronize_session=False)
        )
        if changed.rowcount != 1:
            raise ReimbursementSubmissionConflict("manual-review submission changed")
        if uncertain_upload is not None:
            database.execute(
                update(ReimbursementUpload)
                .where(
                    ReimbursementUpload.submission_id == current.id,
                    ReimbursementUpload.upload_status.in_(uncertain_statuses),
                )
                .values(
                    upload_status=ReimbursementUploadStatus.PENDING.value,
                    status_version=ReimbursementUpload.status_version + 1,
                    put_started_at=None,
                    commit_started_at=None,
                    space_id=None,
                    file_id=None,
                    last_error_code="ADMIN_CONFIRMED_REMOTE_FILE_ABSENT",
                    updated_at=changed_at,
                )
                .execution_options(synchronize_session=False)
            )
        _record_admin_recovery_audit(
            database,
            submission=current,
            action="CONFIRM_NOT_CREATED",
            admin_user_id=normalized_admin,
            verification_note=normalized_note,
            process_instance_id=None,
            status_after=ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value,
            created_at=changed_at,
        )
        database.commit()
        _record_recovered_transition(
            diagnostics, current, ReimbursementSubmissionStatus.ORPHAN_CLEANUP,
            operation="admin_recovery", observed_at=changed_at,
        )
        database.expire_all()
    except ReimbursementSubmissionConflict:
        database.rollback()
        raise ApiError("OA_ADMIN_RECOVERY_CONFLICT", "提交状态已变化，请刷新后重试", 409) from None
    return database.get(ReimbursementSubmission, normalized_submission)


def _record_admin_recovery_audit(
    database: Session,
    *,
    submission: ReimbursementSubmission,
    action: str,
    admin_user_id: str,
    verification_note: str,
    process_instance_id: str | None,
    status_after: str,
    created_at: datetime,
) -> None:
    """Stage an immutable decision for this status version with the recovery CAS."""

    database.add(
        ReimbursementSubmissionRecoveryAudit(
            submission_id=submission.id,
            corp_id=submission.corp_id,
            admin_user_id=admin_user_id,
            action=action,
            verification_note=verification_note,
            process_instance_id=process_instance_id,
            status_before=ReimbursementSubmissionStatus.MANUAL_REVIEW.value,
            status_after=status_after,
            status_version_before=submission.status_version,
            created_at=created_at,
        )
    )


@dataclass(frozen=True, slots=True)
class SubmissionCreateResult:
    submission_id: str
    status: str
    status_version: int
    created: bool
    idempotency_matched: bool


@dataclass(frozen=True, slots=True)
class SubmissionClaim:
    lease: SubmissionLease
    status: str
    snapshot_version: int
    form_snapshot_json: str
    oa_request_json: str | None
    operator_user_id: str | None


@dataclass(frozen=True, slots=True)
class SubmissionRecoveryResult:
    oa_create_reconciliations: int = 0
    uncertain_uploads: int = 0
    manual_reviews: int = 0


@dataclass(frozen=True, slots=True)
class UploadCheckpoint:
    upload_id: str
    upload_status: str
    status_version: int


@dataclass(frozen=True, slots=True)
class LinkedLocalReleaseCandidate:
    corp_id: str
    user_id: str
    submission_id: str
    upload_id: str
    upload_status_version: int
    role: str
    local_storage_key: str
    size_bytes: int
    sha256: str
    source_draft_file_id: str | None


@dataclass(frozen=True, slots=True)
class BundledSourceReleaseCandidate:
    submission_id: str
    file_id: str
    storage_key: str
    size_bytes: int
    sha256: str


def _require_bundle_manifest(
    submission: ReimbursementSubmission, uploads: list[ReimbursementUpload]
) -> None:
    expected = [
        (ReimbursementUploadRole.GENERATED_PDF.value, 0),
        (ReimbursementUploadRole.GENERATED_EXCEL.value, 1),
    ]
    if submission.snapshot_version >= 10:
        from app.services.oa_reimbursement_payload import generated_upload_manifest, parse_snapshot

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
    actor.require_current_delegation(database)
    if session_identity is not None:
        session_identity.require_active(database)
    normalized_draft_id = _required_text(draft_id, maximum=36)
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
    _require_positive_integer(expected_revision, name="expected_revision")
    _require_positive_integer(snapshot_version, name="snapshot_version")
    _require_sha256(schema_fingerprint)
    normalized_union_id = _required_text(originator_union_id, maximum=128)
    normalized_name = _required_text(originator_name, maximum=128)
    canonical_snapshot = _validated_json_snapshot(
        form_snapshot_json,
        snapshot_sha256,
        field_name="submission snapshot",
    )
    created_at = _naive_utc(now) if now is not None else utc_now()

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
        from app.services.oa_reimbursement_payload import parse_snapshot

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
        if snapshot_version >= 11:
            from app.schemas.expenses import TripInput
            from app.services.subsidy_calculation import require_attendance_calendars

            trips = snapshot.input.trips or ((snapshot.input.trip,) if snapshot.input.trip else ())
            require_attendance_calendars(
                database, [TripInput.model_validate(item.model_dump(mode="json")) for item in trips]
            )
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
        actor.require_current_delegation(database)
        if snapshot is not None:
            from app.services.oa_reimbursement_payload import (
                number_submission_snapshot,
                serialize_snapshot,
            )
            from app.services.oa_reimbursement_payload import (
                snapshot_sha256 as calculate_snapshot_sha256,
            )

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


def create_or_get_submission(*args, **kwargs) -> SubmissionCreateResult:
    """Compatibility alias for orchestration code that names the idempotent behavior."""

    return create_submission(*args, **kwargs)


def require_owned_submission(
    database: Session,
    *,
    actor: DraftActor,
    submission_id: str,
    allow_submitted_beneficiary: bool = False,
) -> ReimbursementSubmission:
    _require_actor(actor)
    actor.require_current_delegation(database)
    normalized_id = _required_text(submission_id, maximum=36)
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
    actor.require_current_delegation(database)
    normalized_draft_id = _required_text(draft_id, maximum=36)
    return _owned_submission_for_draft(
        database,
        actor=actor,
        draft_id=normalized_draft_id,
        allow_submitted_beneficiary=allow_submitted_beneficiary,
    )


def claim_due_submission(
    database: Session,
    *,
    corp_id: str,
    worker_id: str,
    lease_seconds: int,
    now: datetime | None = None,
    diagnostics: RequestDiagnostics | None = None,
) -> SubmissionClaim | None:
    """Optimistically claim one durable job due for work.

    An attempt is counted when a worker acquires a lease. A retryable record is
    restored to its persisted ``resume_status`` in the same CAS update.
    """

    normalized_worker = _required_text(worker_id, maximum=128)
    _require_positive_integer(lease_seconds, name="lease_seconds")
    claimed_at = _naive_utc(now) if now is not None else utc_now()
    recover_expired_submission_leases(
        database, corp_id=corp_id, now=claimed_at, diagnostics=diagnostics
    )

    for _ in range(32):
        candidate = database.scalar(
            select(ReimbursementSubmission)
            .where(
                ReimbursementSubmission.corp_id == corp_id,
                ReimbursementSubmission.status.in_(_CLAIMABLE_STATUSES),
                or_(
                    ReimbursementSubmission.next_attempt_at.is_(None),
                    ReimbursementSubmission.next_attempt_at <= claimed_at,
                ),
                or_(
                    ReimbursementSubmission.lease_expires_at.is_(None),
                    ReimbursementSubmission.lease_expires_at <= claimed_at,
                ),
            )
            .order_by(
                ReimbursementSubmission.next_attempt_at,
                ReimbursementSubmission.created_at,
                ReimbursementSubmission.id,
            )
            .limit(1)
        )
        if candidate is None:
            database.rollback()
            return None
        old_status = candidate.status
        effective_status = (
            candidate.resume_status
            if old_status == ReimbursementSubmissionStatus.FAILED_RETRYABLE.value
            else old_status
        )
        if effective_status not in _CLAIMABLE_STATUSES or effective_status is None:
            raise ReimbursementSubmissionConflict("submission has an invalid resume status")
        token = new_uuid()
        new_version = candidate.status_version + 1
        values: dict[str, object] = {
            "status": effective_status,
            "resume_status": None,
            "status_version": new_version,
            "attempt_count": candidate.attempt_count + 1,
            "next_attempt_at": None,
            "lease_owner": normalized_worker,
            "lease_token": token,
            "lease_expires_at": claimed_at + timedelta(seconds=lease_seconds),
            "updated_at": claimed_at,
        }
        if effective_status == ReimbursementSubmissionStatus.RECONCILING.value:
            values["reconciliation_attempt_count"] = candidate.reconciliation_attempt_count + 1
        result = database.execute(
            update(ReimbursementSubmission)
            .where(
                ReimbursementSubmission.id == candidate.id,
                ReimbursementSubmission.corp_id == candidate.corp_id,
                ReimbursementSubmission.originator_user_id == candidate.originator_user_id,
                ReimbursementSubmission.status == old_status,
                ReimbursementSubmission.status_version == candidate.status_version,
                or_(
                    ReimbursementSubmission.next_attempt_at.is_(None),
                    ReimbursementSubmission.next_attempt_at <= claimed_at,
                ),
                or_(
                    ReimbursementSubmission.lease_expires_at.is_(None),
                    ReimbursementSubmission.lease_expires_at <= claimed_at,
                ),
            )
            .values(**values)
            .execution_options(synchronize_session=False)
        )
        if result.rowcount != 1:
            database.rollback()
            database.expire_all()
            continue
        database.commit()
        database.expire_all()
        lease = SubmissionLease(
            corp_id=candidate.corp_id,
            user_id=candidate.originator_user_id,
            submission_id=candidate.id,
            lease_token=token,
            expected_status_version=new_version,
        )
        return SubmissionClaim(
            lease=lease,
            status=effective_status,
            snapshot_version=candidate.snapshot_version,
            form_snapshot_json=candidate.form_snapshot_json,
            oa_request_json=candidate.oa_request_json,
            operator_user_id=candidate.operator_user_id,
        )
    raise ReimbursementSubmissionConflict("could not claim a due submission after contention")


def renew_submission_lease(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    lease_seconds: int,
    now: datetime | None = None,
) -> SubmissionLease:
    normalized_worker = _required_text(worker_id, maximum=128)
    _require_positive_integer(lease_seconds, name="lease_seconds")
    renewed_at = _naive_utc(now) if now is not None else utc_now()
    new_version = lease.expected_status_version + 1
    result = database.execute(
        update(ReimbursementSubmission)
        .where(*_lease_conditions(lease, worker_id=normalized_worker, now=renewed_at))
        .values(
            status_version=new_version,
            lease_expires_at=renewed_at + timedelta(seconds=lease_seconds),
            updated_at=renewed_at,
        )
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        database.rollback()
        raise ReimbursementSubmissionConflict("submission lease is stale or expired")
    database.commit()
    database.expire_all()
    return _updated_lease(lease, expected_status_version=new_version)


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
    normalized_worker = _required_text(worker_id, maximum=128)
    released_at = _naive_utc(now) if now is not None else utc_now()
    new_version = lease.expected_status_version + 1
    result = database.execute(
        update(ReimbursementSubmission)
        .where(
            *_lease_conditions(lease, worker_id=normalized_worker, now=released_at),
            ReimbursementSubmission.status == ReimbursementSubmissionStatus.RECONCILING.value,
        )
        .values(
            status_version=new_version,
            next_attempt_at=_naive_utc(next_attempt_at),
            last_error_code=_required_text(error_code, maximum=128),
            last_error_message=_required_text(error_message, maximum=500),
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
    changed_at = _naive_utc(now) if now is not None else utc_now()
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

    started_at = _naive_utc(now) if now is not None else utc_now()
    deadline = _naive_utc(reconciliation_deadline_at)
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
    changed_at = _naive_utc(now) if now is not None else utc_now()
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
            "last_error_code": _required_text(error_code, maximum=128),
            "last_error_message": _required_text(error_message, maximum=500),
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
    changed_at = _naive_utc(now) if now is not None else utc_now()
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

    submitted_at = _naive_utc(now) if now is not None else utc_now()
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
        normalized_approval_url = _required_text(approval_url, maximum=2048)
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
                        *_lease_conditions(lease, worker_id=worker_id, now=submitted_at)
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
    failed_at = _naive_utc(now) if now is not None else utc_now()
    retry_at = _naive_utc(next_attempt_at)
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
            "last_error_code": _required_text(error_code, maximum=128),
            "last_error_message": _required_text(error_message, maximum=500),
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
    failed_at = _naive_utc(now) if now is not None else utc_now()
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
            ReimbursementUpload.upload_status.not_in(
                {
                    ReimbursementUploadStatus.PENDING.value,
                    ReimbursementUploadStatus.PUTTING.value,
                    ReimbursementUploadStatus.PUT_DONE.value,
                    ReimbursementUploadStatus.CLEANED.value,
                    ReimbursementUploadStatus.DISCARDED.value,
                }
            ),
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
            "last_error_code": _required_text(error_code, maximum=128),
            "last_error_message": _required_text(error_message, maximum=500),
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
    changed_at = _naive_utc(now) if now is not None else utc_now()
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
            "last_error_code": _required_text(error_code, maximum=128),
            "last_error_message": _required_text(error_message, maximum=500),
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
    confirmed_at = _naive_utc(now) if now is not None else utc_now()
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
        "orphan_confirmation_code": _required_text(confirmation_code, maximum=128),
        "last_error_code": None,
        "last_error_message": None,
    }
    if confirmed_by_user_id is not None:
        values["orphan_confirmed_by_user_id"] = _required_text(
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
    completed_at = _naive_utc(now) if now is not None else utc_now()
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
            ReimbursementUpload.upload_status.not_in(
                _FAILED_FINAL_LOCAL_DISCARD_STATUSES
                | {
                    ReimbursementUploadStatus.CLEANED.value,
                    ReimbursementUploadStatus.DISCARDED.value,
                }
            ),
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
            "last_error_code": _required_text(error_code, maximum=128),
            "last_error_message": _required_text(error_message, maximum=500),
        },
    )


def begin_upload_put(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> UploadCheckpoint:
    """Start or safely restart the idempotent binary PUT step."""

    changed_at = _naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.UPLOADING,
        now=changed_at,
    )
    if upload.upload_status not in {
        ReimbursementUploadStatus.PENDING.value,
        ReimbursementUploadStatus.PUTTING.value,
        ReimbursementUploadStatus.PUT_DONE.value,
    }:
        raise ValueError("upload PUT can only start from PENDING or restart PUTTING/PUT_DONE")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "upload_status": ReimbursementUploadStatus.PUTTING.value,
            "put_started_at": changed_at,
            "attempt_count": upload.attempt_count + 1,
            "last_error_code": None,
        },
    )


def record_upload_put_done(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> UploadCheckpoint:
    changed_at = _naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.UPLOADING,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.PUTTING.value:
        raise ValueError("upload PUT completion requires PUTTING")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={"upload_status": ReimbursementUploadStatus.PUT_DONE.value},
    )


def begin_upload_commit(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> UploadCheckpoint:
    """Persist COMMITTING before calling the non-idempotent Storage commit API."""

    changed_at = _naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.UPLOADING,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.PUT_DONE.value:
        raise ValueError("file commit can only start after PUT_DONE")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "upload_status": ReimbursementUploadStatus.COMMITTING.value,
            "commit_started_at": changed_at,
        },
    )


def reset_rejected_upload_commit(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    error_code: str,
    now: datetime | None = None,
) -> UploadCheckpoint:
    """Release the commit checkpoint and preserve the definitive rejection."""

    changed_at = _naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.UPLOADING,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.COMMITTING.value:
        raise ValueError("only a definitively rejected COMMITTING upload can reset")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "upload_status": ReimbursementUploadStatus.PENDING.value,
            "put_started_at": None,
            "commit_started_at": None,
            "space_id": None,
            "file_id": None,
            "last_error_code": _required_text(error_code, maximum=128),
        },
    )


def record_upload_committed(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    space_id: str,
    file_id: str,
    file_name: str,
    file_size: int,
    file_type: str,
    now: datetime | None = None,
) -> UploadCheckpoint:
    changed_at = _naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.UPLOADING,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.COMMITTING.value:
        raise ValueError("file commit result requires COMMITTING")
    if (
        isinstance(file_size, bool)
        or not isinstance(file_size, int)
        or file_size != upload.size_bytes
    ):
        raise ValueError("committed file size differs from the locked local bytes")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "upload_status": ReimbursementUploadStatus.COMMITTED.value,
            "space_id": _required_text(space_id, maximum=128),
            "file_id": _required_text(file_id, maximum=128),
            "file_name": _required_text(file_name, maximum=255),
            "file_type": _required_text(file_type, maximum=32),
            "last_error_code": None,
        },
    )


def mark_upload_commit_uncertain(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    error_code: str,
    error_message: str,
    now: datetime | None = None,
) -> int:
    """Stop all automation when a Storage commit response is unknowable."""

    changed_at = _naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.UPLOADING,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.COMMITTING.value:
        raise ValueError("only COMMITTING can become COMMIT_UNCERTAIN")
    normalized_code = _required_text(error_code, maximum=128)
    normalized_message = _required_text(error_message, maximum=500)
    new_submission_version = lease.expected_status_version + 1
    try:
        parent_result = database.execute(
            update(ReimbursementSubmission)
            .where(*_lease_conditions(lease, worker_id=worker_id, now=changed_at))
            .values(
                status=ReimbursementSubmissionStatus.MANUAL_REVIEW.value,
                resume_status=None,
                status_version=new_submission_version,
                next_attempt_at=None,
                lease_owner=None,
                lease_token=None,
                lease_expires_at=None,
                last_error_code=normalized_code,
                last_error_message=normalized_message,
                updated_at=changed_at,
            )
            .execution_options(synchronize_session=False)
        )
        if parent_result.rowcount != 1:
            raise ReimbursementSubmissionConflict("submission lease is stale or expired")
        upload_result = database.execute(
            update(ReimbursementUpload)
            .where(
                ReimbursementUpload.id == upload.id,
                ReimbursementUpload.submission_id == lease.submission_id,
                ReimbursementUpload.status_version == expected_status_version,
                ReimbursementUpload.upload_status == ReimbursementUploadStatus.COMMITTING.value,
            )
            .values(
                upload_status=ReimbursementUploadStatus.COMMIT_UNCERTAIN.value,
                status_version=expected_status_version + 1,
                last_error_code=normalized_code,
                updated_at=changed_at,
            )
            .execution_options(synchronize_session=False)
        )
        if upload_result.rowcount != 1:
            raise ReimbursementSubmissionConflict("upload checkpoint changed")
        database.commit()
        database.expire_all()
    except Exception:
        database.rollback()
        raise
    return new_submission_version


def begin_upload_cleanup(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> UploadCheckpoint:
    """Persist CLEANUP_PENDING before the non-idempotent remote recycle/delete."""

    changed_at = _naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.ORPHAN_CLEANUP,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.COMMITTED.value:
        raise ValueError("only a committed orphan file can enter cleanup")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "upload_status": ReimbursementUploadStatus.CLEANUP_PENDING.value,
            "cleanup_started_at": changed_at,
        },
    )


def record_upload_cleaned(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> UploadCheckpoint:
    changed_at = _naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.ORPHAN_CLEANUP,
        now=changed_at,
    )
    if upload.upload_status != ReimbursementUploadStatus.CLEANUP_PENDING.value:
        raise ValueError("remote cleanup completion requires CLEANUP_PENDING")
    return _upload_update(
        database,
        upload=upload,
        lease=lease,
        worker_id=worker_id,
        now=changed_at,
        values={
            "upload_status": ReimbursementUploadStatus.CLEANED.value,
            "cleaned_at": changed_at,
        },
    )


def remove_discarded_generated_upload(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> bool:
    """Remove a terminal failed generated-file reservation before its retry."""

    changed_at = _naive_utc(now) if now is not None else utc_now()
    upload = _require_leased_upload(
        database,
        lease=lease,
        worker_id=worker_id,
        upload_id=upload_id,
        expected_status_version=expected_status_version,
        submission_status=ReimbursementSubmissionStatus.GENERATING_EXCEL,
        now=changed_at,
    )
    if (
        upload.role
        not in {
            ReimbursementUploadRole.GENERATED_EXCEL.value,
            ReimbursementUploadRole.GENERATED_PDF.value,
        }
        or upload.upload_status != ReimbursementUploadStatus.DISCARDED.value
        or upload.local_status != ReimbursementUploadLocalStatus.DELETED.value
        or upload.local_deleted_at is None
        or upload.space_id is not None
        or upload.file_id is not None
    ):
        raise ReimbursementSubmissionConflict(
            "only a fully discarded local generated upload can be replaced"
        )
    try:
        result = database.execute(
            delete(ReimbursementUpload).where(
                ReimbursementUpload.id == upload.id,
                ReimbursementUpload.submission_id == lease.submission_id,
                ReimbursementUpload.status_version == expected_status_version,
                ReimbursementUpload.role == upload.role,
                ReimbursementUpload.upload_status == ReimbursementUploadStatus.DISCARDED.value,
                ReimbursementUpload.local_status == ReimbursementUploadLocalStatus.DELETED.value,
                ReimbursementUpload.local_deleted_at.is_not(None),
                ReimbursementUpload.space_id.is_(None),
                ReimbursementUpload.file_id.is_(None),
                exists(
                    select(ReimbursementSubmission.id).where(
                        *_lease_conditions(lease, worker_id=worker_id, now=changed_at),
                        ReimbursementSubmission.status
                        == ReimbursementSubmissionStatus.GENERATING_EXCEL.value,
                    )
                ),
            )
        )
        if result.rowcount != 1:
            raise ReimbursementSubmissionConflict(
                "discarded generated upload changed before replacement"
            )
        database.commit()
        database.expire_all()
    except Exception:
        database.rollback()
        raise
    return True


def _linked_release_ready() -> ColumnElement[bool]:
    # SUBMITTED validates the frozen attachment mode and makes its manifest
    # immutable in SQLite. Historical VERIFYING rows can already have LINKED files.
    sibling = aliased(ReimbursementUpload)
    return and_(
        ReimbursementSubmission.status == ReimbursementSubmissionStatus.SUBMITTED.value,
        ReimbursementSubmission.process_instance_id.is_not(None),
        ReimbursementUpload.upload_status == ReimbursementUploadStatus.LINKED.value,
        ~exists(
            select(sibling.id).where(
                sibling.submission_id == ReimbursementSubmission.id,
                sibling.upload_status != ReimbursementUploadStatus.LINKED.value,
            )
        ),
    )


def list_due_linked_local_release_candidates(
    database: Session,
    *,
    corp_id: str,
    limit: int = 100,
    now: datetime | None = None,
    after_id: str | None = None,
) -> tuple[tuple[LinkedLocalReleaseCandidate, ...], str | None]:
    """Return bounded restart-safe local cleanup work across submissions.

    A FAILED_FINAL row is eligible only when the OA-create checkpoint was never
    written. Together with a missing remote identity and a pre-commit upload
    status, that is durable evidence that no approval attachment was created.
    """

    _require_positive_integer(limit, name="limit")
    if limit > 1000:
        raise ValueError("limit must not exceed 1000")
    release_at = _naive_utc(now) if now is not None else utc_now()
    query = (
        select(ReimbursementUpload, ReimbursementSubmission)
        .join(
            ReimbursementSubmission,
            ReimbursementSubmission.id == ReimbursementUpload.submission_id,
        )
        .join(
            ReimbursementDraft,
            ReimbursementDraft.id == ReimbursementSubmission.draft_id,
        )
        .where(
            ReimbursementSubmission.corp_id == corp_id,
            ReimbursementDraft.corp_id == corp_id,
            or_(
                _linked_release_ready(),
                and_(
                    ReimbursementSubmission.process_instance_id.is_(None),
                    ReimbursementSubmission.status.in_(
                        {
                            ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value,
                            ReimbursementSubmissionStatus.FAILED_FINAL.value,
                        }
                    ),
                    ReimbursementUpload.upload_status == ReimbursementUploadStatus.CLEANED.value,
                ),
                and_(
                    ReimbursementSubmission.process_instance_id.is_(None),
                    ReimbursementSubmission.oa_create_started_at.is_(None),
                    ReimbursementSubmission.status
                    == ReimbursementSubmissionStatus.FAILED_FINAL.value,
                    ReimbursementDraft.status == ReimbursementDraftStatus.LOCKED.value,
                    ReimbursementDraft.locked_at.is_not(None),
                    ReimbursementDraft.expires_at <= release_at,
                    ReimbursementUpload.upload_status.in_(_FAILED_FINAL_LOCAL_DISCARD_STATUSES),
                    ReimbursementUpload.space_id.is_(None),
                    ReimbursementUpload.file_id.is_(None),
                    ReimbursementUpload.commit_started_at.is_(None),
                ),
            ),
            ReimbursementUpload.local_status == ReimbursementUploadLocalStatus.READY.value,
            ReimbursementUpload.size_bytes.is_not(None),
            ReimbursementUpload.sha256.is_not(None),
        )
    )
    if after_id is not None:
        query = query.where(ReimbursementUpload.id > after_id)
    rows = database.execute(query.order_by(ReimbursementUpload.id).limit(limit)).all()
    next_after = rows[-1][0].id if len(rows) == limit else None
    candidates = tuple(
        LinkedLocalReleaseCandidate(
            corp_id=submission.corp_id,
            user_id=submission.originator_user_id,
            submission_id=upload.submission_id,
            upload_id=upload.id,
            upload_status_version=upload.status_version,
            role=upload.role,
            local_storage_key=upload.local_storage_key,
            size_bytes=int(upload.size_bytes),
            sha256=str(upload.sha256),
            source_draft_file_id=upload.source_draft_file_id,
        )
        for upload, submission in rows
    )
    database.rollback()
    return candidates, next_after


def finalize_local_upload_release(
    database: Session,
    *,
    corp_id: str,
    user_id: str,
    submission_id: str,
    upload_id: str,
    expected_status_version: int,
    now: datetime | None = None,
) -> int:
    """Record a safe local physical deletion and its manifest disposition.

    ORIGINAL manifests share their object with a draft file. Both accounting
    rows are therefore released in the same transaction after the caller has
    deleted the object outside the SQLite write lock. Expired pre-commit files
    from a FAILED_FINAL submission become DISCARDED; successful OA-linked and
    remotely cleaned manifests retain their remote disposition.
    """

    _require_positive_integer(expected_status_version, name="expected_status_version")
    deleted_at = _naive_utc(now) if now is not None else utc_now()
    normalized_corp = _required_text(corp_id, maximum=128)
    normalized_user = _required_text(user_id, maximum=128)
    normalized_submission = _required_text(submission_id, maximum=36)
    normalized_upload = _required_text(upload_id, maximum=36)
    upload = database.scalar(
        select(ReimbursementUpload)
        .join(
            ReimbursementSubmission,
            ReimbursementSubmission.id == ReimbursementUpload.submission_id,
        )
        .join(
            ReimbursementDraft,
            ReimbursementDraft.id == ReimbursementSubmission.draft_id,
        )
        .where(
            ReimbursementUpload.id == normalized_upload,
            ReimbursementUpload.submission_id == normalized_submission,
            ReimbursementUpload.status_version == expected_status_version,
            ReimbursementUpload.local_status == ReimbursementUploadLocalStatus.READY.value,
            ReimbursementSubmission.corp_id == normalized_corp,
            ReimbursementSubmission.originator_user_id == normalized_user,
            or_(
                _linked_release_ready(),
                and_(
                    ReimbursementSubmission.process_instance_id.is_(None),
                    ReimbursementSubmission.status.in_(
                        {
                            ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value,
                            ReimbursementSubmissionStatus.FAILED_FINAL.value,
                        }
                    ),
                    ReimbursementUpload.upload_status == ReimbursementUploadStatus.CLEANED.value,
                ),
                and_(
                    ReimbursementSubmission.process_instance_id.is_(None),
                    ReimbursementSubmission.oa_create_started_at.is_(None),
                    ReimbursementSubmission.status
                    == ReimbursementSubmissionStatus.FAILED_FINAL.value,
                    ReimbursementDraft.status == ReimbursementDraftStatus.LOCKED.value,
                    ReimbursementDraft.locked_at.is_not(None),
                    ReimbursementDraft.expires_at <= deleted_at,
                    ReimbursementUpload.upload_status.in_(_FAILED_FINAL_LOCAL_DISCARD_STATUSES),
                    ReimbursementUpload.space_id.is_(None),
                    ReimbursementUpload.file_id.is_(None),
                    ReimbursementUpload.commit_started_at.is_(None),
                ),
            ),
        )
    )
    if upload is None:
        database.rollback()
        # A duplicate post-delete finalization is intentionally idempotent.
        completed = database.scalar(
            select(ReimbursementUpload)
            .join(
                ReimbursementSubmission,
                ReimbursementSubmission.id == ReimbursementUpload.submission_id,
            )
            .join(
                ReimbursementDraft,
                ReimbursementDraft.id == ReimbursementSubmission.draft_id,
            )
            .where(
                ReimbursementUpload.id == normalized_upload,
                ReimbursementUpload.submission_id == normalized_submission,
                ReimbursementUpload.status_version == expected_status_version + 1,
                ReimbursementUpload.local_status == ReimbursementUploadLocalStatus.DELETED.value,
                ReimbursementSubmission.corp_id == normalized_corp,
                ReimbursementSubmission.originator_user_id == normalized_user,
                or_(
                    _linked_release_ready(),
                    and_(
                        ReimbursementSubmission.process_instance_id.is_(None),
                        ReimbursementSubmission.status.in_(
                            {
                                ReimbursementSubmissionStatus.ORPHAN_CLEANUP.value,
                                ReimbursementSubmissionStatus.FAILED_FINAL.value,
                            }
                        ),
                        ReimbursementUpload.upload_status
                        == ReimbursementUploadStatus.CLEANED.value,
                    ),
                    and_(
                        ReimbursementSubmission.process_instance_id.is_(None),
                        ReimbursementSubmission.oa_create_started_at.is_(None),
                        ReimbursementSubmission.status
                        == ReimbursementSubmissionStatus.FAILED_FINAL.value,
                        ReimbursementDraft.status == ReimbursementDraftStatus.LOCKED.value,
                        ReimbursementDraft.locked_at.is_not(None),
                        ReimbursementDraft.expires_at <= deleted_at,
                        ReimbursementUpload.commit_started_at.is_(None),
                        ReimbursementUpload.upload_status
                        == ReimbursementUploadStatus.DISCARDED.value,
                        ReimbursementUpload.space_id.is_(None),
                        ReimbursementUpload.file_id.is_(None),
                    ),
                ),
            )
        )
        if completed is not None:
            return completed.status_version
        raise ReimbursementSubmissionConflict("local release candidate changed")
    try:
        if upload.source_draft_file_id is not None:
            source_result = database.execute(
                update(ReimbursementDraftFile)
                .where(
                    ReimbursementDraftFile.id == upload.source_draft_file_id,
                    ReimbursementDraftFile.draft_id == upload.draft_id,
                    ReimbursementDraftFile.storage_key == upload.local_storage_key,
                    ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
                    ReimbursementDraftFile.size_bytes == upload.size_bytes,
                    ReimbursementDraftFile.sha256 == upload.sha256,
                )
                .values(
                    file_status=ReimbursementDraftFileStatus.PURGED.value,
                    part_storage_key=None,
                    reservation_expires_at=None,
                    purged_at=deleted_at,
                    updated_at=deleted_at,
                )
                .execution_options(synchronize_session=False)
            )
            if source_result.rowcount != 1:
                raise ReimbursementSubmissionConflict(
                    "source draft file changed before local release"
                )
        upload_values: dict[str, object] = {
            "local_status": ReimbursementUploadLocalStatus.DELETED.value,
            "local_part_storage_key": None,
            "reservation_expires_at": None,
            "local_deleted_at": deleted_at,
            "status_version": expected_status_version + 1,
            "updated_at": deleted_at,
        }
        update_conditions: list[object] = []
        if upload.upload_status in _FAILED_FINAL_LOCAL_DISCARD_STATUSES:
            upload_values["upload_status"] = ReimbursementUploadStatus.DISCARDED.value
            update_conditions.extend(
                (
                    ReimbursementUpload.space_id.is_(None),
                    ReimbursementUpload.file_id.is_(None),
                    ReimbursementUpload.commit_started_at.is_(None),
                    exists(
                        select(ReimbursementSubmission.id)
                        .join(
                            ReimbursementDraft,
                            ReimbursementDraft.id == ReimbursementSubmission.draft_id,
                        )
                        .where(
                            ReimbursementSubmission.id == upload.submission_id,
                            ReimbursementSubmission.process_instance_id.is_(None),
                            ReimbursementSubmission.oa_create_started_at.is_(None),
                            ReimbursementSubmission.status
                            == ReimbursementSubmissionStatus.FAILED_FINAL.value,
                            ReimbursementDraft.status == ReimbursementDraftStatus.LOCKED.value,
                            ReimbursementDraft.locked_at.is_not(None),
                            ReimbursementDraft.expires_at <= deleted_at,
                        )
                    ),
                )
            )
        result = database.execute(
            update(ReimbursementUpload)
            .where(
                ReimbursementUpload.id == upload.id,
                ReimbursementUpload.submission_id == upload.submission_id,
                ReimbursementUpload.status_version == expected_status_version,
                ReimbursementUpload.upload_status == upload.upload_status,
                ReimbursementUpload.local_status == ReimbursementUploadLocalStatus.READY.value,
                *update_conditions,
            )
            .values(**upload_values)
            .execution_options(synchronize_session=False)
        )
        if result.rowcount != 1:
            raise ReimbursementSubmissionConflict("upload changed during local release")
        database.commit()
        database.expire_all()
    except Exception:
        database.rollback()
        raise
    return expected_status_version + 1


def _bundled_source_release_query(release_at: datetime):
    recovery = aliased(ReimbursementDraft)
    pre_commit = _FAILED_FINAL_LOCAL_DISCARD_STATUSES | {ReimbursementUploadStatus.DISCARDED.value}
    safe_pre_create = and_(
        ReimbursementSubmission.oa_create_started_at.is_(None),
        ~exists(
            select(ReimbursementUpload.id).where(
                ReimbursementUpload.submission_id == ReimbursementSubmission.id,
                or_(
                    ReimbursementUpload.upload_status.not_in(pre_commit),
                    ReimbursementUpload.commit_started_at.is_not(None),
                    ReimbursementUpload.space_id.is_not(None),
                    ReimbursementUpload.file_id.is_not(None),
                ),
            )
        ),
    )
    confirmed_cleanup = and_(
        ReimbursementSubmission.orphan_confirmed_at.is_not(None),
        ReimbursementSubmission.orphan_confirmation_code.is_not(None),
        ~exists(
            select(ReimbursementUpload.id).where(
                ReimbursementUpload.submission_id == ReimbursementSubmission.id,
                ReimbursementUpload.upload_status.not_in(
                    {
                        ReimbursementUploadStatus.CLEANED.value,
                        ReimbursementUploadStatus.DISCARDED.value,
                    }
                ),
            )
        ),
    )
    expired_safe_failure = and_(
        ReimbursementSubmission.status == ReimbursementSubmissionStatus.FAILED_FINAL.value,
        ReimbursementSubmission.process_instance_id.is_(None),
        ReimbursementSubmission.lease_token.is_(None),
        ReimbursementDraft.status == ReimbursementDraftStatus.LOCKED.value,
        ReimbursementDraft.locked_at.is_not(None),
        ReimbursementDraft.expires_at <= release_at,
        or_(safe_pre_create, confirmed_cleanup),
    )
    # Original files are local sources, not remote uploads. Success requires the
    # complete linked bundle; a definitive failure retains sources through TTL
    # and releases them only with durable evidence that no remote uncertainty remains.
    return (
        select(ReimbursementDraftFile, ReimbursementSubmission)
        .join(
            ReimbursementSubmission,
            ReimbursementSubmission.draft_id == ReimbursementDraftFile.draft_id,
        )
        .join(ReimbursementDraft, ReimbursementDraft.id == ReimbursementSubmission.draft_id)
        .where(
            ~exists(
                select(recovery.id).where(
                    recovery.recovery_source_draft_id == ReimbursementDraft.id,
                    recovery.recovery_pending.is_(True),
                )
            ),
            ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
            ReimbursementDraftFile.size_bytes.is_not(None),
            ReimbursementDraftFile.sha256.is_not(None),
            or_(
                expired_safe_failure,
                and_(
                    ReimbursementSubmission.status == ReimbursementSubmissionStatus.SUBMITTED.value,
                    ReimbursementSubmission.process_instance_id.is_not(None),
                    ~exists(
                        select(ReimbursementUpload.id).where(
                            ReimbursementUpload.submission_id == ReimbursementSubmission.id,
                            ReimbursementUpload.upload_status
                            != ReimbursementUploadStatus.LINKED.value,
                        )
                    ),
                    exists(
                        select(ReimbursementUpload.id).where(
                            ReimbursementUpload.submission_id == ReimbursementSubmission.id,
                            ReimbursementUpload.role == ReimbursementUploadRole.GENERATED_PDF.value,
                            ReimbursementUpload.upload_status
                            == ReimbursementUploadStatus.LINKED.value,
                        )
                    ),
                    exists(
                        select(ReimbursementUpload.id).where(
                            ReimbursementUpload.submission_id == ReimbursementSubmission.id,
                            ReimbursementUpload.role
                            == ReimbursementUploadRole.GENERATED_EXCEL.value,
                            ReimbursementUpload.upload_status
                            == ReimbursementUploadStatus.LINKED.value,
                        )
                    ),
                ),
            ),
        )
    )


def list_due_bundled_source_release_candidates(
    database: Session, *, corp_id: str, limit: int = 100, now: datetime | None = None,
    after_id: str | None = None,
) -> tuple[tuple[BundledSourceReleaseCandidate, ...], str | None]:
    _require_positive_integer(limit, name="limit")
    if limit > 1000:
        raise ValueError("limit must not exceed 1000")
    release_at = _naive_utc(now) if now is not None else utc_now()
    query = _bundled_source_release_query(release_at).where(
        ReimbursementSubmission.corp_id == corp_id, ReimbursementDraft.corp_id == corp_id,
    )
    if after_id is not None:
        query = query.where(ReimbursementDraftFile.id > after_id)
    rows = database.execute(query.order_by(ReimbursementDraftFile.id).limit(limit)).all()
    next_after = rows[-1][0].id if len(rows) == limit else None
    candidates = []
    for source, submission in rows:
        # Only immutable snapshot source identities are covered by the bundle.
        try:
            snapshot = json.loads(submission.form_snapshot_json)
        except (ValueError, TypeError):
            continue
        snapshot_files = snapshot.get("originalFiles") if isinstance(snapshot, dict) else None
        if not isinstance(snapshot_files, list) or not any(
            isinstance(entry, dict)
            and entry.get("draftFileId") == source.id
            and entry.get("storageKey") == source.storage_key
            and entry.get("sizeBytes") == source.size_bytes
            and entry.get("sha256") == source.sha256
            for entry in snapshot_files
        ):
            continue
        candidates.append(
            BundledSourceReleaseCandidate(
                submission.id,
                source.id,
                source.storage_key,
                int(source.size_bytes),
                str(source.sha256),
            )
        )
    database.rollback()
    return tuple(candidates), next_after


def finalize_bundled_source_release(
    database: Session, *, candidate: BundledSourceReleaseCandidate, now: datetime | None = None
) -> None:
    changed_at = _naive_utc(now) if now is not None else utc_now()
    row = database.execute(
        _bundled_source_release_query(changed_at).where(
            ReimbursementSubmission.id == candidate.submission_id,
            ReimbursementDraftFile.id == candidate.file_id,
            ReimbursementDraftFile.storage_key == candidate.storage_key,
            ReimbursementDraftFile.size_bytes == candidate.size_bytes,
            ReimbursementDraftFile.sha256 == candidate.sha256,
        )
    ).first()
    if row is None:
        database.rollback()
        raise ReimbursementSubmissionConflict("bundled source release candidate changed")
    source, _submission = row
    source.file_status = ReimbursementDraftFileStatus.PURGED.value
    source.part_storage_key = None
    source.reservation_expires_at = None
    source.purged_at = changed_at
    source.updated_at = changed_at
    database.commit()


def _record_recovered_transition(
    diagnostics: RequestDiagnostics | None,
    submission: ReimbursementSubmission,
    phase: ReimbursementSubmissionStatus,
    error_code: str | None = None,
    *,
    operation: str = "worker_transition",
    observed_at: datetime | None = None,
) -> None:
    if diagnostics is not None:
        fields: EventFields = {"kind": "oa", "operation": operation, "phase": phase.value}
        if error_code:
            fields["errorCode"] = error_code
        if observed_at is not None and observed_at.tzinfo is None:
            observed_at = observed_at.replace(tzinfo=UTC)
        diagnostics.enqueue(
            submission.corp_id, submission_request_id(submission.id), fields,
            observed_at=observed_at.timestamp() if observed_at else None,
            employee_id=submission.operator_user_id or submission.originator_user_id,
        )


def recover_expired_submission_leases(
    database: Session,
    *,
    corp_id: str,
    now: datetime | None = None,
    diagnostics: RequestDiagnostics | None = None,
) -> SubmissionRecoveryResult:
    """Fence abandoned non-idempotent calls before any job can be reclaimed.

    A lost OA-create response is reconciled; it is never retried as create. A
    lost Storage-commit response is not machine-recoverable with the documented
    API, so both the upload and its parent submission move to manual review.
    """

    cutoff = _naive_utc(now) if now is not None else utc_now()
    reconciliations = 0
    uncertain_uploads = 0
    manual_reviews = 0

    candidates = database.scalars(
        select(ReimbursementSubmission)
        .where(
            ReimbursementSubmission.corp_id == corp_id,
            ReimbursementSubmission.status.in_(
                {
                    ReimbursementSubmissionStatus.UPLOADING.value,
                    ReimbursementSubmissionStatus.OA_CREATING.value,
                }
            ),
            or_(
                ReimbursementSubmission.lease_expires_at.is_(None),
                ReimbursementSubmission.lease_expires_at <= cutoff,
            ),
        )
        .order_by(ReimbursementSubmission.updated_at, ReimbursementSubmission.id)
    ).all()
    for candidate in candidates:
        if candidate.status == ReimbursementSubmissionStatus.UPLOADING.value:
            committing = database.scalars(
                select(ReimbursementUpload).where(
                    ReimbursementUpload.submission_id == candidate.id,
                    ReimbursementUpload.draft_id == candidate.draft_id,
                    ReimbursementUpload.upload_status == ReimbursementUploadStatus.COMMITTING.value,
                )
            ).all()
            if not committing:
                continue
            error_code = "DINGTALK_STORAGE_COMMIT_UNCERTAIN"
            result = database.execute(
                update(ReimbursementSubmission)
                .where(
                    ReimbursementSubmission.id == candidate.id,
                    ReimbursementSubmission.corp_id == candidate.corp_id,
                    ReimbursementSubmission.originator_user_id == candidate.originator_user_id,
                    ReimbursementSubmission.status == ReimbursementSubmissionStatus.UPLOADING.value,
                    ReimbursementSubmission.status_version == candidate.status_version,
                    or_(
                        ReimbursementSubmission.lease_expires_at.is_(None),
                        ReimbursementSubmission.lease_expires_at <= cutoff,
                    ),
                )
                .values(
                    status=ReimbursementSubmissionStatus.MANUAL_REVIEW.value,
                    resume_status=None,
                    status_version=candidate.status_version + 1,
                    next_attempt_at=None,
                    lease_owner=None,
                    lease_token=None,
                    lease_expires_at=None,
                    last_error_code=error_code,
                    last_error_message="附件提交结果不确定，需要人工核对",
                    updated_at=cutoff,
                )
                .execution_options(synchronize_session=False)
            )
            if result.rowcount != 1:
                database.rollback()
                database.expire_all()
                continue
            upload_result = database.execute(
                update(ReimbursementUpload)
                .where(
                    ReimbursementUpload.submission_id == candidate.id,
                    ReimbursementUpload.draft_id == candidate.draft_id,
                    ReimbursementUpload.upload_status == ReimbursementUploadStatus.COMMITTING.value,
                )
                .values(
                    upload_status=ReimbursementUploadStatus.COMMIT_UNCERTAIN.value,
                    status_version=ReimbursementUpload.status_version + 1,
                    last_error_code=error_code,
                    updated_at=cutoff,
                )
                .execution_options(synchronize_session=False)
            )
            database.commit()
            _record_recovered_transition(
                diagnostics, candidate, ReimbursementSubmissionStatus.MANUAL_REVIEW, error_code,
            )
            uncertain_uploads += int(upload_result.rowcount or 0)
            manual_reviews += 1
            database.expire_all()
            continue

        deadline = candidate.reconciliation_deadline_at or cutoff
        error_code = "DINGTALK_OA_CREATE_RESULT_UNKNOWN"
        result = database.execute(
            update(ReimbursementSubmission)
            .where(
                ReimbursementSubmission.id == candidate.id,
                ReimbursementSubmission.corp_id == candidate.corp_id,
                ReimbursementSubmission.originator_user_id == candidate.originator_user_id,
                ReimbursementSubmission.status == ReimbursementSubmissionStatus.OA_CREATING.value,
                ReimbursementSubmission.status_version == candidate.status_version,
                or_(
                    ReimbursementSubmission.lease_expires_at.is_(None),
                    ReimbursementSubmission.lease_expires_at <= cutoff,
                ),
            )
            .values(
                status=ReimbursementSubmissionStatus.RECONCILING.value,
                resume_status=None,
                status_version=candidate.status_version + 1,
                next_attempt_at=cutoff,
                lease_owner=None,
                lease_token=None,
                lease_expires_at=None,
                reconciliation_deadline_at=deadline,
                last_error_code=error_code,
                last_error_message="审批创建结果不确定，正在核对",
                updated_at=cutoff,
            )
            .execution_options(synchronize_session=False)
        )
        if result.rowcount != 1:
            database.rollback()
            database.expire_all()
            continue
        database.commit()
        _record_recovered_transition(
            diagnostics, candidate, ReimbursementSubmissionStatus.RECONCILING, error_code,
        )
        database.expire_all()
        reconciliations += 1

    return SubmissionRecoveryResult(
        oa_create_reconciliations=reconciliations,
        uncertain_uploads=uncertain_uploads,
        manual_reviews=manual_reviews,
    )


def _require_leased_submission(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    now: datetime,
) -> ReimbursementSubmission:
    normalized_worker = _required_text(worker_id, maximum=128)
    submission = database.scalar(
        select(ReimbursementSubmission).where(
            *_lease_conditions(lease, worker_id=normalized_worker, now=now)
        )
    )
    if submission is None:
        database.rollback()
        raise ReimbursementSubmissionConflict("submission lease is stale or expired")
    return submission


def _require_leased_upload(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    upload_id: str,
    expected_status_version: int,
    submission_status: ReimbursementSubmissionStatus,
    now: datetime,
) -> ReimbursementUpload:
    _require_positive_integer(expected_status_version, name="expected_status_version")
    normalized_upload_id = _required_text(upload_id, maximum=36)
    normalized_worker = _required_text(worker_id, maximum=128)
    upload = database.scalar(
        select(ReimbursementUpload)
        .join(
            ReimbursementSubmission,
            ReimbursementSubmission.id == ReimbursementUpload.submission_id,
        )
        .where(
            ReimbursementUpload.id == normalized_upload_id,
            ReimbursementUpload.submission_id == lease.submission_id,
            ReimbursementUpload.status_version == expected_status_version,
            ReimbursementSubmission.status == submission_status.value,
            *_lease_conditions(lease, worker_id=normalized_worker, now=now),
        )
    )
    if upload is None:
        database.rollback()
        raise ReimbursementSubmissionConflict(
            "upload ownership, status version, or submission lease changed"
        )
    return upload


def _leased_submission_update(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    now: datetime,
    values: dict[str, object],
) -> SubmissionLease:
    normalized_worker = _required_text(worker_id, maximum=128)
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
        .where(*_lease_conditions(lease, worker_id=normalized_worker, now=now))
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
    return _updated_lease(lease, expected_status_version=new_version)


def _finish_submission(
    database: Session,
    *,
    lease: SubmissionLease,
    worker_id: str,
    now: datetime,
    status: ReimbursementSubmissionStatus,
    values: dict[str, object],
) -> int:
    normalized_worker = _required_text(worker_id, maximum=128)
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
        .where(*_lease_conditions(lease, worker_id=normalized_worker, now=now))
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


def _upload_update(
    database: Session,
    *,
    upload: ReimbursementUpload,
    lease: SubmissionLease,
    worker_id: str,
    now: datetime,
    values: dict[str, object],
) -> UploadCheckpoint:
    normalized_worker = _required_text(worker_id, maximum=128)
    old_version = upload.status_version
    new_version = old_version + 1
    if any(
        forbidden in values
        for forbidden in {
            "id",
            "submission_id",
            "draft_id",
            "status_version",
            "updated_at",
        }
    ):
        raise ValueError("unsafe upload checkpoint update")
    result = database.execute(
        update(ReimbursementUpload)
        .where(
            ReimbursementUpload.id == upload.id,
            ReimbursementUpload.submission_id == lease.submission_id,
            ReimbursementUpload.status_version == old_version,
            exists(
                select(ReimbursementSubmission.id).where(
                    *_lease_conditions(lease, worker_id=normalized_worker, now=now)
                )
            ),
        )
        .values(**values, status_version=new_version, updated_at=now)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        database.rollback()
        raise ReimbursementSubmissionConflict("upload checkpoint changed")
    try:
        database.commit()
        database.expire_all()
    except Exception:
        database.rollback()
        raise
    return UploadCheckpoint(
        upload_id=upload.id,
        upload_status=str(values.get("upload_status", upload.upload_status)),
        status_version=new_version,
    )


def _lease_conditions(
    lease: SubmissionLease,
    *,
    worker_id: str,
    now: datetime,
) -> tuple[object, ...]:
    if not isinstance(lease, SubmissionLease):
        raise ValueError("submission lease is required")
    _require_positive_integer(
        lease.expected_status_version,
        name="expected_status_version",
    )
    return (
        ReimbursementSubmission.id == _required_text(lease.submission_id, maximum=36),
        ReimbursementSubmission.corp_id == _required_text(lease.corp_id, maximum=128),
        ReimbursementSubmission.originator_user_id == _required_text(lease.user_id, maximum=128),
        ReimbursementSubmission.status_version == lease.expected_status_version,
        ReimbursementSubmission.lease_owner == _required_text(worker_id, maximum=128),
        ReimbursementSubmission.lease_token == _required_text(lease.lease_token, maximum=64),
        ReimbursementSubmission.lease_expires_at.is_not(None),
        ReimbursementSubmission.lease_expires_at > now,
    )


def _updated_lease(
    lease: SubmissionLease,
    *,
    expected_status_version: int,
) -> SubmissionLease:
    return SubmissionLease(
        corp_id=lease.corp_id,
        user_id=lease.user_id,
        submission_id=lease.submission_id,
        lease_token=lease.lease_token,
        expected_status_version=expected_status_version,
    )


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
    _required_text(actor.corp_id, maximum=128)
    _required_text(actor.user_id, maximum=128)
    if actor.operator_user_id is not None:
        _required_text(actor.operator_user_id, maximum=128)


def _idempotency_hash(value: str) -> str:
    normalized = _required_text(value, maximum=255)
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


def _required_text(value: str, *, maximum: int) -> str:
    if not isinstance(value, str):
        raise ValueError("text value is invalid")
    normalized = value.strip()
    if not normalized or len(normalized) > maximum or any(c in normalized for c in "\r\n\x00"):
        raise ValueError("text value is invalid")
    return normalized


def _require_positive_integer(value: int, *, name: str) -> None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"{name} must be a positive integer")


def _naive_utc(value: datetime) -> datetime:
    if not isinstance(value, datetime):
        raise ValueError("timestamp is invalid")
    if value.tzinfo is None:
        return value
    return value.astimezone(UTC).replace(tzinfo=None)


def _draft_not_found_error() -> ApiError:
    return ApiError("REIMBURSEMENT_DRAFT_NOT_FOUND", "草稿不存在", 404)
