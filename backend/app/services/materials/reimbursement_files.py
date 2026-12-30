from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import tempfile
from contextvars import copy_context
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from functools import partial
from hashlib import sha256
from pathlib import Path
from threading import Event
from uuid import uuid4

import anyio
from sqlalchemy import func, or_, select, update
from sqlalchemy.orm import Session, sessionmaker
from starlette.datastructures import UploadFile

from app.core.config import Settings
from app.core.errors import ApiError
from app.core.ocr_stages import measure_ocr_stage
from app.domain.material_classification import (
    HOTEL_DATE_FIELDS,
    ITINERARY_DATE_FIELDS,
    MATERIAL_CLASSIFICATION_KEY,
    MATERIAL_EDITS_KEY,
    PENDING_CLASSIFICATION_STATUSES,
    failed_material_classification,
    material_classification,
    material_dates_reversed,
    material_edits,
    omit_conflicting_ocr_dates,
)
from app.models.reimbursement import (
    ReimbursementAttachmentKind,
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementDraftFileRole,
    ReimbursementDraftFileStatus,
    ReimbursementDraftStatus,
    ReimbursementOcrStatus,
    ReimbursementSubmission,
    ReimbursementUpload,
    utc_now,
)
from app.ocr.types import ReceiptKeywordRule
from app.schemas.material_details import MaterialEdits
from app.schemas.reimbursements import ReimbursementDraftInput
from app.services.materials.material_deadline import material_deadline
from app.services.materials.multipart_uploads import prepare_spool_directory
from app.services.materials.ocr_service import (
    ITINERARY_OCR_VERSION,
    OcrService,
    parsed_expense_payload,
)
from app.services.materials.receipt_keywords import load_receipt_keyword_rules
from app.services.materials.reimbursement_file_errors import (
    attachment_read_error,
    file_revision_conflict_error,
)
from app.services.materials.reimbursement_ocr_state import (
    OCR_RUNNING_REQUEST_ID_KEY,
    RETAINED_RECEIPT_KEY,
    failed_ocr_result,
    interrupted_ocr_payload,
    ocr_is_actively_running,
    recover_stale_running_ocr,
    retained_receipt_category,
    running_ocr_request_id,
)
from app.services.materials.reimbursement_quota import (
    DraftFileOwner,
    QuotaReservation,
    ReimbursementQuotaCoordinator,
    ReimbursementQuotaExceeded,
    ReimbursementReservationConflict,
)
from app.services.materials.reimbursement_staging import (
    ReimbursementStaging,
    ReimbursementStagingError,
    StagingIntegrityError,
    StagingLayoutError,
    StagingLimitExceeded,
    StagingObjectExists,
    StagingObjectNotFound,
    StagingRecoveryBusy,
)
from app.services.materials.temp_files import (
    StoredFile,
    validate_new_file,
    validate_upload_name,
    validate_upload_type,
)
from app.services.oa.oa_reimbursement_payload import (
    expense_attachment_ids,
    parse_locked_submission_snapshot,
)
from app.services.process_jobs import (
    KillableProcessRunner,
)
from app.services.reimbursement.reimbursement_drafts import (
    DraftActor,
    bump_owned_draft_revision,
    detach_draft_file_from_input,
    detach_draft_files_from_input,
    require_owned_draft,
)

logger = logging.getLogger(__name__)

_OCR_RUNNING_MARKER_KEY = "operationId"
_PIPELINE_INPUT_HASH_KEY = "_pipelineInputSha256"


@dataclass(frozen=True, slots=True)
class DraftFileSnapshot:
    id: str
    draft_id: str
    original_name: str
    extension: str
    media_type: str
    processing_role: str
    sort_order: int
    file_status: str
    storage_key: str
    size_bytes: int
    sha256: str
    ocr_status: str
    ocr_result_json: str | None
    updated_at: datetime
    attachment_kind: str = "other"
    upload_operation_id: str | None = None


@dataclass(frozen=True, slots=True)
class DraftFileMutationResult:
    revision: int
    file: DraftFileSnapshot


@dataclass(frozen=True, slots=True)
class DraftFileDeletion:
    file_id: str
    draft_id: str
    storage_key: str
    size_bytes: int
    sha256: str
    revision: int
    completed: bool = False


def _normalize_legacy_itinerary_amount(payload: dict[str, object]) -> None:
    summary, warnings = payload.get("summary"), payload.get("warnings")
    if payload.get("kind") != "itinerary" or not isinstance(summary, dict):
        return
    summary["currency"] = "CNY"
    older_recognition = (
        payload.get("status") == "recognized" and payload.get("version") != ITINERARY_OCR_VERSION
    )
    if not isinstance(warnings, list):
        if not older_recognition:
            return
        warnings = []
    amount_warnings = {
        "ITINERARY_CURRENCY_UNKNOWN",
        "ITINERARY_CURRENCY_CONFLICT",
        "ITINERARY_AMOUNT_NEEDS_REVIEW",
    }
    remaining = [
        warning for warning in warnings
        if not isinstance(warning, str) or warning not in amount_warnings
    ]
    if not older_recognition and len(remaining) == len(warnings):
        return
    # A legacy candidate may have come from a partial parse of several values.
    # Retain it for manual review, and require a new recognition to match it.
    payload["warnings"] = [*remaining, "ITINERARY_AMOUNT_NEEDS_REVIEW"]
    payload["complete"] = False


def _recognized_itinerary_summary(
    payload: dict[str, object], file_id: str,
) -> dict[str, object] | None:
    summary = payload.get("summary")
    if (
        payload.get("kind") == "itinerary"
        and payload.get("status") == "recognized"
        and payload.get("fileId") == file_id
        and isinstance(summary, dict)
    ):
        return summary
    return None


def serialize_draft_file(
    file: DraftFileSnapshot,
    *,
    ocr_timeout_seconds: int | None = None,
) -> dict[str, object]:
    edits = material_edits(file.ocr_result_json)
    ocr_result: object | None = None
    payment_details: object | None = None
    hotel_bill_details: object | None = None
    waybill_details: object | None = None
    if (
        file.ocr_status
        in {
            ReimbursementOcrStatus.COMPLETE.value,
            ReimbursementOcrStatus.FAILED.value,
        }
        and file.ocr_result_json is not None
    ):
        try:
            ocr_result = json.loads(file.ocr_result_json)
            if isinstance(ocr_result, dict):
                ocr_result.pop(MATERIAL_CLASSIFICATION_KEY, None)
                ocr_result.pop(MATERIAL_EDITS_KEY, None)
                ocr_result.pop(RETAINED_RECEIPT_KEY, None)
                ocr_result.pop(_PIPELINE_INPUT_HASH_KEY, None)
                _normalize_legacy_itinerary_amount(ocr_result)
                if file.attachment_kind == ReimbursementAttachmentKind.ITINERARY.value:
                    summary = _recognized_itinerary_summary(ocr_result, file.id)
                    if summary is not None:
                        ocr_result["summary"] = omit_conflicting_ocr_dates(
                            summary, edits or {}, ITINERARY_DATE_FIELDS,
                        )
                details = ocr_result.pop("paymentDetails", None)
                hotel_details = ocr_result.pop("hotelBillDetails", None)
                shipment_details = ocr_result.pop("waybillDetails", None)
                if (
                    file.processing_role == ReimbursementDraftFileRole.ATTACHMENT_ONLY.value
                    and file.attachment_kind == ReimbursementAttachmentKind.WAYBILL.value
                    and isinstance(shipment_details, dict)
                ):
                    waybill_details = shipment_details
                if (
                    file.processing_role == ReimbursementDraftFileRole.ATTACHMENT_ONLY.value
                    and file.attachment_kind == ReimbursementAttachmentKind.HOTEL_BILL.value
                    and isinstance(hotel_details, dict)
                ):
                    hotel_bill_details = omit_conflicting_ocr_dates(
                        hotel_details, edits or {}, HOTEL_DATE_FIELDS,
                    )
                if (
                    file.processing_role == ReimbursementDraftFileRole.ATTACHMENT_ONLY.value
                    and file.attachment_kind == ReimbursementAttachmentKind.PAYMENT_PROOF.value
                    and isinstance(details, dict)
                ):
                    payment_details = details
                if not ocr_result:
                    ocr_result = None
        except (TypeError, ValueError):
            logger.error(
                "Stored reimbursement OCR result is invalid",
                extra={"draft_file_id": file.id},
            )
    ocr_stale = bool(
        ocr_timeout_seconds is not None
        and file.ocr_status == ReimbursementOcrStatus.RUNNING.value
        and not ocr_is_actively_running(file, ocr_timeout_seconds=ocr_timeout_seconds)
    )
    interrupted_request = running_ocr_request_id(file.ocr_result_json) if ocr_stale else None
    return {
        "id": file.id,
        **({"uploadOperationId": file.upload_operation_id} if file.upload_operation_id else {}),
        "name": file.original_name,
        "role": file.processing_role,
        "attachmentKind": file.attachment_kind,
        "hotelBillDetails": hotel_bill_details,
        "sortOrder": file.sort_order,
        "status": file.file_status,
        "mediaType": file.media_type,
        "sizeBytes": file.size_bytes,
        "ocrStatus": file.ocr_status,
        "ocrStale": ocr_stale,
        **({"ocrInterruptedRequestId": interrupted_request} if interrupted_request else {}),
        "ocrResult": ocr_result,
        "paymentDetails": payment_details,
        "waybillDetails": waybill_details,
        "materialEdits": edits,
        "materialClassification": material_classification(file.ocr_result_json),
    }


