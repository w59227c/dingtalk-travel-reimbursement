"""Apply OCR evidence and enforce the same file references from editing through OA creation."""

from __future__ import annotations

import json
from collections.abc import Iterable
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import ApiError
from app.domain.categories import ExpenseCategory
from app.domain.material_classification import material_classification
from app.domain.reimbursement_proofs import (
    has_non_rail_evidence,
    payment_proof_category,
    payment_proof_required,
)
from app.models.reimbursement import (
    ReimbursementDraftFile,
    ReimbursementDraftFileRole,
    ReimbursementDraftFileStatus,
    ReimbursementOcrStatus,
)
from app.schemas.reimbursements import (
    ReimbursementDraftExpenseItemInput,
    ReimbursementDraftInput,
)
from app.services.materials.reimbursement_file_errors import (
    attachment_read_error,
    draft_not_ready_error,
)
from app.services.materials.reimbursement_staging import (
    ReimbursementStaging,
    ReimbursementStagingError,
)

# Manual receipts share the "other" role with independently submitted material.
_ATTACHMENT_KINDS = {
    "itinerary_file_ids": "itinerary",
    "payment_proof_file_ids": "payment_proof",
    "hotel_bill_file_ids": "hotel_bill",
    "receipt_attachment_file_ids": "other",
    "waybill_file_ids": "waybill",
}


@dataclass(frozen=True, slots=True)
class DraftOriginal:
    file_id: str
    storage_key: str
    size_bytes: int
    sha256: str


def draft_originals(files: Iterable[ReimbursementDraftFile]) -> tuple[DraftOriginal, ...]:
    """Detach the ordered identities and digests before reading files outside a transaction."""
    originals = []
    for file in files:
        if file.size_bytes is None or file.sha256 is None:
            raise draft_not_ready_error("附件信息不完整，请重新上传")
        originals.append(DraftOriginal(file.id, file.storage_key, file.size_bytes, file.sha256))
    return tuple(originals)


def active_draft_originals(database: Session, draft_id: str) -> tuple[DraftOriginal, ...]:
    return draft_originals(_active_files_by_id(database, draft_id).values())


def verify_draft_originals(
    staging: ReimbursementStaging, originals: tuple[DraftOriginal, ...],
) -> None:
    try:
        for original in originals:
            with staging.open_verified(
                original.storage_key,
                expected_size=original.size_bytes,
                expected_sha256=original.sha256,
            ):
                pass
    except (OSError, ReimbursementStagingError) as exc:
        raise attachment_read_error(exc, context="draft") from None


def require_no_file_references(draft_input: ReimbursementDraftInput) -> None:
    """A new draft cannot inherit files belonging to another record."""
    if _draft_file_reference_ids(draft_input) or any(
        getattr(item, field) for item in draft_input.items for field in _ATTACHMENT_KINDS
    ):
        raise _invalid_file_reference_error()


def detach_file_references(
    draft_input: ReimbursementDraftInput, file_ids: set[str]
) -> ReimbursementDraftInput:
    """Remove source rows and proof links while retaining unrelated edits."""
    remaining_items = [
        item.model_copy(
            update={
                field: [value for value in getattr(item, field) if value not in file_ids]
                for field in _ATTACHMENT_KINDS
            }
        )
        for item in draft_input.items
        if item.source_file_id not in file_ids
    ]
    remaining_dismissed = [
        value for value in draft_input.dismissed_ocr_file_ids if value not in file_ids
    ]
    if remaining_items == draft_input.items and len(remaining_dismissed) == len(
        draft_input.dismissed_ocr_file_ids
    ):
        return draft_input
    return draft_input.model_copy(
        update={
            "items": remaining_items,
            "dismissed_ocr_file_ids": remaining_dismissed,
        }
    )


