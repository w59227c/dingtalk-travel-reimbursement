"""Resume work independently and copy only definitively uncreated OA submissions."""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Literal

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings
from app.core.errors import ApiError
from app.models.reimbursement import (
    RECOVERY_COPY_LEASE,
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementDraftRelatedApproval,
    ReimbursementSubmission,
    new_uuid,
    utc_now,
)
from app.schemas.reimbursements import ReimbursementDraftInput
from app.services.materials.reimbursement_evidence import (
    DraftOriginal,
    active_draft_originals,
    verify_draft_originals,
)
from app.services.materials.reimbursement_quota import ReimbursementQuotaCoordinator
from app.services.materials.reimbursement_staging import (
    ReimbursementStaging,
    StagingArea,
    StagingIntegrityError,
    StagingObjectExists,
    StagingObjectNotFound,
    StagingRecoveryBusy,
    StagingReservation,
)
from app.services.oa.oa_reimbursement_payload import (
    SnapshotOriginalFile,
    parse_locked_submission_snapshot,
)
from app.services.oa.oa_template_profiles import require_submission_ready_catalog
from app.services.reimbursement.general_reimbursement import get_general_catalog
from app.services.reimbursement.reimbursement_drafts import (
    DraftActor,
    _canonical_input_data,
    _draft_summary,
    _workspace_drafts,
    commit_draft_snapshot,
    draft_data,
    require_owned_draft,
    require_resolved_workspace,
    workspace_candidate_version,
)

_LEASE = RECOVERY_COPY_LEASE


@dataclass(frozen=True, slots=True)
class _RecoveryCopy:
    file_id: str
    destination: StagingReservation
    original: SnapshotOriginalFile


def _unavailable_recovery_copy() -> ApiError:
    return ApiError(
        "REIMBURSEMENT_RECOVERY_FILES_UNAVAILABLE",
        "恢复的材料不完整，请联系管理员恢复副本后重试，或新开报销并补传材料",
        409,
    )


def _can_copy_failed_submission(
    source: ReimbursementDraft, task: ReimbursementSubmission | None,
) -> bool:
    return (
        source.status == "LOCKED"
        and task is not None
        and task.status == "FAILED_FINAL"
        and task.process_instance_id is None
        and (
            task.oa_create_started_at is None
            or bool(task.orphan_confirmed_at and task.orphan_confirmation_code)
        )
    )


def _recovery_target(database: Session, source_id: str) -> ReimbursementDraft | None:
    return database.scalar(select(ReimbursementDraft).where(
        ReimbursementDraft.recovery_source_draft_id == source_id,
    ))


def _recovery_materials_expired(
    source: ReimbursementDraft, target: ReimbursementDraft | None, now: datetime,
) -> bool:
    if target is None:
        return source.expires_at <= now
    return target.status != "LOCKED" and target.expires_at <= now


def failed_recovery_availability(
    database: Session, task: ReimbursementSubmission,
) -> Literal["available", "expired", "unavailable"]:
    source = database.get(ReimbursementDraft, task.draft_id)
    owner = (task.corp_id, task.originator_user_id, task.operator_user_id)
    if (
        source is None
        or (source.corp_id, source.owner_user_id, source.operator_user_id) != owner
        or not _can_copy_failed_submission(source, task)
    ):
        return "unavailable"
    target = _recovery_target(database, source.id)
    if target is None and source.workspace_retired:
        return "unavailable"
    if target is not None and (
        target.workspace_retired
        or (target.corp_id, target.owner_user_id, target.operator_user_id) != owner
    ):
        return "unavailable"
    return "expired" if _recovery_materials_expired(source, target, utc_now()) else "available"


def _require_current_recovery(
    database: Session, target_id: str, actor: DraftActor, generation: int
) -> ReimbursementDraft:
    target = require_owned_draft(database, draft_id=target_id, actor=actor)
    if target.expires_at <= utc_now():
        raise ApiError("REIMBURSEMENT_DRAFT_EXPIRED", "保留的材料已过期，请新开报销", 409)
    if target.revision != generation or not target.recovery_pending or target.workspace_retired:
        raise ApiError("REIMBURSEMENT_RECOVERY_BUSY", "恢复状态已更新，请刷新后继续", 409)
    return target


