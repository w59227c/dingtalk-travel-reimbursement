"""Shared PDF sufficiency and complementary evidence rules for receipt parsing."""

from collections.abc import Sequence
from dataclasses import replace

from app.domain.categories import ExpenseCategory
from app.ocr.parsers import is_passenger_transport_text
from app.ocr.types import OcrLine, ParseContext, ParsedExpense


def needs_pdf_ocr_fallback(parsed: ParsedExpense, lines: list[OcrLine]) -> bool:
    if parsed.amount is None or parsed.date is None:
        return True
    if parsed.receipt_type == "train":
        return not parsed.description
    if parsed.receipt_type != "invoice":
        return False
    if not is_passenger_transport_text(" ".join(line.text for line in lines)):
        return False
    return (
        parsed.category is ExpenseCategory.OTHER
        or parsed.description is None
        or "INVOICE_DATE_USED_AS_OCCURRENCE" in parsed.warnings
    )


def merge_pdf_ocr_lines(
    pdf_text_lines: list[OcrLine], image_ocr_lines: list[OcrLine]
) -> list[OcrLine]:
    """Keep image row order while preserving fields only present in native text."""
    merged: list[OcrLine] = []
    seen: set[str] = set()
    for line in (*image_ocr_lines, *pdf_text_lines):
        if line.text not in seen:
            seen.add(line.text)
            merged.append(line)
    return merged


def with_pdf_amount_layers(
    context: ParseContext, native: Sequence[OcrLine], scanned: Sequence[OcrLine],
) -> ParseContext:
    """Retain each layer's amount labels and adjacent lines in their original order."""
    return replace(context, amount_layers=(tuple(native), tuple(scanned)))
