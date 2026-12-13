from __future__ import annotations

import hashlib
from dataclasses import replace
from datetime import timedelta

import pytest
from sqlalchemy import select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.errors import ApiError
from app.core.request_diagnostics import RequestDiagnostics
from app.core.request_id import submission_request_id
from app.database.base import Base
from app.database.session import create_database_engine, create_session_factory
from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementDraftFileRole,
    ReimbursementDraftFileStatus,
    ReimbursementDraftStatus,
    ReimbursementSubmission,
    ReimbursementSubmissionStatus,
    ReimbursementUpload,
    ReimbursementUploadLocalStatus,
    ReimbursementUploadRole,
    ReimbursementUploadStatus,
    utc_now,
)
from app.services.reimbursement.reimbursement_drafts import DraftActor
from app.services.submission.reimbursement_submission_cleanup import (
    finalize_local_upload_release,
    list_due_linked_local_release_candidates,
)
from app.services.submission.reimbursement_submission_guards import ReimbursementSubmissionConflict
from app.services.submission.reimbursement_submission_leases import (
    claim_due_submission,
    recover_expired_submission_leases,
    renew_submission_lease,
)
from app.services.submission.reimbursement_submission_uploads import (
    begin_upload_commit,
    begin_upload_put,
    mark_upload_commit_uncertain,
    record_upload_committed,
    record_upload_put_done,
    remove_discarded_generated_upload,
    reset_rejected_upload_commit,
)
from app.services.submission.reimbursement_submissions import (
    advance_submission,
    begin_orphan_cleanup,
    checkpoint_oa_create,
    complete_orphan_cleanup,
    complete_verified_submission,
    create_submission,
    fail_submission_final,
    fail_submission_retryable,
    find_owned_submission_for_draft,
    mark_oa_create_uncertain,
    record_oa_instance,
    require_owned_submission,
)

_HASH_A = "a" * 64
_ACTOR = DraftActor(
    corp_id="corp-test",
    user_id="employee-1",
    department_id="department-1",
    department_name="测试部门",
)


@pytest.fixture
def database(tmp_path):
    engine = create_database_engine(f"sqlite:///{tmp_path / 'submission-state.db'}")
    Base.metadata.create_all(engine)
    session_factory = create_session_factory(engine)
    with session_factory() as session:
        yield session
    engine.dispose()


def _new_ready_draft(
    database: Session,
    *,
    actor: DraftActor = _ACTOR,
) -> tuple[ReimbursementDraft, ReimbursementDraftFile]:
    draft = ReimbursementDraft(
        corp_id=actor.corp_id,
        owner_user_id=actor.user_id,
        operator_user_id=actor.operator_user_id,
        status=ReimbursementDraftStatus.REVIEW_READY.value,
        revision=4,
        department_id=actor.department_id,
        department_name=actor.department_name,
        template_process_code="PROC-REIMBURSEMENT",
        template_config_version=7,
        schema_fingerprint=_HASH_A,
        input_json='{"companyValue":"北京"}',
        related_instance_ids_json='["travel-1"]',
        expires_at=utc_now() + timedelta(days=7),
    )
    database.add(draft)
    database.flush()
    source = ReimbursementDraftFile(
        draft_id=draft.id,
        sort_order=7,
        processing_role=ReimbursementDraftFileRole.ATTACHMENT_ONLY.value,
        file_status=ReimbursementDraftFileStatus.ACTIVE.value,
        storage_key=f"drafts/{draft.id}/invoice.pdf",
        part_storage_key=None,
        reserved_bytes=2048,
        reservation_expires_at=None,
        original_name="发票.pdf",
        extension="pdf",
        media_type="application/pdf",
        size_bytes=1024,
        sha256=_HASH_A,
    )
    database.add(source)
    database.commit()
    return draft, source


def _create(
    database: Session,
    draft: ReimbursementDraft,
    *,
    actor: DraftActor = _ACTOR,
    key: str = "submission-request-0001",
    now=None,
):
    snapshot = '{"snapshotVersion":6,"total":"100.00"}'
    return create_submission(
        database,
        actor=actor,
        draft_id=draft.id,
        expected_revision=4,
        originator_union_id="union-1",
        originator_name="测试员工",
        idempotency_key=key,
        snapshot_version=6,
        schema_fingerprint=_HASH_A,
        form_snapshot_json=snapshot,
        snapshot_sha256=hashlib.sha256(snapshot.encode()).hexdigest(),
        now=now,
    )


def test_delegated_submission_records_operator_and_isolates_pending_status(database):
    delegate = replace(_ACTOR, operator_user_id="hr-one")
    another_delegate = replace(_ACTOR, operator_user_id="hr-two")
    draft, _ = _new_ready_draft(database, actor=delegate)
    for actor in (_ACTOR, another_delegate):
        with pytest.raises(ApiError) as exc:
            _create(database, draft, actor=actor)
        assert exc.value.status_code == 404
    result = _create(database, draft, actor=delegate)
    task = require_owned_submission(database, actor=delegate, submission_id=result.submission_id)
    assert task.originator_user_id == _ACTOR.user_id
    assert task.operator_user_id == delegate.operator_user_id
    assert _create(database, draft, actor=delegate).submission_id == task.id
    for actor in (_ACTOR, another_delegate):
        with pytest.raises(ApiError) as exc:
            require_owned_submission(
                database, actor=actor, submission_id=task.id, allow_submitted_beneficiary=True
            )
        assert exc.value.status_code == 404


