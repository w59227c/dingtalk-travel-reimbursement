"""Editable descriptions of an original material, separate from OCR evidence."""

from __future__ import annotations

from datetime import date as CalendarDate
from decimal import Decimal
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints
from pydantic.alias_generators import to_camel

from app.domain.money import MAX_ORIGINAL_AMOUNT, quantize_original_amount

Text = Annotated[str, StringConstraints(max_length=200)]
Number = Annotated[str, StringConstraints(max_length=64)]
Clock = Annotated[str, StringConstraints(pattern=r"^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$")]
Amount = Annotated[
    Decimal,
    Field(ge=0, le=MAX_ORIGINAL_AMOUNT, decimal_places=2),
    AfterValidator(quantize_original_amount),
]
Numbers = Annotated[list[Number], Field(max_length=100)]


class DetailsModel(BaseModel):
    model_config = ConfigDict(extra="forbid", alias_generator=to_camel, str_strip_whitespace=True)


class ItineraryTripDetails(DetailsModel):
    date: CalendarDate | None = None
    time: Clock | None = None
    amount: Amount | None = None
    origin: Text | None = None
    destination: Text | None = None
    invoice_numbers: Numbers | None = None
    order_numbers: Numbers | None = None


class ItineraryDetails(DetailsModel):
    kind: Literal["itinerary"]
    start_date: CalendarDate | None = None
    end_date: CalendarDate | None = None
    amount: Amount | None = None
    invoice_numbers: Numbers | None = None
    order_numbers: Numbers | None = None
    trips: list[ItineraryTripDetails] | None = Field(default=None, max_length=1000)


class HotelDetails(DetailsModel):
    kind: Literal["hotel_bill"]
    guest: Text | None = None
    check_in: CalendarDate | None = None
    check_out: CalendarDate | None = None
    nights: int | None = Field(default=None, ge=0, le=9999, strict=True)
    nightly_rate: Amount | None = None
    total: Amount | None = None


class TransactionDetails(DetailsModel):
    date: CalendarDate | None = None
    amount: Amount | None = None
    description: Text | None = None


class PaymentDetails(TransactionDetails):
    kind: Literal["payment_proof"]


class ShipmentDetails(DetailsModel):
    number: Number | None = None
    date: CalendarDate | None = None
    time: Clock | None = None
    sender: Text | None = None
    sender_city: Text | None = None
    recipient: Text | None = None
    recipient_city: Text | None = None
    amount: Amount | None = None


class WaybillDetails(DetailsModel):
    kind: Literal["waybill"]
    invoice_number: Number | None = None
    invoice_date: CalendarDate | None = None
    total: Amount | None = None
    shipments: list[ShipmentDetails] | None = Field(default=None, max_length=300)


class ReceiptDetails(DetailsModel):
    kind: Literal["expense"]
    invoice_numbers: Numbers | None = None
    order_numbers: Numbers | None = None


MaterialEdits = Annotated[
    ItineraryDetails | HotelDetails | PaymentDetails | WaybillDetails | ReceiptDetails,
    Field(discriminator="kind"),
]
