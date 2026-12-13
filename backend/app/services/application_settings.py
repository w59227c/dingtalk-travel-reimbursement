from __future__ import annotations

import hashlib
import json
import logging
from collections.abc import Mapping
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation

from sqlalchemy import select
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Session

from app.core.errors import ApiError
from app.domain.money import MONEY_QUANTUM
from app.domain.subsidy import MAX_DAILY_SUBSIDY, TripType
from app.models.setting import Setting

logger = logging.getLogger(__name__)

CALCULATION_MODE_KEY = "calculation_mode"
DEFAULT_CALCULATION_MODE = "half_day_12"
APP_TITLE_KEY = "app_title"
DEFAULT_APP_TITLE = "智能差旅费报销申请"
MAX_APP_TITLE_LENGTH = 40
MAX_ADDITIONAL_ADMINS = 50
MAX_ADMIN_DEPARTMENTS = 50

RATE_KEYS: dict[TripType, str] = {
    TripType.BUSINESS: "subsidy_business_per_day",
    TripType.SHORT_TERM_PROJECT: "subsidy_short_term_project_per_day",
    TripType.LONG_TERM_PROJECT: "subsidy_long_term_project_per_day",
    TripType.SAME_CITY_PROJECT: "subsidy_same_city_project_per_day",
    TripType.SHORT_TERM_INTERNAL: "subsidy_short_term_internal_per_day",
    TripType.LONG_TERM_INTERNAL: "subsidy_long_term_internal_per_day",
    TripType.SHORT_TERM_OVERSEAS: "subsidy_short_term_overseas_per_day",
    TripType.LONG_TERM_OVERSEAS: "subsidy_long_term_overseas_per_day",
}
DEFAULT_RATES: dict[TripType, Decimal] = {
    TripType.BUSINESS: Decimal("100.00"),
    TripType.SHORT_TERM_PROJECT: Decimal("100.00"),
    TripType.LONG_TERM_PROJECT: Decimal("150.00"),
    TripType.SAME_CITY_PROJECT: Decimal("50.00"),
    TripType.SHORT_TERM_INTERNAL: Decimal("100.00"),
    TripType.LONG_TERM_INTERNAL: Decimal("100.00"),
    TripType.SHORT_TERM_OVERSEAS: Decimal("0.00"),
    TripType.LONG_TERM_OVERSEAS: Decimal("0.00"),
}


@dataclass(frozen=True, slots=True)
class ExpenseSettings:
    daily_rates: Mapping[TripType, Decimal]
    calculation_mode: str
    app_title: str

    def daily_rate_for(self, trip_type: TripType) -> Decimal:
        return self.daily_rates[trip_type]

    def as_api_dict(self) -> dict[str, object]:
        return {
            "subsidyRates": {
                trip_type.value: format(self.daily_rates[trip_type], ".2f")
                for trip_type in RATE_KEYS
            },
            "calculationMode": self.calculation_mode,
            "appTitle": self.app_title,
        }


@dataclass(frozen=True, slots=True)
class AdminSettingsSnapshot:
    settings: ExpenseSettings
    admin_user_ids: tuple[str, ...]
    admin_department_ids: tuple[str, ...] = ()

    def as_api_dict(self) -> dict[str, object]:
        values = self.settings.as_api_dict() | {"adminUserIds": list(self.admin_user_ids)}
        if self.admin_department_ids:
            values["adminDepartmentIds"] = list(self.admin_department_ids)
        revision = hashlib.sha256(
            json.dumps(
                values,
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
            ).encode()
        ).hexdigest()
        return values | {
            "adminDepartmentIds": list(self.admin_department_ids), "revision": revision
        }


def get_admin_settings_snapshot(database: Session, corp_id: str) -> AdminSettingsSnapshot:
    ensure_expense_setting_rows(database)
    database.rollback()
    # SQLite's legacy SELECT mode does not itself start a read transaction.
    # Keep the values and their revision in one database snapshot.
    database.connection().exec_driver_sql("BEGIN")
    return _admin_settings_snapshot(database, corp_id)


