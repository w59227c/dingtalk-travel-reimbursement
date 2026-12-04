"""Optional manual-entry hints from payment evidence; never an expense parser."""

from __future__ import annotations

import re
from collections.abc import Sequence
from datetime import date
from decimal import Decimal
from typing import Literal

from app.domain.money import money_string
from app.ocr.extractors import extract_date, printed_amount_field
from app.ocr.itinerary import ItineraryPage
from app.ocr.types import OcrLine

_AMOUNT_LABELS = ("转账金额", "支付金额", "付款金额", "交易金额", "实付金额", "实付")
_BANK_AMOUNT_LABELS = ("结算金额",)
_BANK_POSTED_DATE_LABELS = ("记账时间", "记账日期")
_BANK_JOINED_TIMESTAMP = re.compile(
    r"\A(?P<date>20[0-9]{2}(?P<separator>[/.-])[0-9]{1,2}(?P=separator)[0-9]{2})"
    r"(?:[01][0-9]|2[0-3])[:：][0-5][0-9](?:[:：][0-5][0-9])?\Z"
)
_DATE_LABELS = (
    "交易时间",
    "付款时间",
    "支付时间",
    "转账时间",
    "业务日期",
    "付款日期",
    "支付日期",
    "交易日期",
)
_DESCRIPTION_LABELS = (
    "附言", "用途", "付款说明", "摘要", "商品说明", "商品名称", "备注", "交易描述",
)
_FIELD_LABELS = (
    *_AMOUNT_LABELS,
    *_BANK_AMOUNT_LABELS,
    *_BANK_POSTED_DATE_LABELS,
    *_DATE_LABELS,
    *_DESCRIPTION_LABELS,
    "收款",
    "付款",
    "币种",
    "交易渠道",
    "交易单号",
    "订单号",
    "余额",
    "卡号",
    "交易国家/地区",
)
_NON_EXPENDITURE = re.compile(
    r"退款|退回|退还|撤销|失败|已关闭|已取消|待支付|待付款|需支付|refund|failed|cancelled", re.I
)


def _labeled_values(texts: list[str], labels: tuple[str, ...]) -> list[str]:
    """Accept a label's own value or the immediately following OCR line only."""
    result = []
    for index, text in enumerate(texts):
        label = next((label for label in labels if text.startswith(label)), None)
        if label is None:
            continue
        value = text[len(label):].strip(" :：")
        if not value and index + 1 < len(texts):
            value = texts[index + 1]
            if any(value.startswith(other) for other in _FIELD_LABELS):
                continue
        if value:
            result.append(value)
    return result


def _payment_amount(texts: list[str], labels: tuple[str, ...]) -> Decimal | None:
    amount = printed_amount_field(
        "\n".join(texts),
        "^(?:" + "|".join(map(re.escape, labels)) + ")",
        end_labels="|".join(map(re.escape, _FIELD_LABELS)),
        label_is_evidence=True,
    ).amount
    return amount if amount is not None and amount > 0 else None


def _payment_dates(texts: list[str], reference_year: int, *, bank: bool = False) -> set[date]:
    # Bank screenshots can lose the space between a labeled date and clock time.
    # Only recover a whole timestamp and let the usual parser validate its date.
    if bank:
        texts = [_BANK_JOINED_TIMESTAMP.sub(r"\g<date>", text) for text in texts]
    return {
        value for text in texts
        if (value := extract_date([OcrLine(text, 1)], reference_year)) is not None
    }


def classify_bank_payment(
    pages: Sequence[ItineraryPage],
) -> Literal["posted", "unconfirmed"] | None:
    """Return None for other formats; conflicting bank evidence never falls back."""
    texts = [
        " ".join(line.text.split())
        for page in pages
        for line in page.lines
        if line.text.strip()
    ]
    text = "\n".join(texts)
    if not re.search(r"交易明细|交易详情", text) or not any(
        field in text for field in ("卡号", *_BANK_AMOUNT_LABELS, *_BANK_POSTED_DATE_LABELS)
    ):
        return None
    if len(pages) != 1:
        return "unconfirmed"
    if _NON_EXPENDITURE.search(text) or re.search(
        r"收入|贷方|存入|还款|预授权|待入账|未入账|待记账|未记账|待结算|未结算|处理中|冲正",
        text,
    ):
        return "unconfirmed"
    if not any(re.search(r"\d{4}", value) for value in _labeled_values(texts, ("卡号",))):
        return "unconfirmed"
    if not any("消费" in value for value in _labeled_values(texts, ("交易描述",))):
        return "unconfirmed"
    amount = _payment_amount(texts, _BANK_AMOUNT_LABELS)
    reference_year = date.today().year
    transaction_dates = _payment_dates(
        _labeled_values(texts, ("交易时间", "交易日期")), reference_year, bank=True,
    )
    posted_dates = _payment_dates(
        _labeled_values(texts, _BANK_POSTED_DATE_LABELS), reference_year, bank=True,
    )
    posted = (
        amount is not None and len(transaction_dates) == len(posted_dates) == 1
        and next(iter(transaction_dates)) <= next(iter(posted_dates))
    )
    return "posted" if posted else "unconfirmed"


def payment_proof_details(
    pages: Sequence[ItineraryPage], *, reference_year: int
) -> dict[str, str | None]:
    """Read a single positive payment amount when the payment status is clear."""
    empty: dict[str, str | None] = {
        "amount": None,
        "date": None,
        "description": None,
        "categoryId": None,
    }
    if len(pages) != 1:
        return empty
    texts = [" ".join(line.text.split()) for line in pages[0].lines if line.text.strip()]
    text = "\n".join(texts)
    amount = None
    bank_posted = classify_bank_payment(pages) == "posted"
    if not _NON_EXPENDITURE.search(text):
        amount_labels = (
            (*_AMOUNT_LABELS, *_BANK_AMOUNT_LABELS) if bank_posted else _AMOUNT_LABELS
        )
        amount = _payment_amount(texts, amount_labels)
    date_values = _labeled_values(texts, _DATE_LABELS)
    dates = _payment_dates(date_values or texts, reference_year, bank=bank_posted)
    descriptions = set(_labeled_values(texts, _DESCRIPTION_LABELS))
    return {
        "amount": money_string(amount) if amount is not None else None,
        "date": next(iter(dates)).isoformat() if len(dates) == 1 else None,
        "description": next(iter(descriptions))[:200] if len(descriptions) == 1 else None,
        # A transfer does not establish the business category. Ask the employee.
        "categoryId": None,
    }