def _claim_to_validating(database: Session, draft: ReimbursementDraft, *, now):
    result = _create(database, draft, now=now)
    claim = claim_due_submission(
        database,
        corp_id=_ACTOR.corp_id,
        worker_id="worker-1",
        lease_seconds=120,
        now=now,
    )
    assert claim is not None
    lease = advance_submission(
        database,
        lease=claim.lease,
        worker_id="worker-1",
        to_status=ReimbursementSubmissionStatus.VALIDATING,
        now=now,
    )
    return result, lease


def _claim_to_uploading(database: Session, draft: ReimbursementDraft, *, now):
    result, lease = _claim_to_validating(database, draft, now=now)
    lease = advance_submission(
        database,
        lease=lease,
        worker_id="worker-1",
        to_status=ReimbursementSubmissionStatus.GENERATING_EXCEL,
        now=now,
    )
    submission = database.get(ReimbursementSubmission, result.submission_id)
    _add_generated_upload(database, submission)
    lease = advance_submission(
        database,
        lease=lease,
        worker_id="worker-1",
        to_status=ReimbursementSubmissionStatus.UPLOADING,
        now=now,
    )
    return result, lease


def _add_generated_upload(
    database: Session,
    submission: ReimbursementSubmission,
    *,
    status: ReimbursementUploadStatus = ReimbursementUploadStatus.PENDING,
) -> ReimbursementUpload:
    existing = database.scalars(
        select(ReimbursementUpload)
        .where(ReimbursementUpload.submission_id == submission.id)
        .order_by(ReimbursementUpload.sort_order)
    ).all()
    if existing:
        bundle, generated = existing
        for index, upload in enumerate((bundle, generated)):
            upload.upload_status = status.value
            if status in {
                ReimbursementUploadStatus.COMMITTED,
                ReimbursementUploadStatus.LINKED,
            }:
                upload.space_id = "space-generated"
                upload.file_id = f"file-generated-{index}"
            if status is ReimbursementUploadStatus.LINKED:
                upload.linked_at = utc_now()
        database.commit()
        return generated

    bundle = ReimbursementUpload(
        submission_id=submission.id,
        draft_id=submission.draft_id,
        source_draft_file_id=None,
        role=ReimbursementUploadRole.GENERATED_PDF.value,
        sort_order=0,
        local_storage_key=f"generated/{submission.id}/receipts.pdf",
        local_part_storage_key=None,
        local_status=ReimbursementUploadLocalStatus.READY.value,
        reserved_bytes=4096,
        reservation_expires_at=None,
        file_name="票据汇总.pdf",
        file_type="pdf",
        media_type="application/pdf",
        size_bytes=2048,
        sha256="a" * 64,
        upload_status=status.value,
    )
    generated = ReimbursementUpload(
        submission_id=submission.id,
        draft_id=submission.draft_id,
        source_draft_file_id=None,
        role=ReimbursementUploadRole.GENERATED_EXCEL.value,
        sort_order=1,
        local_storage_key=f"generated/{submission.id}/expense.xlsx",
        local_part_storage_key=None,
        local_status=ReimbursementUploadLocalStatus.READY.value,
        reserved_bytes=4096,
        reservation_expires_at=None,
        file_name="差旅费报销单.xlsx",
        file_type="xlsx",
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        size_bytes=2048,
        sha256="b" * 64,
        upload_status=status.value,
    )
    if status in {
        ReimbursementUploadStatus.COMMITTED,
        ReimbursementUploadStatus.LINKED,
    }:
        for index, upload in enumerate((bundle, generated)):
            upload.space_id = "space-generated"
            upload.file_id = f"file-generated-{index}"
    if status is ReimbursementUploadStatus.LINKED:
        bundle.linked_at = generated.linked_at = utc_now()
    database.add_all((bundle, generated))
    database.commit()
    return generated


def test_create_submission_locks_draft_without_copying_source_files(database: Session) -> None:
    draft, _source = _new_ready_draft(database)

    result = _create(database, draft)

    assert result.created is True
    assert result.idempotency_matched is True
    persisted_draft = database.get(ReimbursementDraft, draft.id)
    submission = database.get(ReimbursementSubmission, result.submission_id)
    assert persisted_draft.status == ReimbursementDraftStatus.LOCKED.value
    assert persisted_draft.revision == 5
    assert persisted_draft.locked_at is not None
    assert submission.snapshot_version == 6
    assert submission.form_snapshot_json == '{"snapshotVersion":6,"total":"100.00"}'
    assert submission.next_attempt_at is not None
    assert (
        database.scalar(
            select(ReimbursementUpload).where(
                ReimbursementUpload.submission_id == result.submission_id
            )
        )
        is None
    )