def list_draft_files(
    database: Session,
    *,
    draft_id: str,
    actor: DraftActor,
    history: bool = False,
) -> tuple[int, list[DraftFileSnapshot], list[dict[str, str]]]:
    draft = require_owned_draft(
        database,
        draft_id=draft_id,
        actor=actor,
        allow_submitted_beneficiary=True,
    )
    metadata_only = history or (
        actor.operator_user_id is None and draft.operator_user_id is not None
    )
    pending_statuses = {
        ReimbursementDraftFileStatus.RESERVED.value,
        ReimbursementDraftFileStatus.WRITING.value,
    }
    visible_file_status = ReimbursementDraftFile.file_status.in_(
        {
            ReimbursementDraftFileStatus.ACTIVE.value,
            ReimbursementDraftFileStatus.DELETING.value,
        }
        | pending_statuses
    )
    if draft.status == ReimbursementDraftStatus.LOCKED.value:
        submission = database.scalar(
            select(ReimbursementSubmission).where(ReimbursementSubmission.draft_id == draft.id)
        )
        if submission is not None:
            snapshot = parse_locked_submission_snapshot(draft, submission)
            referenced_file_ids = {item.draft_file_id for item in snapshot.original_files}
        else:
            # A legacy lock without a snapshot can only identify files linked to its input.
            locked_input = ReimbursementDraftInput.model_validate_json(draft.input_json)
            referenced_file_ids = set(expense_attachment_ids(locked_input.items))
        if metadata_only:
            visible_file_status = ReimbursementDraftFile.id.in_(referenced_file_ids)
        elif referenced_file_ids:
            visible_file_status = or_(
                visible_file_status,
                (ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.PURGED.value)
                & ReimbursementDraftFile.id.in_(referenced_file_ids),
            )
    files = database.scalars(
        select(ReimbursementDraftFile)
        .where(
            ReimbursementDraftFile.draft_id == draft.id,
            visible_file_status,
        )
        .order_by(ReimbursementDraftFile.sort_order, ReimbursementDraftFile.id)
    ).all()
    complete = []
    pending = []
    for file in files:
        if file.file_status in pending_statuses:
            pending.append({"id": file.id, "name": file.original_name, "status": file.file_status})
        else:
            snapshot = _snapshot(file)
            if metadata_only:
                snapshot = replace(snapshot, ocr_result_json=None, upload_operation_id=None)
            complete.append(snapshot)
    return draft.revision, complete, pending


def read_draft_file_content(
    database: Session,
    *,
    actor: DraftActor,
    draft_id: str,
    file_id: str,
    staging: ReimbursementStaging,
) -> tuple[DraftFileSnapshot, bytes]:
    file = require_previewable_draft_file(
        database,
        actor=actor,
        draft_id=draft_id,
        file_id=file_id,
    )
    try:
        content = staging.read_bytes(
            file.storage_key, expected_size=file.size_bytes, expected_sha256=file.sha256
        )
    except (ReimbursementStagingError, OSError) as exc:
        draft = require_owned_draft(database, draft_id=draft_id, actor=actor)
        raise attachment_read_error(
            exc, context="locked" if draft.status == ReimbursementDraftStatus.LOCKED else "draft",
        ) from None
    return file, content


def require_previewable_draft_file(
    database: Session,
    *,
    actor: DraftActor,
    draft_id: str,
    file_id: str,
) -> DraftFileSnapshot:
    draft = require_owned_draft(database, draft_id=draft_id, actor=actor)
    if draft.expires_at <= utc_now() or draft.status == "EXPIRED":
        raise ApiError("REIMBURSEMENT_DRAFT_EXPIRED", "报销资料已过期，请重新上传", 409)
    file = _snapshot(_require_active_file(database, draft_id=draft.id, file_id=file_id))
    if file.media_type not in {"application/pdf", "image/png", "image/jpeg"}:
        raise ApiError("UNSUPPORTED_FILE_TYPE", "此文件类型不能预览", 415)
    return file