def _admin_settings_snapshot(database: Session, corp_id: str) -> AdminSettingsSnapshot:
    return AdminSettingsSnapshot(
        get_expense_settings(database),
        tuple(sorted(get_additional_admin_ids(database, corp_id))),
        tuple(sorted(get_admin_department_ids(database, corp_id))),
    )


def ensure_expense_setting_rows(
    database: Session, *, persist_missing: bool = True
) -> dict[str, Setting]:
    """Resolve missing settings, optionally persisting their defaults."""

    # SQLite's legacy SELECT mode need not start a read transaction. Fetch all rates
    # (including the legacy fallback) in a single statement, even on a read-only path.
    legacy_key = "subsidy_internal_per_day"
    keys = (*RATE_KEYS.values(), CALCULATION_MODE_KEY, APP_TITLE_KEY, legacy_key)
    snapshot = (
        select(Setting).where(Setting.key.in_(keys)).execution_options(populate_existing=True)
    )
    rows = {row.key: row for row in database.scalars(snapshot)}
    legacy = rows.pop(legacy_key, None)
    defaults = {CALCULATION_MODE_KEY: DEFAULT_CALCULATION_MODE, APP_TITLE_KEY: DEFAULT_APP_TITLE}
    for trip_type, key in RATE_KEYS.items():
        if legacy and trip_type in {TripType.SHORT_TERM_INTERNAL, TripType.LONG_TERM_INTERNAL}:
            defaults[key] = legacy.value
        else:
            defaults[key] = format(DEFAULT_RATES[trip_type], ".2f")
    missing = [{"key": key, "value": value} for key, value in defaults.items() if key not in rows]
    if persist_missing and missing:
        # A concurrent reader or administrator may have populated a key since our read.
        database.execute(
            insert(Setting).on_conflict_do_nothing(index_elements=[Setting.key]), missing,
        )
        database.commit()
        return {row.key: row for row in database.scalars(snapshot) if row.key != legacy_key}
    for item in missing:
        rows[item["key"]] = Setting(**item)
    return rows


def _configuration_error(key: str) -> ApiError:
    logger.error("Invalid stored expense setting: %s", key)
    return ApiError(
        "INVALID_SYSTEM_CONFIGURATION",
        "系统补助配置无效，请联系管理员",
        500,
    )


def _validated_rate(row: Setting, key: str) -> Decimal:
    try:
        amount = Decimal(row.value)
    except (InvalidOperation, ValueError):
        raise _configuration_error(key) from None
    if (
        not amount.is_finite()
        or amount < 0
        or amount > MAX_DAILY_SUBSIDY
        or amount.as_tuple().exponent < -2
    ):
        raise _configuration_error(key)
    return amount.quantize(MONEY_QUANTUM)


def get_expense_settings(database: Session, *, persist_missing: bool = True) -> ExpenseSettings:
    rows = ensure_expense_setting_rows(database, persist_missing=persist_missing)
    rates = {trip_type: _validated_rate(rows[key], key) for trip_type, key in RATE_KEYS.items()}
    mode = rows[CALCULATION_MODE_KEY]
    if mode.value != DEFAULT_CALCULATION_MODE:
        raise _configuration_error(CALCULATION_MODE_KEY)
    return ExpenseSettings(
        daily_rates=rates,
        calculation_mode=mode.value,
        app_title=_validated_app_title(rows[APP_TITLE_KEY]),
    )


def _validated_app_title(row: Setting) -> str:
    title = row.value.strip()
    if not title or len(title) > MAX_APP_TITLE_LENGTH or any(ord(char) < 32 for char in title):
        raise _configuration_error(APP_TITLE_KEY)
    return title


def _admin_user_key(corp_id: str) -> str:
    # The legacy unscoped row has no verifiable owner. Keep it for offline
    # reconciliation, but only a new grant in this company authorizes access.
    return f"admin_user_ids:{hashlib.sha256(corp_id.encode()).hexdigest()}"