def test_existing_submission_is_reused_even_when_browser_has_a_new_key(
    database: Session,
) -> None:
    draft, _ = _new_ready_draft(database)
    first = _create(database, draft, key="first-browser-key")

    same = _create(database, draft, key="first-browser-key")
    replacement_key = _create(database, draft, key="new-browser-key")
    stale_page = create_submission(
        database,
        actor=_ACTOR,
        draft_id=draft.id,
        expected_revision=0,
        originator_union_id="",
        originator_name="",
        idempotency_key="refreshed-browser-key",
        snapshot_version=0,
        schema_fingerprint="invalid",
        form_snapshot_json="snapshot no longer available",
        snapshot_sha256="invalid",
    )

    assert same.submission_id == first.submission_id
    assert same.created is False
    assert same.idempotency_matched is True
    assert replacement_key.submission_id == first.submission_id
    assert replacement_key.created is False
    assert replacement_key.idempotency_matched is False
    assert stale_page.submission_id == first.submission_id
    assert stale_page.created is False
    assert stale_page.idempotency_matched is False
    assert database.query(ReimbursementSubmission).count() == 1
    assert (
        find_owned_submission_for_draft(
            database,
            actor=_ACTOR,
            draft_id=draft.id,
        ).id
        == first.submission_id
    )


def test_submission_creation_and_lookup_are_owner_and_corp_isolated(database: Session) -> None:
    draft, _ = _new_ready_draft(database)
    outsider = DraftActor(
        corp_id="other-corp",
        user_id=_ACTOR.user_id,
        department_id=_ACTOR.department_id,
        department_name=_ACTOR.department_name,
    )

    with pytest.raises(ApiError) as create_error:
        _create(database, draft, actor=outsider)
    assert create_error.value.code == "REIMBURSEMENT_DRAFT_NOT_FOUND"

    result = _create(database, draft)
    with pytest.raises(ApiError) as read_error:
        require_owned_submission(
            database,
            actor=outsider,
            submission_id=result.submission_id,
        )
    assert read_error.value.code == "REIMBURSEMENT_SUBMISSION_NOT_FOUND"
    assert (
        find_owned_submission_for_draft(
            database,
            actor=outsider,
            draft_id=draft.id,
        )
        is None
    )


def test_claim_lease_uses_status_version_and_counts_attempts(database: Session) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    result = _create(database, draft, now=now)

    claim = claim_due_submission(
        database,
        corp_id=_ACTOR.corp_id,
        worker_id="worker-1",
        lease_seconds=30,
        now=now,
    )

    assert claim is not None
    assert claim.lease.submission_id == result.submission_id
    assert claim.status == ReimbursementSubmissionStatus.QUEUED.value
    assert claim.lease.expected_status_version == 2
    submission = database.get(ReimbursementSubmission, result.submission_id)
    assert submission.attempt_count == 1
    assert submission.lease_owner == "worker-1"
    assert (
        claim_due_submission(
            database,
            corp_id=_ACTOR.corp_id,
            worker_id="worker-2",
            lease_seconds=30,
            now=now,
        )
        is None
    )

    renewed = renew_submission_lease(
        database,
        lease=claim.lease,
        worker_id="worker-1",
        lease_seconds=60,
        now=now + timedelta(seconds=1),
    )
    assert renewed.expected_status_version == 3
    with pytest.raises(ReimbursementSubmissionConflict):
        renew_submission_lease(
            database,
            lease=claim.lease,
            worker_id="worker-1",
            lease_seconds=60,
            now=now + timedelta(seconds=2),
        )


def test_retryable_failure_restores_exact_resume_status_when_due(database: Session) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    _create(database, draft, now=now)
    claim = claim_due_submission(
        database,
        corp_id=_ACTOR.corp_id,
        worker_id="worker-1",
        lease_seconds=60,
        now=now,
    )
    assert claim is not None
    validating = advance_submission(
        database,
        lease=claim.lease,
        worker_id="worker-1",
        to_status=ReimbursementSubmissionStatus.VALIDATING,
        now=now,
    )
    retry_at = now + timedelta(minutes=2)

    fail_submission_retryable(
        database,
        lease=validating,
        worker_id="worker-1",
        next_attempt_at=retry_at,
        error_code="TEMPORARY",
        error_message="稍后重试",
        now=now,
    )

    assert (
        claim_due_submission(
            database,
            corp_id=_ACTOR.corp_id,
            worker_id="worker-2",
            lease_seconds=60,
            now=retry_at - timedelta(seconds=1),
        )
        is None
    )
    resumed = claim_due_submission(
        database,
        corp_id=_ACTOR.corp_id,
        worker_id="worker-2",
        lease_seconds=60,
        now=retry_at,
    )
    assert resumed is not None
    assert resumed.status == ReimbursementSubmissionStatus.VALIDATING.value
    persisted = database.get(ReimbursementSubmission, resumed.lease.submission_id)
    assert persisted.resume_status is None
    assert persisted.attempt_count == 2