async def persist_draft_upload(
    *,
    upload: UploadFile,
    actor: DraftActor,
    draft_id: str,
    expected_revision: int,
    processing_role: ReimbursementDraftFileRole,
    settings: Settings,
    session_factory: sessionmaker[Session],
    quota: ReimbursementQuotaCoordinator,
    staging: ReimbursementStaging,
    process_runner: KillableProcessRunner,
    attachment_kind: ReimbursementAttachmentKind = ReimbursementAttachmentKind.OTHER,
    auto_classify: bool = False,
    manual_itinerary_association: bool = False,
    upload_operation_id: str | None = None,
) -> DraftFileMutationResult:
    if auto_classify and (
        processing_role is not ReimbursementDraftFileRole.ATTACHMENT_ONLY
        or attachment_kind != ReimbursementAttachmentKind.OTHER
    ):
        raise ApiError("VALIDATION_ERROR", "自动分类材料请使用未指定用途的附件上传", 422)
    if processing_role is ReimbursementDraftFileRole.EXPENSE_SOURCE and attachment_kind != "other":
        raise ApiError("VALIDATION_ERROR", "费用来源文件不能指定证明材料用途", 422)
    if manual_itinerary_association and (
        processing_role is not ReimbursementDraftFileRole.ATTACHMENT_ONLY
        or attachment_kind != ReimbursementAttachmentKind.ITINERARY
    ):
        raise ApiError("VALIDATION_ERROR", "仅行程单可要求手动关联", 422)
    if upload_operation_id and (
        auto_classify
        or processing_role is not ReimbursementDraftFileRole.ATTACHMENT_ONLY
    ):
        raise ApiError("VALIDATION_ERROR", "此材料用途不支持指定上传编号", 422)
    size_bytes, first_bytes, worker_path = _inspect_upload_spool(upload, settings=settings)
    upload_type = validate_upload_type(upload.filename, first_bytes)
    page_count = await validate_new_file(
        worker_path,
        upload_type.extension,
        settings,
        process_runner,
        supporting_pdf=processing_role is ReimbursementDraftFileRole.ATTACHMENT_ONLY,
    )
    content_sha256 = await asyncio.to_thread(_sha256_file, worker_path)

    with session_factory() as database:
        if upload_operation_id:
            # A replay returns an existing file and its draft revision together.
            database.connection().exec_driver_sql("BEGIN")
        draft = require_owned_draft(
            database,
            draft_id=draft_id,
            actor=actor,
            mutable=True,
        )
        _require_revision(draft, expected_revision)
        if upload_operation_id:
            purged = ReimbursementDraftFileStatus.PURGED.value
            previous = database.scalar(
                select(ReimbursementDraftFile).where(
                    ReimbursementDraftFile.draft_id == draft.id,
                    ReimbursementDraftFile.upload_operation_id == upload_operation_id,
                    or_(
                        ReimbursementDraftFile.file_status != purged,
                        ReimbursementDraftFile.sha256.is_not(None),
                    ),
                )
            )
            if previous is not None:
                if previous.file_status in {"RESERVED", "WRITING"}:
                    raise ApiError("UPLOAD_BUSY", "同一份材料仍在上传，请稍后重试", 429)
                if (
                    previous.file_status == ReimbursementDraftFileStatus.ACTIVE.value
                    and previous.sha256 == content_sha256 and previous.size_bytes == size_bytes
                    and previous.original_name == upload_type.original_name
                    and previous.processing_role == processing_role.value
                    and previous.attachment_kind == attachment_kind.value
                    and bool((material_classification(previous.ocr_result_json) or {}).get(
                        "manualAssociation"
                    )) == manual_itinerary_association
                ):
                    return DraftFileMutationResult(draft.revision, _snapshot(previous))
                raise ApiError("UPLOAD_OPERATION_CONFLICT", "原上传任务已变化，请重新选择文件", 409)
        duplicate_name = database.scalar(
            select(ReimbursementDraftFile.original_name).where(
                ReimbursementDraftFile.draft_id == draft.id,
                ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
                ReimbursementDraftFile.size_bytes == size_bytes,
                ReimbursementDraftFile.sha256 == content_sha256,
            )
        )
        if duplicate_name is not None:
            raise ApiError(
                "REIMBURSEMENT_FILE_DUPLICATE",
                f"该文件已在本次报销中上传，已跳过：{duplicate_name}",
                409,
            )
        retained_file_count = database.scalar(
            select(func.count())
            .select_from(ReimbursementDraftFile)
            .where(
                ReimbursementDraftFile.draft_id == draft.id,
                ReimbursementDraftFile.file_status != ReimbursementDraftFileStatus.PURGED.value,
            )
        )
        if int(retained_file_count or 0) >= settings.session_max_files:
            raise ApiError(
                "REIMBURSEMENT_FILE_LIMIT",
                f"每次报销最多保留 {settings.session_max_files} 个文件",
                413,
            )
        retained_bytes = database.scalar(
            select(func.coalesce(func.sum(ReimbursementDraftFile.reserved_bytes), 0)).where(
                ReimbursementDraftFile.draft_id == draft.id,
                ReimbursementDraftFile.file_status != ReimbursementDraftFileStatus.PURGED.value,
            )
        )
        if int(retained_bytes or 0) + size_bytes > settings.session_max_bytes:
            raise ApiError(
                "REIMBURSEMENT_DRAFT_STORAGE_LIMIT",
                "当前报销的文件总量超过限制",
                413,
            )
        maximum_sort_order = database.scalar(
            select(func.max(ReimbursementDraftFile.sort_order)).where(
                ReimbursementDraftFile.draft_id == draft.id
            )
        )
        sort_order = int(maximum_sort_order) + 1 if maximum_sort_order is not None else 0
        pipeline_input_hash = _pipeline_input_hash(draft.input_json)

    owner = DraftFileOwner(
        corp_id=actor.corp_id,
        user_id=actor.user_id,
        draft_id=draft_id,
        expected_revision=expected_revision,
        operator_user_id=actor.operator_user_id,
        login=actor.login,
        operator_department_ids=actor.operator_department_ids,
    )
    metadata: dict[str, object] = {}
    if auto_classify:
        metadata = {
            _PIPELINE_INPUT_HASH_KEY: pipeline_input_hash,
            MATERIAL_CLASSIFICATION_KEY: {
                "status": "pending",
                "kind": "unknown",
                "reason": None,
                "pageCount": page_count,
            },
        }
    elif manual_itinerary_association or page_count > 1:
        metadata[MATERIAL_CLASSIFICATION_KEY] = {
            "status": "confirmed",
            "kind": attachment_kind.value,
            "reason": None,
            "pageCount": page_count,
            **({"manualAssociation": True} if manual_itinerary_association else {}),
        }
    cancelled = Event()

    def persist() -> DraftFileMutationResult:
        # Keep the directory guard and all quota transactions in the same
        # worker until the attempt has been finalized or discarded.
        with staging.recovery_guard(draft_id):
            if cancelled.is_set():
                raise asyncio.CancelledError
            reservation = quota.reserve_draft_file(
                owner,
                sort_order=sort_order,
                processing_role=processing_role,
                attachment_kind=attachment_kind.value,
                upload_operation_id=upload_operation_id,
                ocr_result_json=json.dumps(metadata) if metadata else None,
                original_name=upload_type.original_name,
                extension=upload_type.extension,
                media_type=upload_type.media_type,
                reserved_bytes=size_bytes,
                expires_at=utc_now() + timedelta(minutes=settings.upload_ttl_minutes),
            )
            try:
                if cancelled.is_set():
                    raise asyncio.CancelledError
                quota.mark_writing(owner, reservation)
                if cancelled.is_set():
                    raise asyncio.CancelledError
                upload.file.seek(0)
                staged = staging.write_stream(
                    reservation.staging, upload.file, expected_size=size_bytes,
                )
                if cancelled.is_set():
                    raise asyncio.CancelledError
                new_revision, file = quota.finalize_draft_file(
                    owner, reservation, staged, actor=actor,
                )
            except BaseException:
                _abandon_upload_without_masking_error(quota, owner, reservation)
                raise
            return DraftFileMutationResult(revision=new_revision, file=_snapshot(file))

    # A shielded Task can still be cancelled at shutdown. Keep the actual
    # executor Future so the spool and admission stay live until cleanup ends.
    writer = asyncio.get_running_loop().run_in_executor(None, copy_context().run, persist)
    try:
        return await asyncio.shield(writer)
    except asyncio.CancelledError:
        cancelled.set()
        await _drain_writer(writer)
        raise


async def _drain_writer(writer: asyncio.Future) -> None:
    with anyio.CancelScope(shield=True):
        while not writer.done():
            try:
                await asyncio.wait((writer,))
            except asyncio.CancelledError:
                continue
        if not writer.cancelled():
            writer.exception()


async def validate_expense_source_conversion(
    *,
    database: Session,
    actor: DraftActor,
    draft_id: str,
    file_id: str,
    expected_revision: int,
    settings: Settings,
    staging: ReimbursementStaging,
    process_runner: KillableProcessRunner,
) -> None:
    draft = require_owned_draft(database, draft_id=draft_id, actor=actor, mutable=True)
    _require_revision(draft, expected_revision)
    # This read is rolled back before conversion. Recover stale OCR in the
    # actual update transaction, where it can be committed with the edit.
    file = _require_active_file(database, draft_id=draft.id, file_id=file_id)
    if ocr_is_actively_running(file, ocr_timeout_seconds=settings.ocr_operation_timeout_seconds):
        raise ApiError("REIMBURSEMENT_FILE_BUSY", "材料正在识别，请稍后再修改", 409)
    source = _snapshot(file)
    database.rollback()
    path = await _materialize_cancellation_safe(source, settings, staging)
    try:
        await validate_new_file(path, source.extension, settings, process_runner)
    finally:
        path.unlink(missing_ok=True)


