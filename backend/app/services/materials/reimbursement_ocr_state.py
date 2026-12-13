from __future__ import annotations

import json
from datetime import datetime, timedelta

from sqlalchemy import event, select, update
from sqlalchemy.orm import Session, SessionTransaction, sessionmaker

from app.core.request_diagnostics import RequestDiagnostics
from app.core.request_id import is_request_id
from app.domain.categories import CATEGORY_BY_ID, ExpenseCategory
from app.domain.material_classification import (
    MATERIAL_CLASSIFICATION_KEY,
    MATERIAL_EDITS_KEY,
    PENDING_CLASSIFICATION_STATUSES,
    failed_material_classification,
    material_classification,
    material_edits,
)
from app.models.reimbursement import (
    ReimbursementAttachmentKind,
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementDraftFileRole,
    ReimbursementDraftFileStatus,
    ReimbursementOcrStatus,
    utc_now,
)
from app.services.materials.ocr_service import failed_expense_payload, failed_itinerary_payload

OCR_STALE_GRACE_SECONDS = 30
OCR_RUNNING_REQUEST_ID_KEY = "requestId"
RETAINED_RECEIPT_KEY = "_retainedReceipt"
_RECOVERED_OCR_REQUESTS = "recovered_ocr_requests"


def install_ocr_recovery_diagnostics(
    factory: sessionmaker[Session], diagnostics: RequestDiagnostics,
) -> None:
    @event.listens_for(factory, "after_commit")
    def record_recovered_requests(database: Session) -> None:
        if database.in_nested_transaction():
            return
        for corp_id, employee_id, request_id in database.info.pop(_RECOVERED_OCR_REQUESTS, ()):
            diagnostics.enqueue(
                corp_id, request_id,
                {"kind": "ocr", "operation": "ocr_recovery", "errorCode": "OCR_INTERRUPTED"},
                employee_id=employee_id,
            )

    @event.listens_for(factory, "after_transaction_end")
    def discard_uncommitted_requests(database: Session, transaction: SessionTransaction) -> None:
        if transaction.parent is None:
            database.info.pop(_RECOVERED_OCR_REQUESTS, None)


def running_ocr_request_id(marker: str | None) -> str | None:
    try:
        payload = json.loads(marker) if marker else None
    except (TypeError, ValueError):
        return None
    value = payload.get(OCR_RUNNING_REQUEST_ID_KEY) if isinstance(payload, dict) else None
    return value if isinstance(value, str) and is_request_id(value) else None


def retained_receipt_category(
    file: ReimbursementDraftFile, *, next_role: str | None = None,
) -> dict[str, object]:
    """Keep receipt evidence private while the same original is used as an attachment."""
    try:
        payload = json.loads(file.ocr_result_json or "null")
    except (TypeError, ValueError):
        return {}
    if not isinstance(payload, dict) or payload.get("fileId", file.id) != file.id:
        return {}
    if file.processing_role != ReimbursementDraftFileRole.EXPENSE_SOURCE.value:
        payload = payload.get(RETAINED_RECEIPT_KEY)
        if not isinstance(payload, dict):
            return {}
    try:
        category = ExpenseCategory(payload.get("categoryId"))
    except (TypeError, ValueError):
        return {}
    if category is ExpenseCategory.OTHER:
        return {}
    # Keep neither a previous amount nor a successful status on the new attempt.
    evidence = {
        "categoryId": category.value,
        "categoryName": CATEGORY_BY_ID[category].name,
        **{
            key: payload[key]
            for key in ("type", "transportType", "railType", "welfareType")
            if isinstance(payload.get(key), str)
        },
    }
    if (next_role or file.processing_role) == ReimbursementDraftFileRole.ATTACHMENT_ONLY.value:
        return {RETAINED_RECEIPT_KEY: evidence}
    return evidence


def ocr_is_actively_running(
    file: ReimbursementDraftFile,
    *,
    ocr_timeout_seconds: int,
    now: datetime | None = None,
) -> bool:
    """Return whether a RUNNING marker can still belong to a live OCR worker."""
    if file.ocr_status != ReimbursementOcrStatus.RUNNING.value:
        return False
    running_cutoff = (now or utc_now()) - timedelta(
        seconds=ocr_timeout_seconds + OCR_STALE_GRACE_SECONDS
    )
    return file.updated_at > running_cutoff