def test_upload_and_oa_checkpoints_are_persisted_before_remote_boundaries(
    database: Session,
) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    result, lease = _claim_to_uploading(database, draft, now=now)
    submission = database.get(ReimbursementSubmission, result.submission_id)
    generated = _add_generated_upload(database, submission)
    uploads = database.scalars(
        select(ReimbursementUpload)
        .where(ReimbursementUpload.submission_id == submission.id)
        .order_by(ReimbursementUpload.sort_order)
    ).all()

    versions: dict[str, int] = {}
    for upload in uploads:
        putting = begin_upload_put(
            database,
            lease=lease,
            worker_id="worker-1",
            upload_id=upload.id,
            expected_status_version=upload.status_version,
            now=now,
        )
        put_done = record_upload_put_done(
            database,
            lease=lease,
            worker_id="worker-1",
            upload_id=upload.id,
            expected_status_version=putting.status_version,
            now=now,
        )
        committing = begin_upload_commit(
            database,
            lease=lease,
            worker_id="worker-1",
            upload_id=upload.id,
            expected_status_version=put_done.status_version,
            now=now,
        )
        persisted = database.get(ReimbursementUpload, upload.id)
        assert persisted.upload_status == ReimbursementUploadStatus.COMMITTING.value
        assert persisted.commit_started_at == now
        committed = record_upload_committed(
            database,
            lease=lease,
            worker_id="worker-1",
            upload_id=upload.id,
            expected_status_version=committing.status_version,
            space_id=f"space-{upload.id}",
            file_id=f"file-{upload.id}",
            file_name=f"remote-{upload.file_name}",
            file_size=upload.size_bytes,
            file_type=upload.file_type,
            now=now,
        )
        versions[upload.id] = committed.status_version
        database.refresh(upload)
        assert upload.file_name.startswith("remote-")

    request = '{"processCode":"PROC-REIMBURSEMENT"}'
    request_hash = hashlib.sha256(request.encode()).hexdigest()
    oa_lease = checkpoint_oa_create(
        database,
        lease=lease,
        worker_id="worker-1",
        oa_request_json=request,
        oa_request_hash=request_hash,
        reconciliation_deadline_at=now + timedelta(minutes=30),
        now=now,
    )

    persisted_submission = database.get(ReimbursementSubmission, submission.id)
    assert persisted_submission.status == ReimbursementSubmissionStatus.OA_CREATING.value
    assert persisted_submission.oa_request_json == request
    assert persisted_submission.oa_request_hash == request_hash
    assert database.get(ReimbursementUpload, generated.id).status_version == versions[generated.id]
    assert oa_lease.expected_status_version == lease.expected_status_version + 1


def test_put_done_can_restart_with_a_fresh_process_local_ticket(database: Session) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    result, lease = _claim_to_uploading(database, draft, now=now)
    upload = database.scalar(
        select(ReimbursementUpload).where(ReimbursementUpload.submission_id == result.submission_id)
    )
    putting = begin_upload_put(
        database,
        lease=lease,
        worker_id="worker-1",
        upload_id=upload.id,
        expected_status_version=upload.status_version,
        now=now,
    )
    put_done = record_upload_put_done(
        database,
        lease=lease,
        worker_id="worker-1",
        upload_id=upload.id,
        expected_status_version=putting.status_version,
        now=now,
    )
    retry_at = now + timedelta(seconds=10)
    fail_submission_retryable(
        database,
        lease=lease,
        worker_id="worker-1",
        next_attempt_at=retry_at,
        error_code="WORKER_RESTARTED",
        error_message="process-local ticket was lost",
        now=now,
    )
    resumed = claim_due_submission(
        database,
        corp_id=_ACTOR.corp_id,
        worker_id="worker-2",
        lease_seconds=60,
        now=retry_at,
    )
    assert resumed is not None
    assert resumed.status == ReimbursementSubmissionStatus.UPLOADING.value

    restarted = begin_upload_put(
        database,
        lease=resumed.lease,
        worker_id="worker-2",
        upload_id=upload.id,
        expected_status_version=put_done.status_version,
        now=retry_at,
    )

    persisted = database.get(ReimbursementUpload, upload.id)
    assert restarted.upload_status == ReimbursementUploadStatus.PUTTING.value
    assert persisted.put_started_at == retry_at
    assert persisted.attempt_count == 2


def test_definitive_commit_rejection_resets_only_that_checkpoint(database: Session) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    result, lease = _claim_to_uploading(database, draft, now=now)
    upload = database.scalar(
        select(ReimbursementUpload).where(ReimbursementUpload.submission_id == result.submission_id)
    )
    upload.upload_status = ReimbursementUploadStatus.PUT_DONE.value
    upload.put_started_at = now - timedelta(seconds=5)
    database.commit()
    committing = begin_upload_commit(
        database,
        lease=lease,
        worker_id="worker-1",
        upload_id=upload.id,
        expected_status_version=upload.status_version,
        now=now,
    )

    with pytest.raises(ValueError, match="size differs"):
        record_upload_committed(
            database,
            lease=lease,
            worker_id="worker-1",
            upload_id=upload.id,
            expected_status_version=committing.status_version,
            space_id="space-remote",
            file_id="file-remote",
            file_name="invoice(1).pdf",
            file_size=upload.size_bytes + 1,
            file_type="pdf",
            now=now,
        )
    database.refresh(upload)
    assert upload.upload_status == ReimbursementUploadStatus.COMMITTING.value
    assert upload.file_name != "invoice(1).pdf"

    reset = reset_rejected_upload_commit(
        database,
        lease=lease,
        worker_id="worker-1",
        upload_id=upload.id,
        expected_status_version=committing.status_version,
        error_code="DINGTALK_STORAGE_COMMIT_REJECTED",
        now=now,
    )

    persisted = database.get(ReimbursementUpload, upload.id)
    assert reset.upload_status == ReimbursementUploadStatus.PENDING.value
    assert persisted.put_started_at is None
    assert persisted.commit_started_at is None
    assert persisted.space_id is None
    assert persisted.file_id is None
    assert persisted.last_error_code == "DINGTALK_STORAGE_COMMIT_REJECTED"


