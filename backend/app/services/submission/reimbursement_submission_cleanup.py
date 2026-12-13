"""Scan and release local submission files after verification or safe failure."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from functools import partial
from typing import TypeVar

from sqlalchemy import Select, and_, exists, or_, select, update
from sqlalchemy.orm import InstrumentedAttribute, Session, aliased, sessionmaker
from sqlalchemy.sql import ColumnElement

from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementDraftFile,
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
from app.services.materials.reimbursement_staging import ReimbursementStaging
from app.services.submission.reimbursement_submission_guards import (
    PRE_COMMIT_UPLOAD_STATUSES,
    ReimbursementSubmissionConflict,
    naive_utc,
    require_positive_integer,
    required_text,
)

logger = logging.getLogger(__name__)

_T = TypeVar("_T")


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
    corp_id: str
    submission_id: str
    snapshot_sha256: str
    file_id: str
    storage_key: str
    size_bytes: int
    sha256: str


class LinkedLocalFileMaintenance:
    """Release safe local bytes, then CAS all affected accounting rows."""

    def __init__(
        self,
        *,
        corp_id: str,
        session_factory: sessionmaker[Session],
        staging: ReimbursementStaging,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self._corp_id = corp_id
        self._session_factory = session_factory
        self._staging = staging
        self._clock = clock or utc_now
        self._upload_cursor: str | None = None
        self._source_cursor: str | None = None

    async def _database_call(self, operation: Callable[[Session], _T]) -> _T:
        def run() -> _T:
            with self._session_factory() as database:
                return operation(database)

        return await asyncio.to_thread(run)

    async def release_linked_local_files(self, *, limit: int) -> int:
        release_at = self._clock()
        scan_uploads = partial(
            list_due_linked_local_release_candidates,
            corp_id=self._corp_id,
            limit=limit,
            now=release_at,
            after_id=self._upload_cursor,
        )
        uploads, self._upload_cursor = await self._database_call(scan_uploads)
        released = await self._release_page(uploads, release_at)

        scan_sources = partial(
            list_due_bundled_source_release_candidates,
            corp_id=self._corp_id,
            limit=limit,
            now=release_at,
            after_id=self._source_cursor,
        )
        sources, self._source_cursor = await self._database_call(scan_sources)
        return released + await self._release_page(sources, release_at)

    async def _release_page(
        self,
        candidates: tuple[LinkedLocalReleaseCandidate | BundledSourceReleaseCandidate, ...],
        release_at: datetime,
    ) -> int:
        released = 0
        for candidate in candidates:
            finalize: Callable[[Session], int | None]
            if isinstance(candidate, LinkedLocalReleaseCandidate):
                key = candidate.local_storage_key
                message = "Linked reimbursement local file could not be released"
                identity = {"upload_id": candidate.upload_id}
                finalize = partial(
                    finalize_local_upload_release,
                    corp_id=candidate.corp_id,
                    user_id=candidate.user_id,
                    submission_id=candidate.submission_id,
                    upload_id=candidate.upload_id,
                    expected_status_version=candidate.upload_status_version,
                    now=release_at,
                )
            else:
                key = candidate.storage_key
                message = "Bundled reimbursement source could not be released"
                identity = {"draft_file_id": candidate.file_id}
                finalize = partial(
                    finalize_bundled_source_release, candidate=candidate, now=release_at
                )

            try:
                await asyncio.to_thread(
                    self._staging.delete,
                    key,
                    expected_size=candidate.size_bytes,
                    expected_sha256=candidate.sha256,
                    missing_ok=True,
                )
                await self._database_call(finalize)
                released += 1
            except ReimbursementSubmissionConflict:
                continue
            except Exception as exc:
                logger.error(
                    message,
                    extra={
                        "submission_id": candidate.submission_id,
                        **identity,
                        "exception_type": type(exc).__name__,
                    },
                )
        return released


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


def _no_pending_recovery() -> ColumnElement[bool]:
    recovery = aliased(ReimbursementDraft)
    return ~exists(
        select(recovery.id).where(
            recovery.recovery_source_draft_id == ReimbursementDraft.id,
            recovery.recovery_pending.is_(True),
        )
    )


def _locked_draft_expired(release_at: datetime) -> ColumnElement[bool]:
    return and_(
        ReimbursementDraft.status == ReimbursementDraftStatus.LOCKED.value,
        ReimbursementDraft.locked_at.is_not(None),
        ReimbursementDraft.expires_at <= release_at,
    )


def _blocked_source_ids(
    database: Session, query: Select, id_column: InstrumentedAttribute[str], failed_ids: set[str],
) -> set[str]:
    """Fence a recovery that started just before expiry but has not committed yet.

    Recovery takes this same writer lock before reading the clock. After this
    recheck, existing copies are visible and no new copy can start for an
    expired source. Never hold the lock over hashing or file deletion.
    """
    database.rollback()
    if not failed_ids:
        return set()
    eligible_ids = query.with_only_columns(id_column).where(id_column.in_(failed_ids))
    try:
        database.connection().exec_driver_sql("BEGIN IMMEDIATE")
        return failed_ids.difference(database.scalars(eligible_ids))
    finally:
        database.rollback()


def _local_upload_release_allowed(
    release_at: datetime, *, already_recorded: bool = False
) -> ColumnElement[bool]:
    """Use the same evidence for selection, finalization and duplicate acknowledgements."""
    # Only the uncommitted branch changes remote status when recording a local deletion.
    uncommitted = (
        ReimbursementUpload.upload_status == ReimbursementUploadStatus.DISCARDED.value
        if already_recorded
        else ReimbursementUpload.upload_status.in_(PRE_COMMIT_UPLOAD_STATUSES)
    )
    failed = ReimbursementSubmission.status == ReimbursementSubmissionStatus.FAILED_FINAL.value
    allowed = or_(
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
            failed,
            _locked_draft_expired(release_at),
            uncommitted,
            ReimbursementUpload.space_id.is_(None),
            ReimbursementUpload.file_id.is_(None),
            ReimbursementUpload.commit_started_at.is_(None),
        ),
    )
    # Legacy ORIGINAL uploads share the very bytes needed for recovery.
    return and_(
        allowed,
        or_(
            ReimbursementUpload.source_draft_file_id.is_(None),
            and_(
                _no_pending_recovery(),
                or_(
                    ReimbursementSubmission.status == ReimbursementSubmissionStatus.SUBMITTED.value,
                    and_(failed, _locked_draft_expired(release_at)),
                ),
            ),
        ),
    )


def _matches_shared_original(
    upload: ReimbursementUpload | type[ReimbursementUpload],
) -> ColumnElement[bool]:
    return and_(
        ReimbursementDraftFile.id == upload.source_draft_file_id,
        ReimbursementDraftFile.draft_id == upload.draft_id,
        ReimbursementDraftFile.storage_key == upload.local_storage_key,
        ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
        ReimbursementDraftFile.size_bytes == upload.size_bytes,
        ReimbursementDraftFile.sha256 == upload.sha256,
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

    Verified links and confirmed remote deletions allow immediate release.
    Uncommitted uploads from a failed submission must also wait for expiry.
    """

    require_positive_integer(limit, name="limit")
    if limit > 1000:
        raise ValueError("limit must not exceed 1000")
    release_at = naive_utc(now) if now is not None else utc_now()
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
            _local_upload_release_allowed(release_at),
            or_(
                ReimbursementUpload.source_draft_file_id.is_(None),
                exists(
                    select(ReimbursementDraftFile.id).where(
                        _matches_shared_original(ReimbursementUpload)
                    )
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
    failed_ids = {
        upload.id
        for upload, submission in rows
        if upload.source_draft_file_id is not None
        and submission.status == ReimbursementSubmissionStatus.FAILED_FINAL.value
    }
    blocked = _blocked_source_ids(database, query, ReimbursementUpload.id, failed_ids)
    return tuple(row for row in candidates if row.upload_id not in blocked), next_after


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

    require_positive_integer(expected_status_version, name="expected_status_version")
    deleted_at = naive_utc(now) if now is not None else utc_now()
    normalized_corp = required_text(corp_id, maximum=128)
    normalized_user = required_text(user_id, maximum=128)
    normalized_submission = required_text(submission_id, maximum=36)
    normalized_upload = required_text(upload_id, maximum=36)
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
            _local_upload_release_allowed(deleted_at),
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
                _local_upload_release_allowed(deleted_at, already_recorded=True),
            )
        )
        if completed is not None:
            return completed.status_version
        raise ReimbursementSubmissionConflict("local release candidate changed")
    try:
        if upload.source_draft_file_id is not None:
            source_result = database.execute(
                update(ReimbursementDraftFile)
                .where(_matches_shared_original(upload))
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
        if upload.upload_status in PRE_COMMIT_UPLOAD_STATUSES:
            upload_values["upload_status"] = ReimbursementUploadStatus.DISCARDED.value
        eligible = exists(
            select(ReimbursementSubmission.id)
            .join(ReimbursementDraft, ReimbursementDraft.id == ReimbursementSubmission.draft_id)
            .where(
                ReimbursementSubmission.id == upload.submission_id,
                ReimbursementSubmission.corp_id == normalized_corp,
                ReimbursementSubmission.originator_user_id == normalized_user,
                ReimbursementDraft.corp_id == normalized_corp,
                _local_upload_release_allowed(deleted_at),
            )
            .correlate(ReimbursementUpload)
        )
        result = database.execute(
            update(ReimbursementUpload)
            .where(
                ReimbursementUpload.id == upload.id,
                ReimbursementUpload.submission_id == upload.submission_id,
                ReimbursementUpload.status_version == expected_status_version,
                ReimbursementUpload.upload_status == upload.upload_status,
                ReimbursementUpload.local_status == ReimbursementUploadLocalStatus.READY.value,
                eligible,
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
    pre_commit = PRE_COMMIT_UPLOAD_STATUSES | {ReimbursementUploadStatus.DISCARDED.value}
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
        _locked_draft_expired(release_at),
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
            _no_pending_recovery(),
            # Shared legacy originals are accounted for by the upload branch.
            ~exists(
                select(ReimbursementUpload.id).where(
                    ReimbursementUpload.source_draft_file_id == ReimbursementDraftFile.id,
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


def _frozen_sources(submission: ReimbursementSubmission) -> dict[str, tuple[str, int, str]]:
    """Index the verified snapshot once per submission in this scan page."""
    digest = hashlib.sha256(submission.form_snapshot_json.encode("utf-8")).hexdigest()
    if digest != submission.snapshot_sha256:
        return {}
    try:
        snapshot = json.loads(submission.form_snapshot_json)
    except (ValueError, TypeError):
        return {}
    files = snapshot.get("originalFiles") if isinstance(snapshot, dict) else None
    if not isinstance(files, list):
        return {}
    index = {}
    for entry in files:
        if not isinstance(entry, dict):
            return {}
        file_id, key = entry.get("draftFileId"), entry.get("storageKey")
        size, digest = entry.get("sizeBytes"), entry.get("sha256")
        if (
            not isinstance(file_id, str) or file_id in index or not isinstance(key, str)
            or type(size) is not int or not isinstance(digest, str)
        ):
            return {}
        index[file_id] = (key, size, digest)
    return index


def list_due_bundled_source_release_candidates(
    database: Session, *, corp_id: str, limit: int = 100, now: datetime | None = None,
    after_id: str | None = None,
) -> tuple[tuple[BundledSourceReleaseCandidate, ...], str | None]:
    require_positive_integer(limit, name="limit")
    if limit > 1000:
        raise ValueError("limit must not exceed 1000")
    release_at = naive_utc(now) if now is not None else utc_now()
    query = _bundled_source_release_query(release_at).where(
        ReimbursementSubmission.corp_id == corp_id, ReimbursementDraft.corp_id == corp_id,
    )
    if after_id is not None:
        query = query.where(ReimbursementDraftFile.id > after_id)
    rows = database.execute(query.order_by(ReimbursementDraftFile.id).limit(limit)).all()
    next_after = rows[-1][0].id if len(rows) == limit else None
    candidates = []
    frozen_by_submission = {}
    for source, submission in rows:
        if submission.id not in frozen_by_submission:
            frozen_by_submission[submission.id] = _frozen_sources(submission)
        expected = frozen_by_submission[submission.id].get(source.id)
        if expected != (source.storage_key, source.size_bytes, source.sha256):
            continue
        candidates.append(
            BundledSourceReleaseCandidate(
                corp_id=corp_id,
                submission_id=submission.id,
                snapshot_sha256=submission.snapshot_sha256,
                file_id=source.id,
                storage_key=source.storage_key,
                size_bytes=int(source.size_bytes),
                sha256=str(source.sha256),
            )
        )
    failed_ids = {
        source.id
        for source, submission in rows
        if submission.status == ReimbursementSubmissionStatus.FAILED_FINAL.value
    }
    blocked = _blocked_source_ids(database, query, ReimbursementDraftFile.id, failed_ids)
    return tuple(row for row in candidates if row.file_id not in blocked), next_after


def finalize_bundled_source_release(
    database: Session, *, candidate: BundledSourceReleaseCandidate, now: datetime | None = None
) -> None:
    changed_at = naive_utc(now) if now is not None else utc_now()
    # Check the same eligibility and file identity in the write itself. A concurrent
    # recovery or a change to a failed draft's expiry must prevent quota release.
    eligible = (
        _bundled_source_release_query(changed_at)
        .with_only_columns(ReimbursementDraftFile.id)
        .where(
            ReimbursementSubmission.corp_id == candidate.corp_id,
            ReimbursementDraft.corp_id == candidate.corp_id,
            ReimbursementSubmission.id == candidate.submission_id,
            ReimbursementSubmission.snapshot_sha256 == candidate.snapshot_sha256,
            ReimbursementDraftFile.id == candidate.file_id,
            ReimbursementDraftFile.storage_key == candidate.storage_key,
            ReimbursementDraftFile.size_bytes == candidate.size_bytes,
            ReimbursementDraftFile.sha256 == candidate.sha256,
        )
    )
    result = database.execute(
        update(ReimbursementDraftFile)
        .where(ReimbursementDraftFile.id.in_(eligible))
        .values(
            file_status=ReimbursementDraftFileStatus.PURGED.value,
            part_storage_key=None,
            reservation_expires_at=None,
            purged_at=changed_at,
            updated_at=changed_at,
        )
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        database.rollback()
        raise ReimbursementSubmissionConflict("bundled source release candidate changed")
    database.commit()
    database.expire_all()