def validate_draft_file_references(
    database: Session,
    *,
    draft_id: str,
    draft_input: ReimbursementDraftInput,
    require_terminal_disposition: bool = False,
    require_submission_proofs: bool = False,
    require_linked_support_files: bool = True,
    require_active_file: bool = False,
) -> tuple[ReimbursementDraftFile, ...]:
    """Return only active files in upload order from the same read used for validation."""

    reference_ids = _draft_file_reference_ids(draft_input)
    all_files = database.scalars(
        select(ReimbursementDraftFile)
        .where(ReimbursementDraftFile.draft_id == draft_id)
        .order_by(ReimbursementDraftFile.sort_order, ReimbursementDraftFile.id)
    ).all()
    files = tuple(
        file for file in all_files if file.file_status == ReimbursementDraftFileStatus.ACTIVE.value
    )
    if require_active_file and not files:
        raise draft_not_ready_error("请先上传至少一个有效附件")
    if require_terminal_disposition and any(
        file.file_status
        in {
            ReimbursementDraftFileStatus.RESERVED.value,
            ReimbursementDraftFileStatus.WRITING.value,
            ReimbursementDraftFileStatus.DELETING.value,
        }
        or (
            file.file_status == ReimbursementDraftFileStatus.ACTIVE.value
            and (
                file.ocr_status == ReimbursementOcrStatus.RUNNING.value
                or (
                    file.processing_role == ReimbursementDraftFileRole.EXPENSE_SOURCE.value
                    and file.ocr_status == ReimbursementOcrStatus.NOT_REQUESTED.value
                )
            )
        )
        for file in all_files
    ):
        raise draft_not_ready_error("票据尚未识别，或附件仍在上传、删除、识别中")
    files_by_id = {item.id: item for item in files}
    if require_submission_proofs or require_terminal_disposition:
        for file in files:
            classification = material_classification(file.ocr_result_json)
            if classification and (
                classification.get("status") not in {"classified", "confirmed"}
                or file.ocr_status == ReimbursementOcrStatus.RUNNING.value
            ):
                raise draft_not_ready_error("请等待材料识别完成，并确认所有待确认材料的用途")
    if any(
        file_id not in files_by_id
        or files_by_id[file_id].processing_role != ReimbursementDraftFileRole.EXPENSE_SOURCE.value
        for file_id in reference_ids
    ):
        raise _invalid_file_reference_error()

    receipt_attachment_ids: set[str] = set()
    for item in draft_input.items:
        if receipt_attachment_ids.intersection(item.receipt_attachment_file_ids):
            raise _invalid_file_reference_error()
        receipt_attachment_ids.update(item.receipt_attachment_file_ids)
        for field, kind in _ATTACHMENT_KINDS.items():
            proof_ids = getattr(item, field)
            if any(
                file_id not in files_by_id
                or files_by_id[file_id].processing_role
                != ReimbursementDraftFileRole.ATTACHMENT_ONLY.value
                or files_by_id[file_id].attachment_kind != kind
                for file_id in proof_ids
            ):
                raise _invalid_file_reference_error()
    if require_submission_proofs:
        _validate_submission_evidence(draft_input, files_by_id)
    if require_linked_support_files and (require_terminal_disposition or require_submission_proofs):
        _validate_linked_support_files(draft_input, files_by_id)

    if not require_terminal_disposition:
        return files
    terminal_ids = {
        item.id
        for item in files
        if item.processing_role == ReimbursementDraftFileRole.EXPENSE_SOURCE.value
        and item.ocr_status
        in {
            ReimbursementOcrStatus.COMPLETE.value,
            ReimbursementOcrStatus.FAILED.value,
        }
    }
    if not terminal_ids.issubset(reference_ids):
        raise draft_not_ready_error("请确认每张已识别票据的费用明细，或明确忽略识别结果")
    return files


def require_preview_support_links(
    database: Session, *, draft_id: str, draft_input: ReimbursementDraftInput,
) -> None:
    """Check existing support links before issuing a preview ticket or rendering a draft."""
    _validate_linked_support_files(draft_input, _active_files_by_id(database, draft_id))