def test_expired_oa_create_lease_moves_to_reconciliation_never_create_retry(
    database: Session,
) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    result, lease = _claim_to_uploading(database, draft, now=now)
    submission = database.get(ReimbursementSubmission, result.submission_id)
    generated = _add_generated_upload(
        database,
        submission,
        status=ReimbursementUploadStatus.COMMITTED,
    )
    request = '{"processCode":"PROC-REIMBURSEMENT"}'
    oa_lease = checkpoint_oa_create(
        database,
        lease=lease,
        worker_id="worker-1",
        oa_request_json=request,
        oa_request_hash=hashlib.sha256(request.encode()).hexdigest(),
        reconciliation_deadline_at=now + timedelta(minutes=30),
        now=now,
    )
    assert generated.file_id is not None

    diagnostics = RequestDiagnostics(None)
    foreign = recover_expired_submission_leases(
        database, corp_id="corp-other", now=now + timedelta(seconds=121),
    )
    assert foreign.oa_create_reconciliations == 0
    assert database.get(ReimbursementSubmission, submission.id).status == "OA_CREATING"
    recovered = recover_expired_submission_leases(
        database,
        corp_id=_ACTOR.corp_id,
        now=now + timedelta(seconds=121),
        diagnostics=diagnostics,
    )

    assert recovered.oa_create_reconciliations == 1
    persisted = database.get(ReimbursementSubmission, submission.id)
    assert persisted.status == ReimbursementSubmissionStatus.RECONCILING.value
    assert persisted.lease_token is None
    assert persisted.status_version == oa_lease.expected_status_version + 1
    event = diagnostics.search(
        _ACTOR.corp_id, "integration-admin", submission_request_id(submission.id), None,
    )["latest"]
    assert event["phase"] == "RECONCILING"
    assert event["errorCode"] == "DINGTALK_OA_CREATE_RESULT_UNKNOWN"
    diagnostics.close()
    reclaimed = claim_due_submission(
        database,
        corp_id=_ACTOR.corp_id,
        worker_id="worker-2",
        lease_seconds=60,
        now=now + timedelta(seconds=121),
    )
    assert reclaimed is not None
    assert reclaimed.status == ReimbursementSubmissionStatus.RECONCILING.value
    assert reclaimed.oa_request_json == request


def _resume_interrupted_work_after_other_employee(database, first, lease, now, expected_resume):
    colleague = replace(_ACTOR, user_id="employee-2")
    second_draft, _ = _new_ready_draft(database, actor=colleague)
    second = _create(database, second_draft, actor=colleague, now=now + timedelta(seconds=1))
    expired = now + timedelta(seconds=121)

    def claim(at):
        return claim_due_submission(
            database, corp_id=_ACTOR.corp_id, worker_id="worker-2", lease_seconds=120, now=at,
        )

    assert claim(expired).lease.submission_id == second.submission_id
    interrupted = database.get(ReimbursementSubmission, first.submission_id)
    assert interrupted.status == "FAILED_RETRYABLE" and interrupted.resume_status == expected_resume
    assert interrupted.attempt_count == 1 and interrupted.lease_token is None
    assert interrupted.next_attempt_at == expired + timedelta(seconds=10)
    retry_at = interrupted.next_attempt_at
    assert claim(retry_at - timedelta(seconds=1)) is None
    resumed = claim(retry_at)
    assert resumed.lease.submission_id == first.submission_id and resumed.status == expected_resume
    with pytest.raises(ReimbursementSubmissionConflict):
        renew_submission_lease(
            database, lease=lease, worker_id="worker-1", lease_seconds=120, now=retry_at,
        )
    return resumed, retry_at


@pytest.mark.parametrize("post_upload", [False, True])
def test_expired_approval_check_yields_to_new_submissions_and_resumes_after_backoff(
    database: Session, post_upload: bool,
) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    if post_upload:
        first, lease = _claim_to_uploading(database, draft, now=now)
        submission = database.get(ReimbursementSubmission, first.submission_id)
        upload = _add_generated_upload(
            database, submission, status=ReimbursementUploadStatus.COMMITTED,
        )
        _resume_interrupted_work_after_other_employee(database, first, lease, now, "UPLOADING")
        assert upload.upload_status == "COMMITTED" and upload.file_id == "file-generated-1"
    else:
        first, lease = _claim_to_validating(database, draft, now=now)
        _resume_interrupted_work_after_other_employee(database, first, lease, now, "VALIDATING")


@pytest.mark.parametrize("completed", [False, True])
def test_expired_signed_put_yields_to_new_submissions_and_resumes_after_backoff(
    database: Session, completed: bool,
) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    first, lease = _claim_to_uploading(database, draft, now=now)
    upload = database.scalar(
        select(ReimbursementUpload).where(ReimbursementUpload.submission_id == first.submission_id)
    )
    checkpoint = begin_upload_put(
        database, lease=lease, worker_id="worker-1", upload_id=upload.id,
        expected_status_version=upload.status_version, now=now,
    )
    if completed:
        checkpoint = record_upload_put_done(
            database, lease=lease, worker_id="worker-1", upload_id=upload.id,
            expected_status_version=checkpoint.status_version, now=now,
        )
    resumed, retry_at = _resume_interrupted_work_after_other_employee(
        database, first, lease, now, "UPLOADING",
    )
    restarted = begin_upload_put(
        database, lease=resumed.lease, worker_id="worker-2", upload_id=upload.id,
        expected_status_version=checkpoint.status_version, now=retry_at,
    )
    assert restarted.upload_status == "PUTTING"