def _require_copy_file(database: Session, copy: _RecoveryCopy) -> ReimbursementDraftFile:
    file = database.get(ReimbursementDraftFile, copy.file_id)
    if (
        file is None
        or file.file_status not in {"RESERVED", "WRITING"}
        or file.storage_key != copy.destination.storage_key
        or file.part_storage_key != copy.destination.part_storage_key
    ):
        raise ApiError("REIMBURSEMENT_RECOVERY_BUSY", "材料恢复状态已更新，请刷新后继续", 409)
    return file


def _copied_ocr_result(ocr_result_json: str | None, file_id: str) -> str | None:
    if ocr_result_json is None:
        return None
    try:
        result = json.loads(ocr_result_json)
    except (TypeError, ValueError):
        return ocr_result_json
    # Classification-only metadata has no OCR identity to rebind.
    if not isinstance(result, dict) or "fileId" not in result:
        return ocr_result_json
    result["fileId"] = file_id
    return json.dumps(result, ensure_ascii=False, separators=(",", ":"))


def workspace_reimbursements(
    database: Session,
    *,
    actor: DraftActor,
    kind: str = "travel",
) -> dict[str, object]:
    """Return the one current reimbursement, independently of task progress."""
    actor.require_current_access(database)
    workspace = _workspace_drafts(actor, kind=kind)
    drafts = database.scalars(
        workspace.order_by(
            ReimbursementDraft.created_at.desc(), ReimbursementDraft.id.desc()
        )
    ).all()
    file_counts = (
        dict(
            database.execute(
                select(ReimbursementDraftFile.draft_id, func.count())
                .where(
                    ReimbursementDraftFile.draft_id.in_(
                        workspace.with_only_columns(ReimbursementDraft.id)
                    )
                )
                .group_by(ReimbursementDraftFile.draft_id)
            ).all()
        )
        if len(drafts) > 1
        else {}
    )
    summaries = []
    for draft in drafts:
        summary = _draft_summary(draft, now=utc_now())
        if len(drafts) > 1:
            items = json.loads(draft.input_json).get("items", [])
            summary.update(
                itemCount=len(items),
                fileCount=file_counts.get(draft.id, 0),
                itemDescriptions=[item.get("description", "") for item in items[:3]],
            )
        summaries.append(summary)
    return {
        "items": summaries,
        "total": len(drafts),
        **(
            {"workspaceVersion": workspace_candidate_version({d.id: d.revision for d in drafts})}
            if len(drafts) > 1 else {}
        ),
    }