def update_draft_file(
    database: Session,
    *,
    actor: DraftActor,
    draft_id: str,
    file_id: str,
    expected_revision: int,
    processing_role: ReimbursementDraftFileRole | None,
    original_name: str | None,
    settings: Settings,
    attachment_kind: ReimbursementAttachmentKind | None = None,
    edits: MaterialEdits | None = None,
) -> DraftFileMutationResult:
    # Initial OCR changes the file marker without advancing the draft revision.
    database.connection().exec_driver_sql("BEGIN IMMEDIATE")
    draft = require_owned_draft(
        database,
        draft_id=draft_id,
        actor=actor,
        mutable=True,
    )
    _require_revision(draft, expected_revision)
    recover_stale_running_ocr(
        database,
        draft_id=draft.id,
        ocr_timeout_seconds=settings.ocr_operation_timeout_seconds,
    )
    file = _require_active_file(database, draft_id=draft.id, file_id=file_id)
    if file.ocr_status == ReimbursementOcrStatus.RUNNING.value:
        raise ApiError(
            "REIMBURSEMENT_FILE_BUSY",
            "票据正在识别，请稍后再修改",
            409,
        )
    if all(value is None for value in (processing_role, original_name, attachment_kind, edits)):
        raise ApiError("VALIDATION_ERROR", "请指定要修改的文件信息", 422)
    if original_name is not None:
        file.original_name = validate_upload_name(
            original_name,
            expected_extension=file.extension,
        )
    detached_input_json: str | None = None
    next_role = processing_role.value if processing_role is not None else file.processing_role
    next_kind = attachment_kind.value if attachment_kind is not None else file.attachment_kind
    classification = material_classification(file.ocr_result_json)
    confirms_purpose = processing_role is not None or attachment_kind is not None
    if next_role == ReimbursementDraftFileRole.EXPENSE_SOURCE.value:
        if attachment_kind is not None and attachment_kind != "other":
            raise ApiError("VALIDATION_ERROR", "费用来源文件不能指定证明材料用途", 422)
        next_kind = "other"
        if classification and (classification.get("pageCount") or 1) != 1:
            raise ApiError("MULTI_PAGE_PDF_UNSUPPORTED", "请将多页材料拆分为单张发票后上传", 400)
    if edits is not None:
        expected_kind = "expense" if next_role == "EXPENSE_SOURCE" else next_kind
        if edits.kind != expected_kind:
            raise ApiError("VALIDATION_ERROR", "材料信息与当前用途不一致，请重新核对", 422)
    payload: dict[str, object] = {}
    if next_role != file.processing_role or next_kind != file.attachment_kind:
        payload = retained_receipt_category(file, next_role=next_role)
        detached_input_json = detach_draft_file_from_input(
            database,
            draft=draft,
            file_id=file.id,
        ).canonical_json
        file.processing_role = next_role
        file.attachment_kind = next_kind
        file.ocr_status = ReimbursementOcrStatus.NOT_REQUESTED.value
        file.ocr_result_json = None
    elif (confirms_purpose or edits is not None) and file.ocr_result_json:
        payload = json.loads(file.ocr_result_json)
    if confirms_purpose:
        next_classification = {
            "status": "confirmed",
            "kind": "expense" if next_role == "EXPENSE_SOURCE" else next_kind,
            "reason": None,
            "pageCount": classification.get("pageCount") if classification else None,
        }
        if (
            next_kind == "itinerary"
            and classification
            and classification.get("manualAssociation") is True
        ):
            next_classification["manualAssociation"] = True
        payload[MATERIAL_CLASSIFICATION_KEY] = next_classification
    if edits is not None:
        existing = material_edits(file.ocr_result_json) or {}
        patch = edits.model_dump(mode="json", by_alias=True, exclude_unset=True)
        merged = {**existing, **patch}
        if edits.kind == "hotel_bill" and any(field in patch for field in HOTEL_DATE_FIELDS):
            recognized = payload.get("hotelBillDetails")
            visible = omit_conflicting_ocr_dates(
                recognized if isinstance(recognized, dict) else {}, existing, HOTEL_DATE_FIELDS,
            )
            if material_dates_reversed({**visible, **merged}, HOTEL_DATE_FIELDS):
                raise ApiError("VALIDATION_ERROR", "离店日期不能早于入住日期", 422)
        if edits.kind == "itinerary" and any(field in patch for field in ITINERARY_DATE_FIELDS):
            visible = omit_conflicting_ocr_dates(
                _recognized_itinerary_summary(payload, file.id) or {}, existing,
                ITINERARY_DATE_FIELDS,
            )
            if material_dates_reversed({**visible, **merged}, ITINERARY_DATE_FIELDS):
                raise ApiError("VALIDATION_ERROR", "结束日期不能早于开始日期", 422)
        payload[MATERIAL_EDITS_KEY] = merged
    if confirms_purpose or edits is not None:
        file.ocr_result_json = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))

    new_revision = bump_owned_draft_revision(
        database,
        draft_id=draft.id,
        actor=actor,
        expected_revision=expected_revision,
    )
    if detached_input_json is not None:
        database.execute(
            update(ReimbursementDraft)
            .where(
                ReimbursementDraft.id == draft.id,
                ReimbursementDraft.revision == new_revision,
            )
            .values(input_json=detached_input_json)
            .execution_options(synchronize_session=False)
        )
    database.flush()
    result = DraftFileMutationResult(revision=new_revision, file=_snapshot(file))
    database.commit()
    return result


def begin_draft_files_clear(
    database: Session,
    *,
    actor: DraftActor,
    draft_id: str,
    expected_revision: int,
    settings: Settings,
) -> tuple[int, list[DraftFileDeletion]]:
    """Persist one atomic delete intent for the current revision's materials."""
    draft = require_owned_draft(database, draft_id=draft_id, actor=actor, mutable=True)
    _require_revision(draft, expected_revision)
    recover_stale_running_ocr(
        database,
        draft_id=draft.id,
        ocr_timeout_seconds=settings.ocr_operation_timeout_seconds,
    )
    files = list(
        database.scalars(
            select(ReimbursementDraftFile).where(
                ReimbursementDraftFile.draft_id == draft_id,
                ReimbursementDraftFile.file_status != ReimbursementDraftFileStatus.PURGED.value,
            )
        )
    )
    if any(
        file.file_status in {"RESERVED", "WRITING"}
        or ocr_is_actively_running(
            file,
            ocr_timeout_seconds=settings.ocr_operation_timeout_seconds,
        )
        for file in files
    ):
        raise ApiError("REIMBURSEMENT_FILE_BUSY", "文件仍在上传或识别，请完成后清空", 409)
    targets = [file for file in files if file.file_status in {"ACTIVE", "DELETING"}]
    ids = {file.id for file in targets}
    if not ids:
        return draft.revision, []
    if (
        database.scalar(
            select(ReimbursementUpload.id)
            .where(ReimbursementUpload.source_draft_file_id.in_(ids))
            .limit(1)
        )
        is not None
    ):
        raise ApiError("REIMBURSEMENT_FILE_IN_USE", "文件已被提交流程使用，不能删除", 409)
    if any(file.size_bytes is None or file.sha256 is None for file in targets):
        raise _file_not_found_error()
    revision = bump_owned_draft_revision(
        database,
        draft_id=draft_id,
        actor=actor,
        expected_revision=expected_revision,
    )
    canonical = detach_draft_files_from_input(database, draft=draft, file_ids=ids).canonical_json
    database.execute(
        update(ReimbursementDraft)
        .where(
            ReimbursementDraft.id == draft_id,
            ReimbursementDraft.revision == revision,
        )
        .values(input_json=canonical)
        .execution_options(synchronize_session=False)
    )
    deletions = []
    for file in targets:
        file.file_status = ReimbursementDraftFileStatus.DELETING.value
        deletions.append(
            DraftFileDeletion(
                file_id=file.id,
                draft_id=draft_id,
                storage_key=file.storage_key,
                size_bytes=file.size_bytes,
                sha256=file.sha256,
                revision=revision,
                completed=False,
            )
        )
    database.commit()
    return revision, deletions


async def delete_draft_files(
    *,
    actor: DraftActor,
    draft_id: str,
    file_id: str | None,
    expected_revision: int,
    settings: Settings,
    session_factory: sessionmaker[Session],
    staging: ReimbursementStaging,
) -> tuple[int, list[DraftFileDeletion]]:
    def begin() -> tuple[int, list[DraftFileDeletion]]:
        with session_factory() as database:
            # Serialize the busy check and delete intent with initial OCR claims.
            database.connection().exec_driver_sql("BEGIN IMMEDIATE")
            if file_id is None:
                return begin_draft_files_clear(
                    database,
                    actor=actor,
                    draft_id=draft_id,
                    expected_revision=expected_revision,
                    settings=settings,
                )
            deletion = begin_draft_file_delete(
                database,
                actor=actor,
                draft_id=draft_id,
                file_id=file_id,
                expected_revision=expected_revision,
                settings=settings,
            )
            return deletion.revision, [deletion]

    # Bound disk work, but await every started deletion even when one fails.
    # Durable DELETING intents remain resumable by retry and the existing sweeper.
    semaphore = asyncio.Semaphore(2)

    async def remove(deletion: DraftFileDeletion) -> None:
        async with semaphore:
            await complete_draft_file_delete(
                deletion=deletion,
                actor=actor,
                session_factory=session_factory,
                staging=staging,
            )

    async def finish() -> tuple[int, list[DraftFileDeletion]]:
        revision, deletions = await asyncio.to_thread(begin)
        results = await asyncio.gather(
            *(remove(item) for item in deletions), return_exceptions=True
        )
        for result in results:
            if isinstance(result, BaseException):
                raise result
        return revision, deletions

    # Cancellation while waiting for the write lock must not strand a committed
    # delete intent between the database transaction and physical cleanup.
    task = asyncio.create_task(finish())
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await _drain_writer(task)
        raise
    except ReimbursementStagingError as exc:
        raise map_reimbursement_storage_error(exc) from exc