@pytest.mark.parametrize("phase", ["space", "next_file", "readback", "cleanup"])
def test_expired_remote_work_yields_and_preserves_the_last_checkpoint(
    database: Session, phase: str,
) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    first, lease = _claim_to_uploading(database, draft, now=now)
    submission = database.get(ReimbursementSubmission, first.submission_id)
    files = database.scalars(
        select(ReimbursementUpload).where(ReimbursementUpload.submission_id == submission.id)
        .order_by(ReimbursementUpload.sort_order)
    ).all()
    committed = {"space": 0, "next_file": 1, "readback": 2, "cleanup": 2}[phase]
    for index, upload in enumerate(files[:committed]):
        upload.upload_status = "COMMITTED"
        upload.space_id = "space-generated"
        upload.file_id = f"file-generated-{index}"
    database.commit()
    resume = "UPLOADING"
    if phase == "readback":
        request = '{"processCode":"PROC-REIMBURSEMENT"}'
        lease = checkpoint_oa_create(
            database, lease=lease, worker_id="worker-1", oa_request_json=request,
            oa_request_hash=hashlib.sha256(request.encode()).hexdigest(),
            reconciliation_deadline_at=now + timedelta(minutes=30), now=now,
        )
        lease = record_oa_instance(
            database, lease=lease, worker_id="worker-1", process_instance_id="oa-1", now=now,
        )
        resume = "VERIFYING"
    elif phase == "cleanup":
        lease = begin_orphan_cleanup(
            database, lease=lease, worker_id="worker-1", confirmation_code="CHECK_FAILED", now=now,
        )
        resume = "ORPHAN_CLEANUP"
    _resume_interrupted_work_after_other_employee(database, first, lease, now, resume)
    assert submission.process_instance_id == ("oa-1" if phase == "readback" else None)
    assert [file.file_id for file in files[:committed]] == [
        f"file-generated-{i}" for i in range(committed)
    ]
    assert all(file.upload_status == "PENDING" for file in files[committed:])


def test_expired_commit_checkpoint_stops_in_manual_review(database: Session) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    result, lease = _claim_to_uploading(database, draft, now=now)
    upload = database.scalar(
        select(ReimbursementUpload).where(ReimbursementUpload.submission_id == result.submission_id)
    )
    upload.upload_status = ReimbursementUploadStatus.PUT_DONE.value
    database.commit()
    committing = begin_upload_commit(
        database,
        lease=lease,
        worker_id="worker-1",
        upload_id=upload.id,
        expected_status_version=upload.status_version,
        now=now,
    )

    diagnostics = RequestDiagnostics(None)
    recovered = recover_expired_submission_leases(
        database,
        corp_id=_ACTOR.corp_id,
        now=now + timedelta(seconds=121),
        diagnostics=diagnostics,
    )

    assert recovered.uncertain_uploads == 1
    assert recovered.manual_reviews == 1
    event = diagnostics.search(
        _ACTOR.corp_id, "integration-admin", submission_request_id(result.submission_id), None,
    )["latest"]
    assert event["phase"] == "MANUAL_REVIEW"
    assert event["errorCode"] == "DINGTALK_STORAGE_COMMIT_UNCERTAIN"
    diagnostics.close()
    assert (
        database.get(ReimbursementUpload, upload.id).upload_status
        == ReimbursementUploadStatus.COMMIT_UNCERTAIN.value
    )
    assert database.get(ReimbursementUpload, upload.id).status_version == (
        committing.status_version + 1
    )
    submission = database.get(ReimbursementSubmission, result.submission_id)
    assert submission.status == ReimbursementSubmissionStatus.MANUAL_REVIEW.value
    assert submission.lease_token is None


def test_explicit_commit_uncertainty_atomically_stops_parent(database: Session) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    result, lease = _claim_to_uploading(database, draft, now=now)
    upload = database.scalar(
        select(ReimbursementUpload).where(ReimbursementUpload.submission_id == result.submission_id)
    )
    upload.upload_status = ReimbursementUploadStatus.PUT_DONE.value
    database.commit()
    committing = begin_upload_commit(
        database,
        lease=lease,
        worker_id="worker-1",
        upload_id=upload.id,
        expected_status_version=upload.status_version,
        now=now,
    )

    mark_upload_commit_uncertain(
        database,
        lease=lease,
        worker_id="worker-1",
        upload_id=upload.id,
        expected_status_version=committing.status_version,
        error_code="COMMIT_TIMEOUT",
        error_message="附件提交响应超时",
        now=now,
    )

    assert (
        database.get(ReimbursementUpload, upload.id).upload_status
        == ReimbursementUploadStatus.COMMIT_UNCERTAIN.value
    )
    assert (
        database.get(ReimbursementSubmission, result.submission_id).status
        == ReimbursementSubmissionStatus.MANUAL_REVIEW.value
    )


