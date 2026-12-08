"""Conservative material routing; ambiguous content never becomes an expense."""

from __future__ import annotations

import re
from collections.abc import Sequence
from unicodedata import normalize

from app.domain.material_classification import MULTIPLE_INVOICES_REASON, SINGLE_PAGE_INVOICE_REASON
from app.ocr.document_evidence import extract_document_numbers
from app.ocr.itinerary import ItineraryPage
from app.ocr.payment_proofs import classify_bank_payment
from app.ocr.special_receipts import PhysicalTaxiReceiptParser
from app.ocr.types import OcrLine
from app.ocr.waybills import (
    is_standalone_waybill_title,
    is_waybill_shipment_line,
    is_waybill_statement,
)

_AIRLINE_TITLE = re.compile(r"航空运输电子客票行程单|航空运输电子客票|航空运输客票")
_PAYMENT_TITLE = re.compile(
    r"payment\s+(?:receipt|confirmation)|transaction\s+(?:receipt|details)|"
    r"(?:bank\s+)?transfer\s+(?:receipt|confirmation)",
)
_WAYBILL_INVOICE_HEADING = re.compile(r"[^\d:：()（）\n]{0,40}电子发票")
_WAYBILL_COMBINED_HEADING = re.compile(
    rf"{_WAYBILL_INVOICE_HEADING.pattern}\s*[-—–·|一]?\s*(?:运单明细|快递明细|寄件明细)"
)
MIXED_WAYBILL_REASON = "材料同时包含运单和票据，请拆分文件或确认用途"
MIXED_INVOICE_PROOF_REASON = "材料同时包含发票和证明信息，请确认用途"


def _has_legacy_railway_evidence(text: str) -> bool:
    compact = re.sub(r"\s+", "", text)
    return bool(
        re.search(r"铁路|火车票|高铁|二等座|一等座", compact)
        and (
            re.search(r"票价|车次", compact)
            or re.search(r"(?<![A-Za-z0-9])[GDCZTK]\d{1,5}(?![A-Za-z0-9])", text)
        )
    )


def _has_invoice_evidence(lines: Sequence[OcrLine]) -> bool:
    text = normalize("NFKC", "\n".join(line.text for line in lines))
    compact = re.sub(r"\s+", "", text)
    lower = text.lower()
    return (
        bool(
            re.search(
                r"电子发票|增值税.*发票|通用机打发票|出租车.*发票|价税合计|铁路电子客票|铁路.*客票",
                compact,
            )
        )
        or bool(_AIRLINE_TITLE.search(compact))
        # Stamps often hide 机打/出租车 in a paper receipt's title. Require both
        # invoice evidence and the existing meter-field signature, not 发票 alone.
        or (
            "发票" in compact
            and PhysicalTaxiReceiptParser().match(list(lines)) >= 0.9
        )
        or (
            not _PAYMENT_TITLE.search(lower)
            and bool(re.search(r"\b(?:guest\s+invoice|tax\s+invoice|invoice|receipt)\b", lower))
            and bool(re.search(r"\b(?:total|amount|paid|subtotal)\b", lower))
        )
    )


def _has_separate_receipt(page: ItineraryPage) -> bool:
    lines = [line for line in page.lines if line.text.strip()]
    # A waybill table can print its heading on two lines. Ignore the adjacent
    # title fragments, and still check the rest of the page for receipt evidence.
    receipt_lines = []
    for index, line in enumerate(lines):
        text = normalize("NFKC", line.text).strip()
        if re.match(r"^(?:备注|说明)\s*[:：]", text) or is_waybill_shipment_line(text):
            continue
        if _WAYBILL_COMBINED_HEADING.fullmatch(text):
            continue
        if (
            _WAYBILL_INVOICE_HEADING.fullmatch(text)
            and index + 1 < len(lines)
            and is_standalone_waybill_title(lines[index + 1].text)
        ):
            continue
        receipt_lines.append(line)
    text = normalize("NFKC", "\n".join(line.text for line in receipt_lines))
    return _has_legacy_railway_evidence(text) or _has_invoice_evidence(receipt_lines)