def begin_draft_file_delete(
    database: Session,
    *,
    actor: DraftActor,
    draft_id: str,
    file_id: str,
    expected_revision: int,
    settings: Settings,
) -> DraftFileDeletion:
    draft = require_owned_draft(
        database,
        draft_id=draft_id,
        actor=actor,
    )
    _require_revision(draft, expected_revision)
    file = database.scalar(
        select(ReimbursementDraftFile).where(
            ReimbursementDraftFile.id == file_id,
            ReimbursementDraftFile.draft_id == draft.id,
            ReimbursementDraftFile.file_status.in_(
                {
                    ReimbursementDraftFileStatus.ACTIVE.value,
                    ReimbursementDraftFileStatus.DELETING.value,
                    ReimbursementDraftFileStatus.PURGED.value,
                }
            ),
        )
    )
    if file is None or file.size_bytes is None or file.sha256 is None:
        raise _file_not_found_error()
    if file.file_status == ReimbursementDraftFileStatus.ACTIVE.value:
        require_owned_draft(
            database,
            draft_id=draft_id,
            actor=actor,
            mutable=True,
        )
        if ocr_is_actively_running(
            file,
            ocr_timeout_seconds=settings.ocr_operation_timeout_seconds,
        ):
            raise ApiError(
                "REIMBURSEMENT_FILE_BUSY",
                "票据正在识别，请稍后再删除",
                409,
            )
        if file.ocr_status == ReimbursementOcrStatus.RUNNING.value:
            recover_stale_running_ocr(
                database,
                draft_id=draft.id,
                ocr_timeout_seconds=settings.ocr_operation_timeout_seconds,
            )
            database.refresh(file)
        referenced = database.scalar(
            select(ReimbursementUpload.id)
            .where(ReimbursementUpload.source_draft_file_id == file.id)
            .limit(1)
        )
        if referenced is not None:
            raise ApiError(
                "REIMBURSEMENT_FILE_IN_USE",
                "文件已被提交流程使用，不能删除",
                409,
            )
        new_revision = bump_owned_draft_revision(
            database,
            draft_id=draft.id,
            actor=actor,
            expected_revision=expected_revision,
        )
        detached_input_json = detach_draft_file_from_input(
            database,
            draft=draft,
            file_id=file.id,
        ).canonical_json
        database.execute(
            update(ReimbursementDraft)
            .where(
                ReimbursementDraft.id == draft.id,
                ReimbursementDraft.revision == new_revision,
            )
            .values(input_json=detached_input_json)
            .execution_options(synchronize_session=False)
        )
        file.file_status = ReimbursementDraftFileStatus.DELETING.value
        deletion = DraftFileDeletion(
            file_id=file.id,
            draft_id=file.draft_id,
            storage_key=file.storage_key,
            size_bytes=file.size_bytes,
            sha256=file.sha256,
            revision=new_revision,
            completed=False,
        )
        database.commit()
        return deletion
    else:
        # A retry resumes a durable delete intent without requiring the draft to
        # remain mutable or bumping its revision twice. Snapshot before rollback:
        # rollback expires ORM attributes and reading them afterwards would open
        # a new synchronous transaction across the caller's await.
        new_revision = draft.revision
        deletion = DraftFileDeletion(
            file_id=file.id,
            draft_id=file.draft_id,
            storage_key=file.storage_key,
            size_bytes=file.size_bytes,
            sha256=file.sha256,
            revision=new_revision,
            completed=file.file_status == ReimbursementDraftFileStatus.PURGED.value,
        )
        database.rollback()
        return deletion


async def complete_draft_file_delete(
    *,
    deletion: DraftFileDeletion,
    actor: DraftActor,
    session_factory: sessionmaker[Session],
    staging: ReimbursementStaging,
) -> int:
    if deletion.completed:
        return deletion.revision
    task = asyncio.create_task(
        asyncio.to_thread(
            _delete_file_and_release_quota,
            deletion,
            actor,
            session_factory,
            staging,
        )
    )
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # Once DELETING is committed, finish physical deletion and the matching
        # quota release even if the HTTP caller disappears.
        try:
            await task
        except Exception as exc:  # pragma: no cover - defensive recovery logging
            logger.error(
                "Cancelled reimbursement file deletion needs retry",
                extra={
                    "draft_file_id": deletion.file_id,
                    "exception_type": type(exc).__name__,
                },
            )
        raise


@dataclass(frozen=True, slots=True)
class _OcrClaim:
    source: DraftFileSnapshot
    marker: str
    operation_revision: int
    pipeline_input_json: str | None
    auto_classify: bool
    attachment_kind: str
    keyword_rules: tuple[ReceiptKeywordRule, ...]


def _claim_ocr(
    *,
    actor: DraftActor,
    draft_id: str,
    file_id: str,
    expected_revision: int,
    settings: Settings,
    session_factory: sessionmaker[Session],
    allow_upload_overlap: bool = False,
    request_id: str | None = None,
) -> _OcrClaim:
    operation_id = str(uuid4())
    pipeline_input_json: str | None = None
    with session_factory() as database:
        draft = require_owned_draft(
            database,
            draft_id=draft_id,
            actor=actor,
            mutable=True,
        )
        if not allow_upload_overlap:
            _require_revision(draft, expected_revision)
        file = _require_active_file(database, draft_id=draft.id, file_id=file_id)
        classification = material_classification(file.ocr_result_json)
        auto_classify = (
            classification is not None
            and classification.get("status") in PENDING_CLASSIFICATION_STATUSES
        )
        if allow_upload_overlap:
            pipeline_input_json = _admit_pipeline_ocr(
                database,
                draft=draft,
                file=file,
                actor=actor,
                expected_revision=expected_revision,
            )
        marker_data: dict[str, object] = {_OCR_RUNNING_MARKER_KEY: operation_id}
        marker_data.update(retained_receipt_category(file))
        if request_id:
            marker_data[OCR_RUNNING_REQUEST_ID_KEY] = request_id
        if classification:
            marker_data[MATERIAL_CLASSIFICATION_KEY] = classification
        edits = material_edits(file.ocr_result_json)
        if edits is not None:
            marker_data[MATERIAL_EDITS_KEY] = edits
        marker = json.dumps(marker_data, separators=(",", ":"), sort_keys=True)
        attachment_kind = (
            file.attachment_kind
            if file.processing_role == ReimbursementDraftFileRole.ATTACHMENT_ONLY.value
            else ReimbursementAttachmentKind.OTHER.value
        )
        if (
            file.processing_role != ReimbursementDraftFileRole.EXPENSE_SOURCE.value
            and attachment_kind not in (
                ReimbursementAttachmentKind.ITINERARY.value,
                ReimbursementAttachmentKind.HOTEL_BILL.value,
                ReimbursementAttachmentKind.WAYBILL.value,
            )
            and not auto_classify
        ):
            raise ApiError(
                "REIMBURSEMENT_FILE_OCR_NOT_ALLOWED",
                "当前材料用途不支持重新识别",
                409,
            )
        if ocr_is_actively_running(
            file,
            ocr_timeout_seconds=settings.ocr_operation_timeout_seconds,
        ):
            raise ApiError(
                "REIMBURSEMENT_FILE_OCR_RUNNING",
                "票据正在识别，请稍后查看",
                409,
            )
        # A RUNNING marker older than the bounded queue plus worker window
        # belongs to a dead request and can be atomically replaced.
        source = _snapshot(file)
        if pipeline_input_json is None:
            operation_revision = bump_owned_draft_revision(
                database,
                draft_id=draft.id,
                actor=actor,
                expected_revision=expected_revision,
            )
        else:
            operation_revision = draft.revision
        # A file-scoped operation still needs an atomic marker claim: two
        # requests must never both consume the same NOT_REQUESTED file.
        claimed = database.execute(
            update(ReimbursementDraftFile)
            .where(
                ReimbursementDraftFile.id == file.id,
                ReimbursementDraftFile.draft_id == draft.id,
                ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
                ReimbursementDraftFile.ocr_status == file.ocr_status,
                ReimbursementDraftFile.ocr_result_json == file.ocr_result_json,
            )
            .values(ocr_status=ReimbursementOcrStatus.RUNNING.value, ocr_result_json=marker)
            .execution_options(synchronize_session=False)
        )
        if claimed.rowcount != 1:
            raise ApiError("REIMBURSEMENT_FILE_OCR_RUNNING", "票据正在识别，请稍后查看", 409)
        keyword_rules = load_receipt_keyword_rules(database)
        database.commit()

    return _OcrClaim(
        source, marker, operation_revision, pipeline_input_json, auto_classify,
        attachment_kind, keyword_rules,
    )


