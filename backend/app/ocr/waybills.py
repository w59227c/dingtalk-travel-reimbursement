"""Extract structured evidence from a shipment statement, never an expense."""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date
from unicodedata import normalize

from app.domain.money import money_string
from app.ocr.extractors import AmountEvidence, printed_amount_field
from app.ocr.itinerary import ItineraryPage

_TITLE = re.compile(r"运单明细|快递明细|寄件明细")
_DATE = r"\d{4}[-/.]\d{1,2}[-/.]\d{1,2}"
_TIME = r"(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?"
_SHIPMENT = re.compile(
    rf"^\s*(?:\d{{1,5}}\s+)?(?P<number>[A-Z]{{0,8}}\d{{8,28}}?)\s*"
    rf"(?P<date>{_DATE})(?:\s+(?P<time>{_TIME}))?(?:\s+(?P<details>.*))?$",
    re.I,
)
_MAX_SHIPMENTS = 300


@dataclass(frozen=True, slots=True)
class _Shipment:
    fields: dict[str, str | None]
    freight: AmountEvidence


def _page_text(page: ItineraryPage) -> str:
    return normalize("NFKC", "\n".join(line.text for line in page.lines))


def is_standalone_waybill_title(text: str) -> bool:
    compact = re.sub(r"\s+", "", normalize("NFKC", text)).strip("-—–:·|")
    return bool(_TITLE.fullmatch(compact))

def is_waybill_shipment_line(text: str) -> bool:
    return bool(_SHIPMENT.fullmatch(normalize("NFKC", text)))



def is_waybill_statement(pages: Sequence[ItineraryPage]) -> bool:
    text = "\n".join(_page_text(page) for page in pages)
    compact = re.sub(r"\s+", "", text)
    return (
        bool(_TITLE.search(compact))
        and bool(re.search(r"运单号码|运单编号|运单号", compact))
        and bool(re.search(r"寄件时间|寄件日期|揽收时间", compact))
        and bool(re.search(r"运单金额|运费", compact))
        and bool(re.search(r"寄方|寄件地", compact))
        and bool(re.search(r"收方|收件地", compact))
    )


def _date_text(value: str) -> str | None:
    try:
        parts = [int(part) for part in re.split(r"[-/.]", value)]
        return date(*parts).isoformat()
    except ValueError:
        return None


def _shipments(text: str) -> list[_Shipment]:
    result: list[_Shipment] = []
    for line in normalize("NFKC", text).splitlines():
        match = _SHIPMENT.fullmatch(line)
        if not match:
            continue
        values = match.groupdict()
        details = (values["details"] or "").strip()
        # Split the parties before parsing the entire amount cell. A second
        # amount or an unreadable cell must not consume any of the party columns.
        columns = re.split(r"[ \t]{2,}", details, maxsplit=4)
        if len(columns) == 1:
            columns = details.split(maxsplit=4)
        row = {
            "number": values["number"],
            "date": _date_text(values["date"]),
            "time": values["time"],
        }
        if len(columns) >= 4:
            row.update(
                zip(
                    ("sender", "senderCity", "recipient", "recipientCity"),
                    (value[:200] for value in columns[:4]),
                    strict=True,
                )
            )
        result.append(_Shipment(row, AmountEvidence.from_printed(columns[4:5])))
        if len(result) == _MAX_SHIPMENTS:
            break
    return result


def waybill_details(pages: Sequence[ItineraryPage]) -> dict[str, object]:
    if not is_waybill_statement(pages):
        return {}
    text = "\n".join(_page_text(page) for page in pages)
    # Plain text usually preserves the labelled summary blocks. In a native
    # layout export, neighbouring number and date columns may touch.
    invoice = re.search(rf"开票(?:时间|日期)\s+发票号码\s+({_DATE})\s+(\d{{8,32}})\b", text)
    issued = re.search(rf"开票(?:时间|日期)\s*[:：]?\s*({_DATE})", text)
    invoice_number = re.search(r"发票号码\s*[:：]?\s*(\d{8,32})(?![\d/.-])", text)
    total = AmountEvidence.combine(
        printed_amount_field(_page_text(page), r"发票总金额[ \t]*(?:\(元\))?") for page in pages
    ).amount
    shipments: dict[str, dict[str, str | None]] = {}
    observed_amounts: dict[str, list[AmountEvidence]] = {}
    for page in pages:
        for reading in page_shipments(page):
            row = reading.fields
            number = str(row["number"]).upper()
            if number not in shipments:
                if len(shipments) == _MAX_SHIPMENTS:
                    continue
                shipments[number] = row
                observed_amounts[number] = []
            shipment = shipments[number]
            for field, value in row.items():
                if shipment.get(field) is None:
                    shipment[field] = value
            observed_amounts[number].append(reading.freight)
    for number, shipment in shipments.items():
        amount = AmountEvidence.combine(observed_amounts[number]).amount
        shipment["amount"] = money_string(amount) if amount is not None else None
    return {
        "invoiceNumber": invoice.group(2) if invoice else (
            invoice_number.group(1) if invoice_number else None
        ),
        "invoiceDate": _date_text(invoice.group(1)) if invoice else (
            _date_text(issued.group(1)) if issued else None
        ),
        "total": money_string(total) if total is not None else None,
        "shipments": list(shipments.values()),
    }


def page_shipments(page: ItineraryPage) -> list[_Shipment]:
    text = _page_text(page)
    layout_rows = _shipments(page.layout_text)
    if page.layout_text == text:
        return layout_rows
    primary, secondary = sorted(
        (layout_rows, _shipments(text)), key=_shipment_score, reverse=True,
    )
    numbers = {str(row.fields["number"]).upper() for row in primary}
    return [*primary, *(
        row for row in secondary if str(row.fields["number"]).upper() in numbers
    )]


def _shipment_score(rows: list[_Shipment]) -> tuple[int, int]:
    return len(rows), sum("sender" in row.fields for row in rows)