def recover_stale_running_ocr(
    database: Session,
    *,
    draft_id: str,
    ocr_timeout_seconds: int,
    now: datetime | None = None,
) -> int:
    """Stage failed results for OCR workers that cannot still be alive.

    Callers must authorize access to the draft before invoking this recovery.
    The caller owns the transaction and decides whether the recovery belongs to
    the surrounding write. Read-only endpoints must not call this function.
    """
    running_cutoff = (now or utc_now()) - timedelta(
        seconds=ocr_timeout_seconds + OCR_STALE_GRACE_SECONDS
    )
    stale_files = database.execute(
        select(
            ReimbursementDraftFile,
            ReimbursementDraft.corp_id,
            ReimbursementDraft.owner_user_id,
            ReimbursementDraft.operator_user_id,
        )
        .join(ReimbursementDraft, ReimbursementDraft.id == ReimbursementDraftFile.draft_id)
        .where(
            ReimbursementDraftFile.draft_id == draft_id,
            ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
            ReimbursementDraftFile.ocr_status == ReimbursementOcrStatus.RUNNING.value,
            ReimbursementDraftFile.updated_at <= running_cutoff,
        )
    ).all()
    recovered = 0
    for file, corp_id, owner_id, operator_id in stale_files:
        marker = file.ocr_result_json
        request_id = running_ocr_request_id(marker)
        payload = interrupted_ocr_payload(
            file,
            marker=marker,
            code="OCR_INTERRUPTED",
            message="材料识别因服务中断未完成，请重新识别或手动处理",
            request_id=request_id,
        )
        result = database.execute(
            update(ReimbursementDraftFile)
            .where(
                ReimbursementDraftFile.id == file.id,
                ReimbursementDraftFile.draft_id == draft_id,
                ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
                ReimbursementDraftFile.ocr_status == ReimbursementOcrStatus.RUNNING.value,
                ReimbursementDraftFile.ocr_result_json == marker,
                ReimbursementDraftFile.updated_at <= running_cutoff,
            )
            .values(
                ocr_status=ReimbursementOcrStatus.FAILED.value,
                ocr_result_json=json.dumps(
                    payload,
                    ensure_ascii=False,
                    separators=(",", ":"),
                    sort_keys=True,
                ),
            )
            .execution_options(synchronize_session=False)
        )
        if result.rowcount == 1:
            recovered += 1
            if request_id:
                database.info.setdefault(_RECOVERED_OCR_REQUESTS, []).append(
                    (corp_id, operator_id or owner_id, request_id)
                )
    if recovered:
        database.expire_all()
    return recovered


def failed_ocr_result(
    file_id: str, attachment_kind: str, code: str, message: str,
) -> dict[str, object]:
    if attachment_kind == ReimbursementAttachmentKind.ITINERARY.value:
        return failed_itinerary_payload(file_id, code, message)
    if attachment_kind == ReimbursementAttachmentKind.HOTEL_BILL.value:
        return {
            "status": "failed",
            "kind": "hotel_bill",
            "warnings": ["HOTEL_BILL_INCOMPLETE", "HOTEL_BILL_REVIEW_REQUIRED"],
            "error": {"code": code, "message": message},
            "hotelBillDetails": {
                "warnings": ["HOTEL_BILL_INCOMPLETE", "HOTEL_BILL_REVIEW_REQUIRED"]
            },
        }
    if attachment_kind == ReimbursementAttachmentKind.WAYBILL.value:
        return {
            "status": "failed",
            "kind": "waybill",
            "error": {"code": code, "message": message},
        }
    return failed_expense_payload(file_id, code, message)


def interrupted_ocr_payload(
    file: ReimbursementDraftFile,
    *,
    marker: str | None,
    code: str,
    message: str,
    request_id: str | None = None,
) -> dict[str, object]:
    """Build one consistent terminal payload for interrupted durable OCR."""

    classification = material_classification(marker)
    edits = material_edits(marker)
    if classification and classification.get("status") in PENDING_CLASSIFICATION_STATUSES:
        return {
            **retained_receipt_category(file),
            MATERIAL_CLASSIFICATION_KEY: failed_material_classification(
                classification,
                code=code,
                message=message,
                request_id=request_id,
            )
        }
    kind = file.attachment_kind
    if classification is not None and classification.get("kind") in {
        "itinerary",
        "payment_proof",
        "hotel_bill",
        "waybill",
    }:
        kind = str(classification["kind"])
    payload = failed_ocr_result(file.id, kind, code, message)
    payload.update(retained_receipt_category(file))
    error = payload.get("error")
    if request_id and isinstance(error, dict):
        error["requestId"] = request_id
    if classification:
        payload[MATERIAL_CLASSIFICATION_KEY] = classification
    if edits is not None:
        payload[MATERIAL_EDITS_KEY] = edits
    return payload