def classify_material(
    pages: Sequence[ItineraryPage],
    *,
    page_count: int,
    waybill_receipt_pages: Sequence[ItineraryPage] | None = None,
) -> tuple[str, str | None]:
    lines = [line for page in pages for line in page.lines]
    text = "\n".join(line.text for line in lines)
    compact = re.sub(r"\s+", "", text)
    lower = text.lower()
    airline = bool(_AIRLINE_TITLE.search(compact))
    payment_title = bool(_PAYMENT_TITLE.search(lower))
    # A generic 明细 label is also found on invoices and payment screens. Require
    # a lodging bill title and multiple independent stay/table field signatures.
    hotel_bill = (
        bool(
            re.search(
                r"住宿明细|账单明细|酒店账单|宾客账单|水单|hotel\s+bill|guest\s+folio|酒店|宾馆|hotel",
                lower,
            )
        )
        and bool(re.search(r"住客|宾客|客人|入住人|姓名|guest", lower))
        and bool(re.search(r"入住|抵店|到店|check[ -]?in|arrival", lower))
        and bool(re.search(r"退房|离店|check[ -]?out|departure", lower))
        and bool(re.search(r"房价|房费|单价|rate|room\s+charge", lower))
    )
    # The heading and transport/table structure must agree. A mention in an
    # invoice's note, or an airline ticket heading, is not a taxi itinerary.
    itinerary_title = bool(
        re.search(r"行程单|行程明细|出行记录|itinerary|trip\s+details|ride\s+history", lower)
    )
    route_table = bool(re.search(r"起点|上车|出发地|起始地|origin|pickup", lower)) and bool(
        re.search(r"终点|下车|到达地|目的地|destination|dropoff", lower)
    )
    ride_signal = bool(
        re.search(r"滴滴|高德|网约车|出租车|打车|快车|专车|出行|用车|ride|trip", lower)
    )
    itinerary = itinerary_title and route_table and ride_signal and not airline
    bank_payment = classify_bank_payment(pages)
    payment = (
        payment_title
        or bool(
            re.search(
                r"支付成功|付款成功|交易成功|转账成功|付款凭证|银行回单|电子回单|payment\s+successful|paid\s+successfully",
                lower,
            )
        )
    ) and bool(
        re.search(
            r"付款方|收款方|收款人|商户|交易单号|支付金额|付款金额|实付|交易金额|收款账户|payee|amount",
            lower,
        )
    )
    if bank_payment is not None:
        payment = bank_payment == "posted"
    if is_waybill_statement(pages):
        # The waybill heading can quote its invoice title. Check the other
        # lines in each reading layer for evidence of an actual source receipt.
        if itinerary or payment or airline or any(
            _has_separate_receipt(page) for page in (waybill_receipt_pages or pages)
        ):
            return "unknown", MIXED_WAYBILL_REASON
        return "waybill", None
    if _has_invoice_evidence(lines):
        if page_count != 1:
            invoice_numbers = set()
            for page in pages:
                if _has_invoice_evidence(page.lines):
                    numbers, _ = extract_document_numbers(page.lines)
                    if len(numbers) == 1:
                        invoice_numbers.add(numbers[0])
            reason = (
                MULTIPLE_INVOICES_REASON if len(invoice_numbers) > 1 else SINGLE_PAGE_INVOICE_REASON
            )
            return "unknown", reason
        if itinerary or payment:
            return "unknown", MIXED_INVOICE_PROOF_REASON
        return "expense", None
    if hotel_bill:
        # A bill can contain an amount due; it is never proof of successful payment.
        return "hotel_bill", None
    if itinerary and payment:
        return "unknown", "材料同时包含行程和付款信息，请确认用途"
    if itinerary:
        return "itinerary", None
    if payment:
        return "payment_proof", None
    # Legacy railway paper tickets do not necessarily contain the word 发票.
    if page_count == 1 and _has_legacy_railway_evidence(text):
        return "expense", None
    return "unknown", "未能确定材料用途，请选择发票、行程单、住宿明细、付款凭证、运单明细或其他材料"