def recover_failed_reimbursement(
    *,
    actor: DraftActor,
    source_id: str,
    expected_revision: int,
    settings: Settings,
    session_factory: sessionmaker[Session],
    staging: ReimbursementStaging,
    quota: ReimbursementQuotaCoordinator,
) -> dict[str, object]:
    """Persist reservations first; resume the same copy after retries or lost responses."""
    with session_factory() as database:
        database.connection().exec_driver_sql("BEGIN IMMEDIATE")
        # A cleanup scan may have crossed the source TTL while we waited to write.
        now = utc_now()
        source = require_owned_draft(database, draft_id=source_id, actor=actor)
        if source.revision != expected_revision:
            raise ApiError(
                "REIMBURSEMENT_DRAFT_REVISION_CONFLICT", "报销状态已更新，请刷新后重试", 409
            )
        task = database.scalar(
            select(ReimbursementSubmission).where(
                ReimbursementSubmission.draft_id == source.id,
                ReimbursementSubmission.operator_user_id == actor.operator_user_id,
            )
        )
        if task is None or not _can_copy_failed_submission(source, task):
            raise ApiError(
                "REIMBURSEMENT_RECOVERY_NOT_ALLOWED", "审批结果尚未确认未创建，不能重新处理", 409
            )
        require_resolved_workspace(database, actor, kind=source.kind)
        snapshot = parse_locked_submission_snapshot(source, task)
        target = _recovery_target(database, source.id)
        if target is not None:
            if target.workspace_retired:
                raise ApiError(
                    "REIMBURSEMENT_DRAFT_REPLACED", "已放弃这笔报销，请返回当前报销", 409
                )
            require_owned_draft(database, draft_id=target.id, actor=actor)
            if _recovery_materials_expired(source, target, now):
                raise ApiError("REIMBURSEMENT_DRAFT_EXPIRED", "保留的材料已过期，请新开报销", 409)
            if not target.recovery_pending or target.updated_at > now - _LEASE:
                return draft_data(database, target, read_for_correction=True)
            target.revision += 1
            target.updated_at = now
        else:
            if _recovery_materials_expired(source, target, now):
                raise ApiError(
                    "REIMBURSEMENT_DRAFT_EXPIRED",
                    "保留的材料已过期，请新开报销并重新上传材料",
                    409,
                )
            current_id = database.scalar(
                _workspace_drafts(actor, kind=source.kind)
                .where(
                    ReimbursementDraft.workspace_retired.is_(False),
                )
                .order_by(ReimbursementDraft.created_at.desc(), ReimbursementDraft.id.desc())
                .limit(1)
            )
            if source.workspace_retired or (current_id and current_id.id != source.id):
                raise ApiError(
                    "REIMBURSEMENT_DRAFT_REPLACED", "已放弃这笔报销，请返回当前报销", 409
                )
            catalog = (
                get_general_catalog
                if source.kind == "general"
                else require_submission_ready_catalog
            )(database)
            files = {
                file.id: file
                for file in database.scalars(
                    select(ReimbursementDraftFile).where(
                        ReimbursementDraftFile.draft_id == source.id,
                    )
                ).all()
            }
            if len(snapshot.original_files) > settings.session_max_files:
                raise ApiError("REIMBURSEMENT_FILE_LIMIT", "原材料数量超过当前部署限制", 413)
            total_size = sum(file.size_bytes for file in snapshot.original_files)
            if total_size > settings.session_max_bytes:
                raise ApiError(
                    "REIMBURSEMENT_DRAFT_STORAGE_LIMIT", "原材料总量超过当前部署限制", 413
                )
            quota.admit_recovery_copy(database, total_size)
            target = ReimbursementDraft(
                kind=source.kind,
                corp_id=actor.corp_id,
                owner_user_id=actor.user_id,
                operator_user_id=actor.operator_user_id,
                department_id=source.department_id,
                department_name=source.department_name,
                template_process_code=catalog.reimbursement.process_code,
                template_config_version=catalog.config_version,
                schema_fingerprint=catalog.reimbursement.schema.fingerprint,
                recovery_source_draft_id=source.id,
                recovery_pending=True,
                expires_at=now + timedelta(days=settings.reimbursement_draft_ttl_days),
                created_at=now,
                updated_at=now,
            )
            database.execute(
                update(ReimbursementDraft)
                .where(
                    ReimbursementDraft.corp_id == actor.corp_id,
                    ReimbursementDraft.owner_user_id == actor.user_id,
                    ReimbursementDraft.operator_user_id == actor.operator_user_id,
                    ReimbursementDraft.kind == source.kind,
                )
                .values(workspace_retired=True, updated_at=ReimbursementDraft.updated_at)
            )
            database.add(target)
            database.flush()
            mapping = {}
            for original in snapshot.original_files:
                old = files.get(original.draft_file_id)
                reservation = staging.new_reservation(
                    StagingArea.DRAFTS,
                    target.id,
                    original.file_type,
                    reserved_bytes=original.size_bytes,
                )
                new_id = new_uuid()
                mapping[original.draft_file_id] = new_id
                database.add(
                    ReimbursementDraftFile(
                        id=new_id,
                        draft_id=target.id,
                        sort_order=original.sort_order,
                        processing_role=original.processing_role,
                        attachment_kind=original.attachment_kind,
                        storage_key=reservation.storage_key,
                        part_storage_key=reservation.part_storage_key,
                        reserved_bytes=reservation.reserved_bytes,
                        reservation_expires_at=now + timedelta(minutes=15),
                        original_name=original.file_name,
                        extension=original.file_type,
                        media_type=original.media_type,
                        file_status="RESERVED",
                        ocr_status=old.ocr_status if old else original.ocr_status,
                        ocr_result_json=_copied_ocr_result(old.ocr_result_json, new_id)
                        if old
                        else None,
                    )
                )
            value = json.loads(source.input_json)
            value["accountingSourceVerified"] = False
            for item in value["items"]:
                if item.get("sourceFileId"):
                    item["sourceFileId"] = mapping[item["sourceFileId"]]
                for key in (
                    "itineraryFileIds",
                    "paymentProofFileIds",
                    "hotelBillFileIds",
                    "receiptAttachmentFileIds",
                    "waybillFileIds",
                ):
                    if key in item:
                        item[key] = [mapping[file_id] for file_id in item[key]]
            value["dismissedOcrFileIds"] = [
                mapping[file_id] for file_id in value["dismissedOcrFileIds"]
            ]
            target.input_json = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
            target.related_instance_ids_json = source.related_instance_ids_json
            for related in database.scalars(
                select(ReimbursementDraftRelatedApproval).where(
                    ReimbursementDraftRelatedApproval.draft_id == source.id,
                )
            ).all():
                copied = {
                    column.name: getattr(related, column.name)
                    for column in related.__table__.columns
                    if column.name not in {"id", "draft_id"}
                }
                database.add(ReimbursementDraftRelatedApproval(draft_id=target.id, **copied))
        database.flush()
        originals = {file.sort_order: file for file in snapshot.original_files}
        destinations = []
        copies = []
        target_files = database.scalars(
            select(ReimbursementDraftFile)
            .where(ReimbursementDraftFile.draft_id == target.id)
            .order_by(ReimbursementDraftFile.sort_order)
        ).all()
        if len(target_files) != len(originals):
            raise _unavailable_recovery_copy()
        for file in target_files:
            original = originals.get(file.sort_order)
            if original is None or not file.storage_key.startswith(f"drafts/{target.id}/"):
                raise _unavailable_recovery_copy()
            destinations.append(DraftOriginal(
                file.id, file.storage_key, original.size_bytes, original.sha256,
            ))
            if file.file_status == "ACTIVE":
                continue
            # Each lease owns a distinct partial name. Unlinking the previous
            # name can interrupt its writer, but can never publish our new part.
            if file.part_storage_key:
                staging.delete_reserved_part(
                    StagingReservation(
                        file.storage_key, file.part_storage_key, file.reserved_bytes
                    ),
                    missing_ok=True,
                )
            reservation = staging.reserve_existing_key(
                file.storage_key, reserved_bytes=file.reserved_bytes
            )
            file.part_storage_key = reservation.part_storage_key
            copies.append(_RecoveryCopy(file.id, reservation, original))
        expected_originals = tuple(destinations)
        target_id, generation = target.id, target.revision
        database.commit()

    # Bytes are verified/copied outside the SQLite writer lock. Every destination
    # and reservation is durable, so process failure leaves an explicit resumable task.
    try:
        with staging.recovery_guard(target_id), session_factory() as database:
            for copy in copies:
                _require_current_recovery(database, target_id, actor, generation)
                original, reservation = copy.original, copy.destination
                needs_copy = False
                try:
                    # An interrupted copy can already have published its complete final object.
                    with staging.open_verified(
                        reservation.storage_key,
                        expected_size=original.size_bytes,
                        expected_sha256=original.sha256,
                    ):
                        pass
                except StagingObjectNotFound:
                    needs_copy = True
                except StagingIntegrityError:
                    # Only an unfinalized, still-owned destination may be
                    # discarded. Never remove an ACTIVE file or a newer lease.
                    database.rollback()
                    database.connection().exec_driver_sql("BEGIN IMMEDIATE")
                    _require_current_recovery(database, target_id, actor, generation)
                    _require_copy_file(database, copy)
                    staging.discard_reservation(reservation)
                    database.commit()
                    needs_copy = True
                if needs_copy:
                    try:
                        with staging.open_verified(
                            original.storage_key,
                            expected_size=original.size_bytes,
                            expected_sha256=original.sha256,
                        ):
                            pass
                    except (StagingObjectNotFound, StagingIntegrityError):
                        raise ApiError(
                            "REIMBURSEMENT_RECOVERY_FILES_UNAVAILABLE",
                            "原材料已不可用，无法完整恢复。原报销内容仍可查看，请新开后补传材料",
                            409,
                        ) from None
                    try:
                        staging.copy(
                            original.storage_key,
                            reservation,
                            expected_size=original.size_bytes,
                            expected_sha256=original.sha256,
                        )
                    except StagingObjectExists:
                        # Another generation can have published the same source.
                        # Accept it only after verifying the actual final bytes.
                        pass
                    with staging.open_verified(
                        reservation.storage_key,
                        expected_size=original.size_bytes,
                        expected_sha256=original.sha256,
                    ):
                        pass
                database.rollback()
                database.connection().exec_driver_sql("BEGIN IMMEDIATE")
                target = _require_current_recovery(database, target_id, actor, generation)
                file = _require_copy_file(database, copy)
                file.file_status = "ACTIVE"
                file.part_storage_key = None
                file.reservation_expires_at = None
                file.size_bytes, file.sha256 = original.size_bytes, original.sha256
                file.purged_at = None
                target.updated_at = utc_now()
                database.commit()
        # No writer may remain when editing (and file deletion) is enabled.
        # Release our shared guard first, then fence every older writer through
        # the database commit that publishes recovery completion.
        try:
            with staging.recovery_guard(target_id, exclusive=True), session_factory() as database:
                _require_current_recovery(database, target_id, actor, generation)
                database.rollback()
                # An ACTIVE destination from a prior attempt may have changed while
                # recovery was interrupted. Verify all bytes before taking the write lock.
                try:
                    verify_draft_originals(staging, expected_originals)
                except ApiError as error:
                    if error.code == "REIMBURSEMENT_DRAFT_FILE_CHANGED":
                        raise _unavailable_recovery_copy() from None
                    raise
                database.connection().exec_driver_sql("BEGIN IMMEDIATE")
                target = _require_current_recovery(database, target_id, actor, generation)
                if active_draft_originals(database, target_id) != expected_originals:
                    raise _unavailable_recovery_copy()
                value = json.loads(target.input_json)
                value = ReimbursementDraftInput.model_validate(value)
                target.input_json = json.dumps(
                    _canonical_input_data(value),
                    ensure_ascii=False,
                    separators=(",", ":"),
                    sort_keys=True,
                )
                target.recovery_pending = False
                target.revision += 1
                target.updated_at = utc_now()
                return commit_draft_snapshot(database, target, read_for_correction=True)
        except StagingRecoveryBusy:
            with session_factory() as database:
                database.connection().exec_driver_sql("BEGIN IMMEDIATE")
                target = _require_current_recovery(database, target_id, actor, generation)
                target.updated_at = utc_now() - _LEASE - timedelta(seconds=1)
                return commit_draft_snapshot(database, target, read_for_correction=True)
    except BaseException as error:
        with session_factory() as database:
            database.execute(
                update(ReimbursementDraft)
                .where(
                    ReimbursementDraft.id == target_id,
                    ReimbursementDraft.revision == generation,
                    ReimbursementDraft.recovery_pending.is_(True),
                )
                .values(updated_at=utc_now() - _LEASE - timedelta(seconds=1))
            )
            database.commit()
        if isinstance(error, StagingRecoveryBusy):
            raise ApiError("REIMBURSEMENT_RECOVERY_BUSY", "材料正在清理，请稍后刷新", 409) from None
        raise