async def recognize_draft_file(
    *,
    actor: DraftActor,
    draft_id: str,
    file_id: str,
    expected_revision: int,
    reference_year: int | None,
    settings: Settings,
    session_factory: sessionmaker[Session],
    staging: ReimbursementStaging,
    ocr_service: OcrService,
    allow_upload_overlap: bool = False,
    request_id: str | None = None,
) -> DraftFileMutationResult:
    async def settle(
        operation: _OcrClaim, status: ReimbursementOcrStatus, payload: dict[str, object],
    ) -> DraftFileMutationResult:
        finish = partial(
            _finish_or_interrupt_ocr, session_factory=session_factory, actor=actor,
            draft_id=draft_id, file_id=file_id, operation=operation,
            final_status=status, payload=payload, request_id=request_id,
        )
        pending = loop.run_in_executor(None, copy_context().run, finish)
        try:
            return await asyncio.shield(pending)
        except asyncio.CancelledError:
            await _drain_writer(pending)
            raise

    async def cancel(operation: _OcrClaim) -> None:
        payload = failed_ocr_result(
            file_id, operation.attachment_kind, "OCR_CANCELLED", "票据识别已中断，请重试",
        )
        try:
            await settle(operation, ReimbursementOcrStatus.FAILED, payload)
        except ApiError:
            # A concurrent edit was already handled by _mark_ocr_interrupted.
            pass

    loop = asyncio.get_running_loop()
    claim = partial(
        _claim_ocr, actor=actor, draft_id=draft_id, file_id=file_id,
        expected_revision=expected_revision, settings=settings, session_factory=session_factory,
        allow_upload_overlap=allow_upload_overlap, request_id=request_id,
    )
    writer = loop.run_in_executor(None, copy_context().run, claim)
    worker_path: Path | None = None
    final_status = ReimbursementOcrStatus.COMPLETE
    try:
        operation = await asyncio.shield(writer)
    except asyncio.CancelledError:
        # The worker may have committed RUNNING while the request was cancelled.
        await _drain_writer(writer)
        if not writer.cancelled() and writer.exception() is None:
            await cancel(writer.result())
        raise

    source = operation.source
    attachment_kind = operation.attachment_kind
    auto_classify = operation.auto_classify
    is_hotel_bill = attachment_kind == ReimbursementAttachmentKind.HOTEL_BILL.value
    is_waybill = attachment_kind == ReimbursementAttachmentKind.WAYBILL.value
    try:
        async with material_deadline("ocr"):
            with measure_ocr_stage("read_file"):
                worker_path = await _materialize_cancellation_safe(source, settings, staging)
            stored = StoredFile(
                temp_id=file_id,
                path=worker_path,
                extension=source.extension,
                media_type=source.media_type,
                size=source.size_bytes,
                original_name=source.original_name,
            )
            if auto_classify or is_hotel_bill or is_waybill:
                payload = await ocr_service.recognize_material_file(
                    stored,
                    reference_year=reference_year,
                    keyword_rules=operation.keyword_rules,
                )
                if is_hotel_bill and not auto_classify:
                    # Explicit purpose is authoritative; OCR is advisory and must
                    # neither replace the purpose nor create an expense result.
                    payload = {
                        "hotelBillDetails": payload.get(
                            "hotelBillDetails",
                            {"warnings": ["HOTEL_BILL_INCOMPLETE", "HOTEL_BILL_REVIEW_REQUIRED"]},
                        )
                    }
                elif is_waybill and not auto_classify:
                    details = payload.get("waybillDetails")
                    if isinstance(details, dict) and any(
                        details.get(key) is not None and details.get(key) != []
                        for key in ("shipments", "invoiceNumber", "invoiceDate", "total")
                    ):
                        payload = {"waybillDetails": details}
                    else:
                        final_status = ReimbursementOcrStatus.FAILED
                        payload = failed_ocr_result(
                            file_id, attachment_kind,
                            "WAYBILL_NOT_RECOGNIZED", "未识别到运单明细，原文件仍可关联",
                        )
            elif attachment_kind == ReimbursementAttachmentKind.ITINERARY.value:
                payload = await ocr_service.recognize_itinerary_file(
                    stored,
                    reference_year=reference_year,
                )
            else:
                parsed = await ocr_service.recognize_file(
                    stored,
                    reference_year=reference_year,
                    keyword_rules=operation.keyword_rules,
                )
                payload = parsed_expense_payload(file_id, parsed)
    except asyncio.CancelledError:
        await cancel(operation)
        raise
    except ApiError as exc:
        final_status = ReimbursementOcrStatus.FAILED
        payload = failed_ocr_result(file_id, attachment_kind, exc.code, exc.message)
    except Exception as exc:  # Defensive: never log OCR text or a staging path.
        logger.error(
            "Unexpected durable reimbursement OCR error",
            extra={"draft_file_id": file_id, "exception_type": type(exc).__name__},
        )
        final_status = ReimbursementOcrStatus.FAILED
        payload = failed_ocr_result(
            file_id,
            attachment_kind,
            "OCR_FAILED",
            "票据识别失败，请手工填写",
        )
    finally:
        if worker_path is not None:
            worker_path.unlink(missing_ok=True)

    return await settle(operation, final_status, payload)


def _inspect_upload_spool(
    upload: UploadFile,
    *,
    settings: Settings,
) -> tuple[int, bytes, Path]:
    upload.file.seek(0, os.SEEK_END)
    size_bytes = upload.file.tell()
    if size_bytes < 1:
        raise ApiError("EMPTY_FILE", "不能上传空文件", 400)
    if size_bytes > settings.upload_max_file_bytes:
        raise ApiError("FILE_TOO_LARGE", "单个文件超过大小限制", 413)
    upload.file.seek(0)
    first_bytes = upload.file.read(16)
    upload.file.seek(0)
    upload.file.flush()
    # The bounded parser owns this path and unlinks it when the UploadFile is
    # closed. Calling fileno rolls an in-memory upload into that private spool.
    upload.file.fileno()
    spool_name = getattr(upload.file, "name", None)
    if not isinstance(spool_name, str) or not spool_name:
        raise ApiError("TEMP_STORAGE_INVALID", "上传缓存空间无效", 500)
    return size_bytes, first_bytes, Path(spool_name)


def _sha256_file(path: Path) -> str:
    digest = sha256()
    with path.open("rb") as source:
        while chunk := source.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def _abandon_upload_without_masking_error(
    quota: ReimbursementQuotaCoordinator,
    owner: DraftFileOwner,
    reservation: QuotaReservation,
) -> None:
    try:
        quota.abandon_draft_file(owner, reservation)
    except Exception as exc:
        logger.error(
            "Failed to discard an unfinished reimbursement upload",
            extra={
                "draft_file_id": reservation.record_id,
                "exception_type": type(exc).__name__,
            },
        )


def _delete_file_and_release_quota(
    deletion: DraftFileDeletion,
    actor: DraftActor,
    session_factory: sessionmaker[Session],
    staging: ReimbursementStaging,
) -> int:
    try:
        staging.delete(
            deletion.storage_key,
            expected_size=deletion.size_bytes,
            expected_sha256=deletion.sha256,
            missing_ok=True,
        )
    except StagingIntegrityError:
        # Retain the DELETING checkpoint and quota until the original can be verified.
        raise ApiError(
            "REIMBURSEMENT_DRAFT_FILE_CHANGED",
            "附件校验不一致，删除尚未完成。请联系管理员核对并恢复原件后重试删除，或新开一笔报销",
            409,
        ) from None
    with session_factory() as database:
        file = database.scalar(
            select(ReimbursementDraftFile)
            .join(ReimbursementDraft, ReimbursementDraft.id == ReimbursementDraftFile.draft_id)
            .where(
                ReimbursementDraftFile.id == deletion.file_id,
                ReimbursementDraftFile.draft_id == deletion.draft_id,
                ReimbursementDraftFile.storage_key == deletion.storage_key,
                ReimbursementDraftFile.size_bytes == deletion.size_bytes,
                ReimbursementDraftFile.sha256 == deletion.sha256,
                ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.DELETING.value,
                ReimbursementDraft.corp_id == actor.corp_id,
                ReimbursementDraft.owner_user_id == actor.user_id,
                ReimbursementDraft.operator_user_id == actor.operator_user_id,
                ReimbursementDraft.revision == deletion.revision,
            )
        )
        if file is None:
            raise file_revision_conflict_error()
        file.file_status = ReimbursementDraftFileStatus.PURGED.value
        file.part_storage_key = None
        file.reservation_expires_at = None
        file.purged_at = utc_now()
        database.commit()
    return deletion.revision