def _validate_linked_support_files(
    draft_input: ReimbursementDraftInput,
    active_files: dict[str, ReimbursementDraftFile],
) -> None:
    for kind, field, label in (
        ("itinerary", "itinerary_file_ids", "行程单"),
        ("payment_proof", "payment_proof_file_ids", "付款凭证"),
        ("hotel_bill", "hotel_bill_file_ids", "住宿明细"),
    ):
        linked = {file_id for item in draft_input.items for file_id in getattr(item, field)}
        if any(
            file.processing_role == ReimbursementDraftFileRole.ATTACHMENT_ONLY.value
            and file.attachment_kind == kind
            and file.id not in linked
            for file in active_files.values()
        ):
            raise draft_not_ready_error(
                f"还有未关联费用的{label}，请关联费用、修改用途或删除后再预览和提交"
            )

    waybill_ids = {
        file.id for file in active_files.values()
        if file.processing_role == ReimbursementDraftFileRole.ATTACHMENT_ONLY.value
        and file.attachment_kind == "waybill"
    }
    if not waybill_ids:
        return
    linked_waybills: set[str] = set()
    for item in draft_input.items:
        attached = waybill_ids.intersection(item.waybill_file_ids)
        if not attached:
            continue
        source = active_files.get(item.source_file_id or "")
        has_invoice = bool(
            source and source.processing_role == ReimbursementDraftFileRole.EXPENSE_SOURCE.value
        ) or any(
            file.processing_role == ReimbursementDraftFileRole.ATTACHMENT_ONLY.value
            and file.attachment_kind == "other"
            for file_id in item.receipt_attachment_file_ids
            if (file := active_files.get(file_id)) is not None
        )
        courier = item.category == ExpenseCategory.EXPRESS or (
            item.category == ExpenseCategory.EMPLOYEE_WELFARE and item.welfare_type == "express"
        )
        if not courier or not has_invoice:
            raise draft_not_ready_error("运单明细须关联到已附对应发票的快递费用")
        linked_waybills.update(attached)
    if waybill_ids - linked_waybills:
        raise draft_not_ready_error("还有未关联费用的运单明细，请关联到已附对应发票的快递费用")


def _validate_submission_evidence(
    draft_input: ReimbursementDraftInput,
    files_by_id: dict[str, ReimbursementDraftFile],
) -> None:
    for item in draft_input.items:
        evidence = _file_ocr_evidence(files_by_id.get(item.source_file_id or ""))
        if item.category is ExpenseCategory.LODGING and not item.hotel_bill_file_ids:
            raise draft_not_ready_error("住宿费用必须上传并关联住宿明细")
        if (
            payment_proof_required(
                amount=item.amount,
                category=payment_proof_category(
                    item.category, item.subject_value, item.transport_type
                ),
                receipt_count=1 if item.source_file_id else item.receipt_count,
                source_category=evidence.get("categoryId"),
            )
            and not item.payment_proof_file_ids
        ):
            raise draft_not_ready_error("单张票据金额超过500元，请上传并关联付款凭证")
        requires_itinerary = item.requires_itinerary or item.transport_type == "ride_hailing"
        if requires_itinerary and not item.itinerary_file_ids:
            raise draft_not_ready_error("网约车费用缺少对应行程单，请上传并关联后提交")


def _evidence_requires_cny_confirmation(evidence: dict[str, object]) -> bool:
    warnings = evidence.get("warnings")
    return evidence.get("type") == "foreign_receipt" or (
        isinstance(warnings, list) and "FOREIGN_CURRENCY_REQUIRES_CNY_AMOUNT" in warnings
    )


