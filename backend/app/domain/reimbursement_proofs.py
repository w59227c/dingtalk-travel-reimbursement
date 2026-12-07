from __future__ import annotations

from decimal import Decimal

from app.domain.categories import ExpenseCategory


def payment_proof_category(
    category: ExpenseCategory, subject_value: str | None, transport_type: str | None
) -> ExpenseCategory:
    if subject_value and category is ExpenseCategory.LOCAL_TRANSPORT and transport_type == "rail":
        return ExpenseCategory.RAIL_FARE
    return category


def has_non_rail_evidence(category: object) -> bool:
    return category not in (None, "other", "rail_fare")


def payment_proof_required(
    *,
    amount: Decimal | None,
    category: ExpenseCategory,
    receipt_count: int = 1,
    source_category: object = None,
) -> bool:
    return (
        receipt_count == 1
        and amount is not None
        and amount > Decimal("500.00")
        and (category is not ExpenseCategory.RAIL_FARE or has_non_rail_evidence(source_category))
    )