def _materialize_verified_file(
    file: DraftFileSnapshot,
    settings: Settings,
    staging: ReimbursementStaging,
) -> Path:
    spool_directory = prepare_spool_directory(settings)
    descriptor, raw_path = tempfile.mkstemp(
        prefix="ocr-",
        suffix=f".{file.extension}",
        dir=spool_directory,
    )
    path = Path(raw_path)
    try:
        os.fchmod(descriptor, 0o600)
        output = os.fdopen(descriptor, "wb")
        descriptor = -1
        with (
            output,
            staging.open_verified(
                file.storage_key,
                expected_size=file.size_bytes,
                expected_sha256=file.sha256,
            ) as source,
        ):
            shutil.copyfileobj(source, output, length=1024 * 1024)
            output.flush()
            os.fsync(output.fileno())
        return path
    except BaseException:
        if descriptor >= 0:
            os.close(descriptor)
        path.unlink(missing_ok=True)
        raise


async def _materialize_cancellation_safe(
    file: DraftFileSnapshot,
    settings: Settings,
    staging: ReimbursementStaging,
) -> Path:
    task = asyncio.create_task(
        asyncio.to_thread(_materialize_verified_file, file, settings, staging)
    )
    try:
        return await asyncio.shield(task)
    except (ReimbursementStagingError, OSError) as exc:
        raise attachment_read_error(exc, context="draft") from None
    except asyncio.CancelledError:
        # The copy runs in a thread and cannot be force-cancelled. Wait for it
        # and remove any completed copy before unwinding the request.
        try:
            path = await task
            path.unlink(missing_ok=True)
        except Exception:
            pass
        raise


def _finish_ocr(
    *,
    session_factory: sessionmaker[Session],
    actor: DraftActor,
    draft_id: str,
    file_id: str,
    operation_revision: int,
    marker: str,
    final_status: ReimbursementOcrStatus,
    payload: dict[str, object],
    pipeline_input_json: str | None = None,
    request_id: str | None = None,
) -> DraftFileMutationResult:
    failure = payload.get("error")
    if request_id and isinstance(failure, dict):
        failure["requestId"] = request_id
    with session_factory() as database:
        draft = require_owned_draft(
            database,
            draft_id=draft_id,
            actor=actor,
            mutable=True,
        )
        _guard_ocr_draft(
            database,
            draft=draft,
            actor=actor,
            expected_revision=operation_revision,
            pipeline_input_json=pipeline_input_json,
        )
        file = database.scalar(
            select(ReimbursementDraftFile).where(
                ReimbursementDraftFile.id == file_id,
                ReimbursementDraftFile.draft_id == draft.id,
                ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
                ReimbursementDraftFile.ocr_status == ReimbursementOcrStatus.RUNNING.value,
                ReimbursementDraftFile.ocr_result_json == marker,
            )
        )
        if file is None:
            raise ApiError(
                "REIMBURSEMENT_FILE_OPERATION_CONFLICT",
                "票据文件在识别期间已变更",
                409,
            )
        classification = material_classification(marker)
        auto_attempt = (
            classification is not None
            and classification.get("status") in PENDING_CLASSIFICATION_STATUSES
        )
        if classification and MATERIAL_CLASSIFICATION_KEY not in payload:
            if auto_attempt:
                error = payload.get("error")
                error_code = error.get("code") if isinstance(error, dict) else None
                error_message = error.get("message") if isinstance(error, dict) else None
                classification = failed_material_classification(
                    classification,
                    code=error_code if isinstance(error_code, str) else "OCR_FAILED",
                    message=(
                        error_message
                        if isinstance(error_message, str)
                        else "材料识别未完成，请重试或确认用途"
                    ),
                    request_id=request_id,
                )
                # A failed auto-classification is not a failed expense line.
                payload = {}
            payload[MATERIAL_CLASSIFICATION_KEY] = classification
        final_classification = payload.get(MATERIAL_CLASSIFICATION_KEY)
        if isinstance(final_classification, dict) and auto_attempt:
            kind = final_classification.get("kind")
            next_role = "EXPENSE_SOURCE" if kind == "expense" else "ATTACHMENT_ONLY"
            proof_kinds = {"itinerary", "payment_proof", "hotel_bill", "waybill"}
            next_kind = kind if kind in proof_kinds else "other"
            if file.processing_role != next_role or file.attachment_kind != next_kind:
                if pipeline_input_json is None:
                    draft.input_json = detach_draft_file_from_input(
                        database,
                        draft=draft,
                        file_id=file.id,
                    ).canonical_json
                elif _input_references_file(draft.input_json, file.id):
                    raise _pipeline_not_allowed_error()
                file.processing_role, file.attachment_kind = next_role, next_kind
        edits = material_edits(marker)
        effective_kind = (
            "expense" if file.processing_role == "EXPENSE_SOURCE" else file.attachment_kind
        )
        if edits is not None and edits.get("kind") == effective_kind:
            payload[MATERIAL_EDITS_KEY] = edits
        # Recognizing a supporting document cannot replace the original receipt evidence.
        if final_status == ReimbursementOcrStatus.FAILED or effective_kind != "expense":
            payload.update(retained_receipt_category(file))
        file.ocr_status = final_status.value
        file.ocr_result_json = json.dumps(
            payload,
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        )
        database.flush()
        result = DraftFileMutationResult(revision=draft.revision, file=_snapshot(file))
        database.commit()
        return result


def _settle_interrupted_ocr_without_revision(
    session_factory: sessionmaker[Session],
    actor: DraftActor,
    draft_id: str,
    file_id: str,
    marker: str,
    code: str,
    message: str,
    *,
    request_id: str | None = None,
    previous: DraftFileSnapshot | None = None,
) -> None:
    with session_factory() as database:
        file = database.scalar(
            select(ReimbursementDraftFile)
            .join(ReimbursementDraft, ReimbursementDraft.id == ReimbursementDraftFile.draft_id)
            .where(
                ReimbursementDraftFile.id == file_id,
                ReimbursementDraftFile.draft_id == draft_id,
                ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
                ReimbursementDraftFile.ocr_status == ReimbursementOcrStatus.RUNNING.value,
                ReimbursementDraftFile.ocr_result_json == marker,
                ReimbursementDraft.corp_id == actor.corp_id,
                ReimbursementDraft.owner_user_id == actor.user_id,
                ReimbursementDraft.operator_user_id == actor.operator_user_id,
            )
        )
        if file is None:
            return
        if previous is not None and previous.ocr_status == ReimbursementOcrStatus.COMPLETE.value:
            status, result_json = previous.ocr_status, previous.ocr_result_json
        else:
            status = ReimbursementOcrStatus.FAILED.value
            payload = interrupted_ocr_payload(
                file, marker=marker, code=code, message=message, request_id=request_id,
            )
            result_json = json.dumps(
                payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True,
            )
        # A newer retry can replace the marker before this write, so guard the
        # settlement with the original marker as well as file ownership.
        database.execute(
            update(ReimbursementDraftFile)
            .where(
                ReimbursementDraftFile.id == file_id,
                ReimbursementDraftFile.draft_id == draft_id,
                ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
                ReimbursementDraftFile.ocr_status == ReimbursementOcrStatus.RUNNING.value,
                ReimbursementDraftFile.ocr_result_json == marker,
                ReimbursementDraftFile.draft_id.in_(
                    select(ReimbursementDraft.id).where(
                        ReimbursementDraft.corp_id == actor.corp_id,
                        ReimbursementDraft.owner_user_id == actor.user_id,
                        ReimbursementDraft.operator_user_id == actor.operator_user_id,
                    )
                ),
            )
            .values(ocr_status=status, ocr_result_json=result_json)
            .execution_options(synchronize_session=False)
        )
        database.commit()