def _authoritative_rail_type(
    item: ReimbursementDraftExpenseItemInput, evidence: dict[str, object]
) -> str:
    if (
        payment_proof_category(item.category, item.subject_value, item.transport_type)
        is not ExpenseCategory.RAIL_FARE
        or has_non_rail_evidence(evidence.get("categoryId"))
    ):
        return "unknown"
    observed = evidence.get("railType")
    if observed in {"high_speed", "emu", "regular"}:
        if item.rail_type == "high_speed" and observed != "high_speed":
            return str(observed)
        return item.rail_type if item.rail_type != "unknown" else str(observed)
    return item.rail_type


def _file_ocr_evidence(file: ReimbursementDraftFile | None) -> dict[str, object]:
    if file is None:
        return {}
    try:
        value = json.loads(file.ocr_result_json or "null")
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _original_details_were_edited(
    item: ReimbursementDraftExpenseItemInput,
    evidence: dict[str, object],
) -> bool:
    """Preserve corrected values from drafts written before the edit marker existed."""
    if "original_details_edited" in item.model_fields_set:
        return item.original_details_edited
    if item.original_currency is None and item.original_amount is None:
        return False
    evidence_currency = evidence.get("originalCurrency")
    if item.original_currency != (
        evidence_currency if isinstance(evidence_currency, str) else None
    ):
        return True
    evidence_amount = evidence.get("originalAmount")
    try:
        normalized_evidence_amount = (
            Decimal(str(evidence_amount)) if evidence_amount is not None else None
        )
    except (InvalidOperation, ValueError):
        return True
    return item.original_amount != normalized_evidence_amount


def _active_files_by_id(database: Session, draft_id: str) -> dict[str, ReimbursementDraftFile]:
    files = database.scalars(
        select(ReimbursementDraftFile).where(
            ReimbursementDraftFile.draft_id == draft_id,
            ReimbursementDraftFile.file_status == ReimbursementDraftFileStatus.ACTIVE.value,
        ).order_by(ReimbursementDraftFile.sort_order, ReimbursementDraftFile.id)
    )
    return {file.id: file for file in files}


def apply_ocr_evidence(
    database: Session,
    *,
    draft_id: str,
    draft_input: ReimbursementDraftInput,
) -> ReimbursementDraftInput:
    by_id = _active_files_by_id(database, draft_id)
    items = []
    for item in draft_input.items:
        evidence = _file_ocr_evidence(by_id.get(item.source_file_id or ""))
        values = item.model_dump(mode="json", by_alias=True)
        if (
            not item.subject_value
            and item.category == ExpenseCategory.EMPLOYEE_WELFARE
            and item.welfare_type is None
            and "WELFARE_TYPE_NEEDS_CONFIRMATION" in (evidence.get("warnings") or [])
        ):
            values["welfareType"] = "express"
        original_details_edited = _original_details_were_edited(item, evidence)
        if original_details_edited:
            values["originalDetailsEdited"] = True
        if item.source_file_id is not None:
            values["receiptCount"] = 1
        values["railType"] = _authoritative_rail_type(item, evidence)
        currency = evidence.get("originalCurrency")
        if _evidence_requires_cny_confirmation(evidence):
            values["requiresCnyConfirmation"] = True
        if isinstance(currency, str) and currency != "CNY":
            values["requiresCnyConfirmation"] = True
            if not original_details_edited:
                values["originalCurrency"] = currency
                if evidence.get("originalAmount") is not None:
                    values["originalAmount"] = evidence["originalAmount"]
        items.append(ReimbursementDraftExpenseItemInput.model_validate(values))
    return draft_input.model_copy(update={"items": items})


def _draft_file_reference_ids(draft_input: ReimbursementDraftInput) -> set[str]:
    return {
        *(item.source_file_id for item in draft_input.items if item.source_file_id is not None),
        *draft_input.dismissed_ocr_file_ids,
    }


def _invalid_file_reference_error() -> ApiError:
    return ApiError(
        "REIMBURSEMENT_DRAFT_FILE_REFERENCE_INVALID",
        "费用明细引用的票据文件无效，请刷新后重试",
        422,
    )