@pytest.mark.parametrize("already_linked", [0, 1, 2])
def test_verified_submission_links_attachments_atomically_and_resumes_partial_linking(
    database: Session, already_linked: int,
) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    result, lease = _claim_to_uploading(database, draft, now=now)
    submission = database.get(ReimbursementSubmission, result.submission_id)
    generated = _add_generated_upload(
        database,
        submission,
        status=ReimbursementUploadStatus.COMMITTED,
    )
    original = database.scalar(
        select(ReimbursementUpload).where(
            ReimbursementUpload.submission_id == submission.id,
            ReimbursementUpload.role == ReimbursementUploadRole.GENERATED_PDF.value,
        )
    )
    request = '{"processCode":"PROC-REIMBURSEMENT"}'
    lease = checkpoint_oa_create(
        database,
        lease=lease,
        worker_id="worker-1",
        oa_request_json=request,
        oa_request_hash=hashlib.sha256(request.encode()).hexdigest(),
        reconciliation_deadline_at=now + timedelta(minutes=30),
        now=now,
    )
    lease = mark_oa_create_uncertain(
        database,
        lease=lease,
        worker_id="worker-1",
        error_code="CREATE_TIMEOUT",
        error_message="创建响应超时",
        now=now,
    )
    lease = record_oa_instance(
        database,
        lease=lease,
        worker_id="worker-1",
        process_instance_id="oa-instance-1",
        now=now,
    )

    upload_ids = (original.id, generated.id)
    submission_id = submission.id
    for upload_id in upload_ids[:already_linked]:
        historic = database.get(ReimbursementUpload, upload_id)
        historic.upload_status = ReimbursementUploadStatus.LINKED.value
        historic.linked_at = now - timedelta(seconds=1)
        historic.status_version += 1
    database.commit()

    def upload_state():
        rows = [database.get(ReimbursementUpload, upload_id) for upload_id in upload_ids]
        return [(row.upload_status, row.linked_at, row.status_version) for row in rows]

    before = upload_state()
    # Even a fully linked historical upload set must wait for verified success.
    assert list_due_linked_local_release_candidates(database, corp_id=_ACTOR.corp_id)[0] == ()
    if already_linked:
        with pytest.raises(ReimbursementSubmissionConflict):
            finalize_local_upload_release(
                database,
                corp_id=submission.corp_id,
                user_id=submission.originator_user_id,
                submission_id=submission_id,
                upload_id=original.id,
                expected_status_version=original.status_version,
            )

    def finish(process_instance_id: str = "oa-instance-1"):
        return complete_verified_submission(
            database,
            lease=lease,
            worker_id="worker-1",
            process_instance_id=process_instance_id,
            business_id="business-1",
            approval_url="dingtalk://oa-instance-1",
            now=now,
        )

    with pytest.raises(ReimbursementSubmissionConflict, match="verified OA identity changed"):
        finish("some-other-instance")
    assert upload_state() == before

    database.execute(text("""
        CREATE TRIGGER synthetic_finalize_failure
        BEFORE UPDATE OF status ON reimbursement_submissions
        WHEN NEW.status = 'SUBMITTED'
        BEGIN
            SELECT RAISE(ABORT, 'synthetic finalize failure');
        END
    """))
    database.commit()
    with pytest.raises(IntegrityError, match="synthetic finalize failure"):
        finish()
    assert upload_state() == before
    assert database.get(ReimbursementSubmission, submission_id).status == "VERIFYING"
    database.execute(text("DROP TRIGGER synthetic_finalize_failure"))
    database.commit()

    finish()
    assert upload_state() == [
        *before[:already_linked],
        *[("LINKED", now, version + 1) for _, _, version in before[already_linked:]],
    ]
    persisted = database.get(ReimbursementSubmission, submission_id)
    assert persisted.status == ReimbursementSubmissionStatus.SUBMITTED.value
    assert persisted.process_instance_id == "oa-instance-1"
    assert persisted.business_id == "business-1"
    assert persisted.lease_token is None
    assert persisted.approval_url == "dingtalk://oa-instance-1"
    assert list_due_linked_local_release_candidates(database, corp_id="corp-other")[0] == ()
    candidates, _ = list_due_linked_local_release_candidates(database, corp_id=_ACTOR.corp_id)
    assert {item.upload_id for item in candidates} == set(upload_ids)
    # Once SUBMITTED, the database prevents loss of a frozen manifest entry.
    with pytest.raises(IntegrityError, match="cannot lose uploads"):
        database.delete(database.get(ReimbursementUpload, generated.id))
        database.flush()
    database.rollback()


@pytest.mark.parametrize("status", ["PENDING", "PUTTING", "PUT_DONE"])
def test_failed_upload_release_checks_expiry_and_commit_before_idempotent_discard(
    database: Session, status: str,
) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    expires_at = draft.expires_at
    result, lease = _claim_to_uploading(database, draft, now=now)
    first, second = database.scalars(
        select(ReimbursementUpload).where(ReimbursementUpload.submission_id == result.submission_id)
    ).all()
    first.upload_status = second.upload_status = status
    # A pre-commit status alone cannot disprove a recorded remote commit attempt.
    second.commit_started_at = now
    database.commit()
    fail_submission_final(
        database, lease=lease, worker_id="worker-1", error_code="TEST_FAILED",
        error_message="合成上传失败", now=now,
    )

    def candidates(at):
        rows, _ = list_due_linked_local_release_candidates(database, corp_id=_ACTOR.corp_id, now=at)
        return [row.upload_id for row in rows]

    def finalize(upload_id, version, at):
        return finalize_local_upload_release(
            database, corp_id=_ACTOR.corp_id, user_id=_ACTOR.user_id,
            submission_id=result.submission_id, upload_id=upload_id,
            expected_status_version=version, now=at,
        )

    version = first.status_version
    assert candidates(now) == []
    with pytest.raises(ReimbursementSubmissionConflict):
        finalize(first.id, version, now)
    assert candidates(expires_at) == [first.id]
    with pytest.raises(ReimbursementSubmissionConflict):
        finalize(second.id, second.status_version, expires_at)
    assert finalize(first.id, version, expires_at) == version + 1
    assert finalize(first.id, version, expires_at) == version + 1
    assert (first.upload_status, first.local_status) == ("DISCARDED", "DELETED")
    assert second.local_status == "READY"
    assert candidates(expires_at) == []


