from __future__ import annotations

import re
from collections.abc import Sequence
from unicodedata import normalize

from app.domain.categories import ExpenseCategory
from app.ocr.extractors import (
    AmountEvidence,
    average_confidence,
    extract_date,
    printed_amount_field,
)
from app.ocr.types import OcrLine, ParseContext, ParsedExpense

_TAXI_LABELS = ("实收金额", "应付金额", "合计金额", "金额", "实收")
# A blurred middle character in 附加费 must not turn the surcharge into a total.
_TAXI_AMOUNT_QUALIFIERS = r"(?:附.{0,2}费|燃油费|不含税)"
_TAXI_CHARGE_AMOUNT_LABEL = r"(?:总|合计)?金额"
_TAXI_OTHER_CHARGES = re.compile(
    rf"(?:单价|原额|余额|找零|{_TAXI_AMOUNT_QUALIFIERS})(?:{_TAXI_CHARGE_AMOUNT_LABEL})?"
)


def _meter_amount_lines(source: Sequence[OcrLine]) -> tuple[str, list[str]]:
    texts = []
    for line in source:
        text = re.sub(
            r"(?<=[\u4e00-\u9fff])[ \t]+(?=[\u4e00-\u9fff])", "", normalize("NFKC", line.text),
        ).strip()
        text = re.sub(r"(?<=\d)[ \t]*\.[ \t]*(?=\d)", ".", text)
        if (texts and re.fullmatch(_TAXI_AMOUNT_QUALIFIERS, texts[-1].rstrip(" :"))
            and re.match(_TAXI_CHARGE_AMOUNT_LABEL, text)):
            texts[-1] = texts[-1].rstrip(" :") + text
        else:
            texts.append(text)
    return "\n".join(texts), texts


def _preceding_meter_amounts(texts: list[str], label: str) -> AmountEvidence:
    # A tilted photo can put a currency-marked total before its label.
    values = []
    for index, text in enumerate(texts[1:], start=1):
        previous = texts[index - 1]
        if (
            text.rstrip(" :").endswith(label)
            and not _TAXI_OTHER_CHARGES.search(text)
            and re.match(r"^[+-]?[¥￥]?\s*\d", previous)
            and re.search(r"[元圆¥￥]", previous)
            and not (index > 1 and _TAXI_OTHER_CHARGES.search(texts[index - 2]))
        ):
            values.append(previous)
    return AmountEvidence.from_printed(values)


def _meter_total(source: Sequence[OcrLine]) -> AmountEvidence:
    text, texts = _meter_amount_lines(source)
    for label in _TAXI_LABELS:
        evidence = AmountEvidence.combine((
            printed_amount_field(text, label, end_labels=_TAXI_OTHER_CHARGES.pattern),
            _preceding_meter_amounts(texts, label),
        ))
        if evidence.has_candidates:
            return evidence
    return AmountEvidence.from_candidates(())


class PhysicalTaxiReceiptParser:
    def match(self, lines: list[OcrLine]) -> float:
        text = "".join("".join(line.text.split()) for line in lines)
        meter_signals = sum(label in text for label in ("车号", "工号", "里程", "等候", "单价"))
        if meter_signals >= 3 or (meter_signals >= 2 and "出租" in text):
            return 0.98
        return 0.0

    def parse(self, lines: list[OcrLine], context: ParseContext) -> ParsedExpense:
        # Prefer the paid amount within each reading, then compare the readings.
        amount = AmountEvidence.combine(
            _meter_total(source) for source in context.amount_layers or (lines,)
        ).amount
        # A cropped meter total can leave only the trailing zeros and unit.
        if amount == 0:
            amount = None
        parsed_date = extract_date(lines, context.reference_year, ("日期", "乘车日期"))
        warnings = []
        if amount is None:
            warnings.append("MISSING_AMOUNT")
        if parsed_date is None:
            warnings.append("MISSING_DATE")
        if average_confidence(lines) < 0.65:
            warnings.append("LOW_OCR_CONFIDENCE")
        return ParsedExpense(
            receipt_type="taxi_receipt",
            category=ExpenseCategory.LOCAL_TRANSPORT,
            date=parsed_date,
            description="出租车车费",
            amount=amount,
            confidence=min(average_confidence(lines), self.match(lines)),
            warnings=tuple(warnings),
            transport_type="taxi",
        )
