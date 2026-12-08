from __future__ import annotations

import json

MATERIAL_CLASSIFICATION_KEY = "_materialClassification"
MATERIAL_EDITS_KEY = "_materialEdits"
SINGLE_PAGE_INVOICE_REASON = "此 PDF 有多页，请上传单页发票原件。"
MULTIPLE_INVOICES_REASON = "此文件包含多张发票，请将每张发票单独上传。"
INCOMPLETE_MATERIAL_READ_REASON = "材料未完整识别，请确认用途或拆分后重传"
_LEGACY_MULTI_PAGE_REASON = "多页或混合票据请拆分为单张发票，或确认作为证明材料"
PENDING_CLASSIFICATION_STATUSES = frozenset({"pending", "needs_confirmation"})
HOTEL_DATE_FIELDS = ("checkIn", "checkOut")
ITINERARY_DATE_FIELDS = ("startDate", "endDate")


def material_dates_reversed(details: dict[str, object], fields: tuple[str, str]) -> bool:
    start, end = (details.get(field) for field in fields)
    return isinstance(start, str) and isinstance(end, str) and end < start


def omit_conflicting_ocr_dates(
    recognized: dict[str, object], edits: dict[str, object], fields: tuple[str, str],
) -> dict[str, object]:
    if not material_dates_reversed({**recognized, **edits}, fields):
        return recognized
    # Preserve manual edits and suppress the conflicting hints in the readback.
    return {**recognized, **{field: None for field in fields if field not in edits}}


def failed_material_classification(
    classification: dict[str, object],
    *,
    code: str,
    message: str,
    request_id: str | None = None,
) -> dict[str, object]:
    """Keep a failed automatic classification actionable without making it an expense."""

    return {
        **classification,
        "status": "needs_confirmation",
        "kind": "unknown",
        "reason": message,
        "error": {
            "code": code,
            "message": message,
            **({"requestId": request_id} if request_id else {}),
        },
    }


def _metadata(raw_json: str | None) -> dict[str, object]:
    if not raw_json:
        return {}
    try:
        payload = json.loads(raw_json)
    except (TypeError, ValueError):
        return {}
    return payload if isinstance(payload, dict) else {}


def material_edits(raw_json: str | None) -> dict[str, object] | None:
    value = _metadata(raw_json).get(MATERIAL_EDITS_KEY)
    return value if isinstance(value, dict) else None


def material_classification(raw_json: str | None) -> dict[str, object] | None:
    payload = _metadata(raw_json)
    if MATERIAL_CLASSIFICATION_KEY not in payload:
        return None
    value = payload[MATERIAL_CLASSIFICATION_KEY]
    if not isinstance(value, dict):
        return {
            "status": "needs_confirmation",
            "kind": "unknown",
            "reason": "请确认材料用途",
            "pageCount": None,
        }
    if value.get("status") == "needs_confirmation" and not value.get("error"):
        reason = value.get("reason")
        if reason == _LEGACY_MULTI_PAGE_REASON:
            reason = SINGLE_PAGE_INVOICE_REASON
        if reason in (SINGLE_PAGE_INVOICE_REASON, MULTIPLE_INVOICES_REASON):
            return {**value, "reason": reason, "reasonCode": "single_page_required"}
        if reason == INCOMPLETE_MATERIAL_READ_REASON:
            return {**value, "reasonCode": "incomplete_read"}
    return value