def test_discarded_generated_excel_can_be_removed_under_generation_lease(
    database: Session,
) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    result = _create(database, draft, now=now)
    claim = claim_due_submission(
        database,
        corp_id=_ACTOR.corp_id,
        worker_id="worker-1",
        lease_seconds=60,
        now=now,
    )
    assert claim is not None
    lease = advance_submission(
        database,
        lease=claim.lease,
        worker_id="worker-1",
        to_status=ReimbursementSubmissionStatus.VALIDATING,
        now=now,
    )
    lease = advance_submission(
        database,
        lease=lease,
        worker_id="worker-1",
        to_status=ReimbursementSubmissionStatus.GENERATING_EXCEL,
        now=now,
    )
    submission = database.get(ReimbursementSubmission, result.submission_id)
    discarded = _add_generated_upload(database, submission)
    discarded.upload_status = ReimbursementUploadStatus.DISCARDED.value
    discarded.local_status = ReimbursementUploadLocalStatus.DELETED.value
    discarded.local_deleted_at = now
    database.commit()

    assert remove_discarded_generated_upload(
        database,
        lease=lease,
        worker_id="worker-1",
        upload_id=discarded.id,
        expected_status_version=discarded.status_version,
        now=now,
    )
    assert database.get(ReimbursementUpload, discarded.id) is None


def test_explicit_oa_rejection_can_enter_and_complete_orphan_cleanup(
    database: Session,
) -> None:
    now = utc_now()
    draft, _ = _new_ready_draft(database)
    result, lease = _claim_to_uploading(database, draft, now=now)
    submission = database.get(ReimbursementSubmission, result.submission_id)
    generated = _add_generated_upload(
        database,
        submission,
        status=ReimbursementUploadStatus.COMMITTED,
    )
    original = database.scalar(
        select(ReimbursementUpload).where(
            ReimbursementUpload.submission_id == submission.id,
            ReimbursementUpload.role == ReimbursementUploadRole.GENERATED_PDF.value,
        )
    )
    request = '{"processCode":"PROC-REIMBURSEMENT"}'
    lease = checkpoint_oa_create(
        database,
        lease=lease,
        worker_id="worker-1",
        oa_request_json=request,
        oa_request_hash=hashlib.sha256(request.encode()).hexdigest(),
        reconciliation_deadline_at=now + timedelta(minutes=30),
        now=now,
    )
    cleanup_lease = begin_orphan_cleanup(
        database,
        lease=lease,
        worker_id="worker-1",
        confirmation_code="EXPLICIT_4XX_REJECTION",
        now=now,
    )
    for upload in (original, generated):
        persisted = database.get(ReimbursementUpload, upload.id)
        persisted.upload_status = ReimbursementUploadStatus.CLEANED.value
        persisted.cleanup_started_at = now
        persisted.cleaned_at = now
    database.commit()

    complete_orphan_cleanup(
        database,
        lease=cleanup_lease,
        worker_id="worker-1",
        error_code="DINGTALK_REJECTED",
        error_message="钉钉明确拒绝创建审批",
        now=now,
    )

    assert database.get(ReimbursementSubmission, submission.id).status == (
        ReimbursementSubmissionStatus.FAILED_FINAL.value
    )
    cleanup_candidates, _ = list_due_linked_local_release_candidates(
        database, corp_id=_ACTOR.corp_id,
    )
    assert {item.upload_id for item in cleanup_candidates} == {original.id, generated.id}
    for candidate in cleanup_candidates:
        finalize_local_upload_release(
            database,
            corp_id=candidate.corp_id,
            user_id=candidate.user_id,
            submission_id=candidate.submission_id,
            upload_id=candidate.upload_id,
            expected_status_version=candidate.upload_status_version,
            now=now,
        )


@pytest.mark.parametrize("flag", ["workspace_retired", "recovery_pending"])
def test_submission_final_cas_rejects_state_changed_after_initial_read(database, monkeypatch, flag):
    draft, _ = _new_ready_draft(database)
    execute = database.execute
    intercepted = False

    def retire_before_compare_and_swap(statement, *args, **kwargs):
        nonlocal intercepted
        if (getattr(statement, "is_update", False)
                and statement.table.name == "reimbursement_drafts" and not intercepted):
            intercepted = True
            database.connection().execute(update(ReimbursementDraft).where(
                ReimbursementDraft.id == draft.id,
            ).values(**{flag: True}))
        return execute(statement, *args, **kwargs)

    monkeypatch.setattr(database, "execute", retire_before_compare_and_swap)
    with pytest.raises((ApiError, ReimbursementSubmissionConflict)):
        _create(database, draft)
    assert intercepted
    assert database.scalar(select(ReimbursementSubmission.id)) is None