def get_additional_admin_ids(database: Session, corp_id: str) -> frozenset[str]:
    row = database.get(Setting, _admin_user_key(corp_id), populate_existing=True)
    if row is None:
        return frozenset()
    try:
        values = json.loads(row.value)
        if not isinstance(values, list) or len(values) > MAX_ADDITIONAL_ADMINS:
            raise ValueError
        normalized = tuple(str(value).strip() for value in values)
        if any(
            not value or len(value) > 128 or "," in value or any(ord(char) < 33 for char in value)
            for value in normalized
        ):
            raise ValueError
        if len(set(normalized)) != len(normalized):
            raise ValueError
        return frozenset(normalized)
    except (TypeError, ValueError, json.JSONDecodeError):
        logger.error("Invalid stored administrator configuration")
        return frozenset()


def normalize_admin_departments(values: list[str]) -> tuple[str, ...]:
    if len(values) > MAX_ADMIN_DEPARTMENTS or any(
        not isinstance(item, str) or not 1 <= len(item) <= 19
        or not item.isascii() or not item.isdecimal() or item.startswith("0")
        or int(item) > 2**63 - 1
        for item in values
    ):
        raise ValueError("invalid administrator department ID")
    return tuple(sorted(set(values)))


def _admin_department_key(corp_id: str) -> str:
    return f"admin_department_ids:{hashlib.sha256(corp_id.encode()).hexdigest()}"


def get_admin_department_ids(database: Session, corp_id: str) -> frozenset[str]:
    row = database.get(Setting, _admin_department_key(corp_id), populate_existing=True)
    if row is None:
        return frozenset()
    try:
        values = json.loads(row.value)
        if not isinstance(values, list):
            raise ValueError
        return frozenset(normalize_admin_departments(values))
    except (ValueError, TypeError):
        logger.error("Invalid stored administrator department configuration")
        return frozenset()


def get_app_title(database: Session) -> str:
    row = database.get(Setting, APP_TITLE_KEY)
    return DEFAULT_APP_TITLE if row is None else _validated_app_title(row)


def update_expense_settings(
    database: Session,
    *,
    daily_rates: Mapping[TripType, Decimal],
    calculation_mode: str,
    app_title: str,
    additional_admin_ids: tuple[str, ...],
    additional_admin_department_ids: tuple[str, ...] | None,
    corp_id: str,
    expected_revision: str,
) -> AdminSettingsSnapshot:
    ensure_expense_setting_rows(database)
    database.rollback()
    database.connection().exec_driver_sql("BEGIN IMMEDIATE")
    current = _admin_settings_snapshot(database, corp_id)
    proposed = AdminSettingsSnapshot(
        ExpenseSettings(daily_rates, calculation_mode, app_title),
        tuple(sorted(set(additional_admin_ids))),
        (
            current.admin_department_ids if additional_admin_department_ids is None
            else additional_admin_department_ids
        ),
    )
    current_revision = current.as_api_dict()["revision"]
    # A response may have been lost after commit. Repeating identical values
    # is safe, but an old page must never replace unrelated newer settings.
    if current_revision == proposed.as_api_dict()["revision"]:
        database.rollback()
        return current
    if current_revision != expected_revision:
        database.rollback()
        raise ApiError(
            "SETTINGS_REVISION_CONFLICT",
            "系统设置已被其他页面更新，请重新加载核对后再保存",
            409,
        )
    rows = ensure_expense_setting_rows(database)
    for trip_type, key in RATE_KEYS.items():
        rows[key].value = format(daily_rates[trip_type], ".2f")
    rows[CALCULATION_MODE_KEY].value = calculation_mode
    rows[APP_TITLE_KEY].value = app_title
    if proposed.admin_user_ids != current.admin_user_ids:
        database.merge(Setting(
            key=_admin_user_key(corp_id),
            value=json.dumps(proposed.admin_user_ids, ensure_ascii=False, separators=(",", ":")),
        ))
    if proposed.admin_department_ids != current.admin_department_ids:
        database.merge(Setting(
            key=_admin_department_key(corp_id),
            value=json.dumps(proposed.admin_department_ids, separators=(",", ":")),
        ))
    database.commit()
    return proposed