def _mark_ocr_interrupted(
    *,
    session_factory: sessionmaker[Session],
    actor: DraftActor,
    draft_id: str,
    file_id: str,
    marker: str,
    request_id: str | None,
    error: ApiError,
    previous: DraftFileSnapshot | None = None,
) -> None:
    if error.status_code == 401:
        code, message = "OCR_CANCELLED", "登录已失效，识别已中断，请重试"
    elif error.code == "REIMBURSEMENT_DELEGATION_FORBIDDEN":
        code, message = "OCR_CANCELLED", "代报权限已失效，识别已中断，请恢复权限后重试"
    else:
        code, message = "OCR_RESULT_CONFLICT", "报销内容在识别期间已变更，请重试"
        previous = None
    _settle_interrupted_ocr_without_revision(
        session_factory,
        actor,
        draft_id,
        file_id,
        marker,
        code,
        message,
        request_id=request_id,
        previous=previous,
    )


def _finish_or_interrupt_ocr(
    *,
    session_factory: sessionmaker[Session],
    actor: DraftActor,
    draft_id: str,
    file_id: str,
    operation: _OcrClaim,
    final_status: ReimbursementOcrStatus,
    payload: dict[str, object],
    request_id: str | None = None,
) -> DraftFileMutationResult:
    try:
        return _finish_ocr(
            session_factory=session_factory,
            actor=actor,
            draft_id=draft_id,
            file_id=file_id,
            operation_revision=operation.operation_revision,
            marker=operation.marker,
            final_status=final_status,
            payload=payload,
            pipeline_input_json=operation.pipeline_input_json,
            request_id=request_id,
        )
    except ApiError as exc:
        _mark_ocr_interrupted(
            session_factory=session_factory,
            actor=actor,
            draft_id=draft_id,
            file_id=file_id,
            marker=operation.marker,
            request_id=request_id,
            error=exc,
            previous=operation.source,
        )
        raise


def _require_active_file(
    database: Session,
    *,
    draft_id: str,
    file_id: str,
) -> ReimbursementDraftFile:
    file = database.scalar(
        select(ReimbursementDraftFile).where(
            ReimbursementDraftFile.id == file_id,
            ReimbursementDraftFile.draft_id == draft_id,
            ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
        )
    )
    if file is None:
        raise _file_not_found_error()
    return file


def _pipeline_input_hash(input_json: str) -> str:
    return sha256(input_json.encode("utf-8")).hexdigest()


def _input_references_file(input_json: str, file_id: str) -> bool:
    value = ReimbursementDraftInput.model_validate_json(input_json)
    return file_id in value.dismissed_ocr_file_ids or file_id in expense_attachment_ids(value.items)


def _pipeline_not_allowed_error() -> ApiError:
    return ApiError(
        "REIMBURSEMENT_FILE_PIPELINE_NOT_ALLOWED",
        "仅本批新上传且未关联费用的材料可并行初次识别，请刷新后使用重新识别",
        409,
    )


def _admit_pipeline_ocr(
    database: Session,
    *,
    draft: ReimbursementDraft,
    file: ReimbursementDraftFile,
    actor: DraftActor,
    expected_revision: int,
) -> str:
    payload = json.loads(file.ocr_result_json) if file.ocr_result_json else {}
    classification = material_classification(file.ocr_result_json)
    if (
        file.ocr_status != ReimbursementOcrStatus.NOT_REQUESTED.value
        or file.processing_role != ReimbursementDraftFileRole.ATTACHMENT_ONLY.value
        or file.attachment_kind != ReimbursementAttachmentKind.OTHER.value
        or not classification
        or classification.get("status") != "pending"
        or not isinstance(payload, dict)
        or _input_references_file(draft.input_json, file.id)
    ):
        raise _pipeline_not_allowed_error()
    # Only this narrow initial-file path accepts an older client revision:
    # later uploads may advance it, but neither OCR admission nor completion
    # may change or consume an edited form. The upload's persisted hash proves
    # that the exact input is still unchanged; ordinary OCR keeps strict CAS.
    if expected_revision > draft.revision or payload.get(
        _PIPELINE_INPUT_HASH_KEY
    ) != _pipeline_input_hash(draft.input_json):
        raise file_revision_conflict_error()
    _guard_ocr_draft(
        database,
        draft=draft,
        actor=actor,
        expected_revision=expected_revision,
        pipeline_input_json=draft.input_json,
    )
    return draft.input_json


def _guard_ocr_draft(
    database: Session,
    *,
    draft: ReimbursementDraft,
    actor: DraftActor,
    expected_revision: int,
    pipeline_input_json: str | None,
) -> None:
    # Claim a write lock before reading the file marker or changing classification.
    # Ordinary retries require the exact revision; only initial pipeline OCR may
    # accept upload-only revision changes while the saved input is unchanged.
    # No transaction is held during OCR and completion spends no extra revision.
    now = utc_now()
    guarded = database.execute(
        update(ReimbursementDraft)
        .where(
            ReimbursementDraft.id == draft.id,
            ReimbursementDraft.corp_id == actor.corp_id,
            ReimbursementDraft.owner_user_id == actor.user_id,
            ReimbursementDraft.operator_user_id == actor.operator_user_id,
            ReimbursementDraft.revision == expected_revision
            if pipeline_input_json is None
            else ReimbursementDraft.input_json == pipeline_input_json,
            ReimbursementDraft.status.in_(
                (ReimbursementDraftStatus.DRAFT.value, ReimbursementDraftStatus.REVIEW_READY.value)
            ),
            ReimbursementDraft.locked_at.is_(None),
            ReimbursementDraft.recovery_pending.is_(False),
            ReimbursementDraft.workspace_retired.is_(False),
            ReimbursementDraft.expires_at > now,
        )
        .values(revision=ReimbursementDraft.revision)
        .execution_options(synchronize_session=False)
    )
    if guarded.rowcount != 1:
        raise file_revision_conflict_error()
    # The guarded pipeline operation deliberately allows a concurrently
    # reserved upload to advance the global revision. Read the locked row's
    # latest value instead of returning the pre-UPDATE ORM snapshot.
    database.refresh(draft)
    actor.require_current_access(database)


def _snapshot(file: ReimbursementDraftFile) -> DraftFileSnapshot:
    if file.size_bytes is None or file.sha256 is None:
        raise ApiError(
            "REIMBURSEMENT_FILE_INVALID",
            "票据文件状态异常，请重新上传",
            409,
        )
    return DraftFileSnapshot(
        id=file.id,
        draft_id=file.draft_id,
        original_name=file.original_name,
        extension=file.extension,
        media_type=file.media_type,
        processing_role=file.processing_role,
        sort_order=file.sort_order,
        file_status=file.file_status,
        storage_key=file.storage_key,
        size_bytes=file.size_bytes,
        sha256=file.sha256,
        ocr_status=file.ocr_status,
        ocr_result_json=file.ocr_result_json,
        updated_at=file.updated_at,
        attachment_kind=file.attachment_kind,
        upload_operation_id=file.upload_operation_id,
    )


def _require_revision(draft: ReimbursementDraft, expected_revision: int) -> None:
    if draft.revision != expected_revision:
        raise file_revision_conflict_error()


def _file_not_found_error() -> ApiError:
    return ApiError(
        "REIMBURSEMENT_FILE_NOT_FOUND",
        "票据文件不存在",
        404,
    )


def map_reimbursement_storage_error(exc: Exception) -> ApiError:
    if isinstance(exc, StagingRecoveryBusy):
        return ApiError("UPLOAD_BUSY", "报销材料正在清理，请稍后重试", 429)
    if isinstance(exc, ReimbursementQuotaExceeded):
        return ApiError(
            "REIMBURSEMENT_STORAGE_FULL",
            "报销文件空间暂无足够容量，请删除无用文件后重试",
            503,
        )
    if isinstance(exc, ReimbursementReservationConflict):
        return file_revision_conflict_error()
    if isinstance(exc, StagingLimitExceeded):
        return ApiError("FILE_TOO_LARGE", "单个文件超过大小限制", 413)
    if isinstance(
        exc,
        (
            StagingIntegrityError,
            StagingLayoutError,
            StagingObjectExists,
            StagingObjectNotFound,
        ),
    ):
        return ApiError(
            "REIMBURSEMENT_STORAGE_ERROR",
            "票据文件保存失败，请重试",
            500,
        )
    return ApiError("INTERNAL_ERROR", "服务暂时不可用", 500)
