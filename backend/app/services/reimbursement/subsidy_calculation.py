from __future__ import annotations

import re
from collections.abc import Iterable
from datetime import date
from enum import Enum, auto

from sqlalchemy.orm import Session

from app.core.errors import ApiError
from app.domain.subsidy import (
    AdjustmentType,
    SubsidyCalculation,
    calculate_subsidy,
    validate_non_overlapping_exclusions,
)
from app.schemas.expenses import TripInput, TripPurpose
from app.services.application_settings import get_expense_settings
from app.services.calendar.attendance_calendar import attendance_calendar


class SubsidyApprovalMismatch(Enum):
    PURPOSE = auto()
    COUNT = auto()
    APPROVAL_OR_DATES = auto()


def subsidy_approval_mismatch(
    *,
    trip: TripInput | None,
    trips: list[TripInput],
    expected_purpose: TripPurpose | None,
    approvals: Iterable[tuple[str, date, date]],
) -> SubsidyApprovalMismatch | None:
    """Check the purpose for both formats. Only per-approval trips require exact dates."""
    requested = request_trips(trip=trip, trips=trips)
    if requested and (
        expected_purpose is None
        or any(item.trip_type is not expected_purpose for item in requested)
    ):
        return SubsidyApprovalMismatch.PURPOSE
    if not trips:
        return None

    periods = {approval_id: (start, end) for approval_id, start, end in approvals}
    if len(trips) != len(periods):
        return SubsidyApprovalMismatch.COUNT
    for item in trips:
        if periods.get(item.related_approval_id or "") != (item.start_date, item.end_date):
            return SubsidyApprovalMismatch.APPROVAL_OR_DATES
    return None


def require_legacy_trip_coverage(
    trip: TripInput | None, approvals: Iterable[tuple[str, date, date]]
) -> None:
    """Validate a legacy period against the selected approvals before any new lock."""
    if trip is None:
        return
    rows = list(approvals)
    next_day = trip.start_date.toordinal()
    for start, end in sorted((start, end) for _, start, end in rows):
        if start.toordinal() > next_day:
            break
        next_day = max(next_day, end.toordinal() + 1)
        if next_day > trip.end_date.toordinal():
            if trip.trip_type is TripPurpose.SAME_CITY_PROJECT and (
                len(rows) != 1
                or (start, end) != (trip.start_date, trip.end_date)
                or (trip.related_approval_id and trip.related_approval_id != rows[0][0])
            ):
                raise ApiError(
                    "REIMBURSEMENT_SUBSIDY_APPROVAL_MISMATCH",
                    "旧稿市内补助无法对应到一张审批，请核对后按当前审批重新填写",
                    409,
                )
            return
    raise ApiError(
        "REIMBURSEMENT_TRAVEL_DATE_MISMATCH",
        "所选审批未完整覆盖补助日期，请按每张出差审批重新确认补助",
        409,
    )


def require_travel_dates(
    periods: list[tuple[date, date]],
    subsidy_trips: list[TripInput],
    expense_dates: Iterable[date | None],
    *,
    has_payable_subsidy: bool,
) -> None:
    """Use the full span for subsidy bounds only, after checking the actual trips."""
    # A zero rate or an explicitly empty attendance selection still has trips.
    if not subsidy_trips or not has_payable_subsidy:
        require_expense_date_overlap(periods, expense_dates)
    if not subsidy_trips:
        return
    approval_start = min(start for start, _end in periods)
    approval_end = max(end for _start, end in periods)
    reimbursement_start = min(item.start_date for item in subsidy_trips)
    reimbursement_end = max(item.end_date for item in subsidy_trips)
    if approval_start > reimbursement_start or approval_end < reimbursement_end:
        raise ApiError(
            "REIMBURSEMENT_TRAVEL_DATE_MISMATCH",
            "所选出差审批日期必须完整覆盖出差补助日期",
            409,
        )


def require_expense_date_overlap(
    periods: Iterable[tuple[date, date]], expense_dates: Iterable[date | None],
) -> None:
    """Match the expense range against individual approvals without filling approval gaps."""
    dates = []
    for value in expense_dates:
        if value is None:
            raise ApiError("REIMBURSEMENT_DRAFT_NOT_READY", "请补齐费用的日期", 409)
        dates.append(value)
    if not dates:
        return
    first, last = min(dates), max(dates)
    if not any(start <= last and first <= end for start, end in periods):
        raise ApiError(
            "REIMBURSEMENT_TRAVEL_DATE_MISMATCH",
            "费用日期范围与已选出差审批都没有交集，请补选能覆盖费用的审批，或核对费用日期",
            409,
        )


def require_attendance_calendars(database: Session, trips: list[TripInput]) -> None:
    city = [
        trip
        for trip in merge_overlapping_subsidy_trips(trips)
        if trip.trip_type is TripPurpose.SAME_CITY_PROJECT
    ]
    if not city:
        return
    complete = set(attendance_calendar(database)["years"])
    required = set()
    for trip in city:
        start, end = trip.start_date, trip.end_date
        for item in trip.excluded_periods:
            if item.adjustment_type is AdjustmentType.LATE_DEPARTURE and item.end_date:
                start = item.end_date
            elif item.adjustment_type is AdjustmentType.EARLY_END and item.start_date:
                end = item.start_date
        required.update(range(start.year, end.year + 1))
    missing = sorted(required - complete)
    if missing:
        raise ApiError(
            "ATTENDANCE_CALENDAR_REQUIRED",
            f"{'、'.join(map(str, missing))} 年节假日与调休安排尚未完整维护，"
            "请联系管理员维护后重新检查",
            422,
        )


# A shared suffix such as 长/短期 contains only one complete duration word.
_COMBINED_DURATION = re.compile(r"长期?[\W_及和或与暨]*短|短期?[\W_及和或与暨]*长")


def subsidy_purpose_for_travel_type(
    label: str,
    source_label: str | None = None,
    *,
    legacy_duration: bool = False,
) -> TripPurpose | None:
    """Keep the approved long/short category, including older collapsed OA mappings."""

    if source_label:
        source_purpose = subsidy_purpose_for_travel_type(
            source_label, legacy_duration=legacy_duration
        )
        if source_purpose is not None:
            return source_purpose
    normalized = "".join(label.split())
    long_term = "长期" in normalized
    short_term = "短期" in normalized
    if not legacy_duration and (
        (long_term and short_term) or _COMBINED_DURATION.search(normalized)
    ):
        long_term = short_term = False
    if "境外" in normalized:
        if long_term:
            return TripPurpose.LONG_TERM_OVERSEAS
        return TripPurpose.SHORT_TERM_OVERSEAS if short_term else None
    if "同市" in normalized or "市内项目" in normalized:
        return TripPurpose.SAME_CITY_PROJECT
    if "公司内部" in normalized:
        if long_term:
            return TripPurpose.LONG_TERM_INTERNAL
        return TripPurpose.SHORT_TERM_INTERNAL if short_term else None
    if "市外项目" in normalized:
        if long_term:
            return TripPurpose.LONG_TERM_PROJECT
        return TripPurpose.SHORT_TERM_PROJECT if short_term else None
    if "商务" in normalized:
        return TripPurpose.BUSINESS
    return None


def calculate_trip_subsidies(
    database: Session,
    trips: list[TripInput],
) -> list[SubsidyCalculation]:
    """Calculate one authoritative subsidy line for every non-overlapping period."""

    if not trips:
        return []
    for trip in trips:
        # A containing approval can hide either endpoint when the rows are merged.
        if (trip.end_date, trip.end_time) < (trip.start_date, trip.start_time):
            raise ApiError("INVALID_DATE_RANGE", "结束时间不能早于开始时间", 422)
        if trip.trip_type is TripPurpose.SAME_CITY_PROJECT:
            if trip.attendance_dates is None:
                raise ApiError("ATTENDANCE_DATES_REQUIRED", "请核对并选择市内出差的出勤日期", 422)
            if any(day < trip.start_date or day > trip.end_date for day in trip.attendance_dates):
                raise ApiError("INVALID_ATTENDANCE_DATES", "出勤日期必须位于所属审批日期内", 422)
    # Draft responses and attachment previews must keep the caller's transaction.
    settings = get_expense_settings(database, persist_missing=False)
    results: list[SubsidyCalculation] = []
    for trip in merge_overlapping_subsidy_trips(trips):
        trip_type = trip.subsidy_trip_type()
        excluded_periods = [item.as_period() for item in trip.excluded_periods]
        # Validate after merging approvals: exclusions on different source rows
        # still belong to the same displayed subsidy period. Historical locked
        # snapshots retain their original union calculation in the domain layer.
        if trip.attendance_dates is None:
            validate_non_overlapping_exclusions(excluded_periods, trip.as_period())
        results.append(
            calculate_subsidy(
                trip_type=trip_type,
                period=trip.as_period(),
                configured_daily_rate=settings.daily_rate_for(trip_type),
                policy_confirmed=trip.policy_confirmed,
                confirmed_effective_days=trip.confirmed_effective_days,
                no_subsidy_exception=trip.no_subsidy_exception,
                manual_subsidy_amount=trip.manual_subsidy_amount,
                related_approval_id=trip.related_approval_id,
                excluded_periods=excluded_periods,
                attendance_dates=trip.attendance_dates,
            )
        )
    require_attendance_calendars(database, trips)
    return results


def merge_overlapping_subsidy_trips(trips: list[TripInput]) -> list[TripInput]:
    """Merge inclusive overlaps without filling gaps or adjacent trips.

    Drafts retain one input per approval for auditing.  This derived list is used
    for calculation and workbook rows so overlapping calendar days are paid once.
    """

    grouped_by_type: dict[TripPurpose, list[TripInput]] = {}
    for trip in trips:
        grouped_by_type.setdefault(trip.trip_type, []).append(trip)

    merged: list[TripInput] = []
    for typed_trips in grouped_by_type.values():
        ordered = sorted(
            typed_trips,
            key=lambda item: (
                item.start_date,
                item.end_date,
                item.related_approval_id or "",
            ),
        )
        groups: list[list[TripInput]] = []
        covered_end = None
        for trip in ordered:
            if not groups or covered_end is None or trip.start_date > covered_end:
                groups.append([trip])
                covered_end = trip.end_date
                continue
            groups[-1].append(trip)
            covered_end = max(covered_end, trip.end_date)

        for group in groups:
            start_date = min(item.start_date for item in group)
            end_date = max(item.end_date for item in group)
            start_time = min(item.start_time for item in group if item.start_date == start_date)
            end_time = max(item.end_time for item in group if item.end_date == end_date)
            first = group[0]
            merged.append(
                first.model_copy(
                    update={
                        "start_date": start_date,
                        "start_time": start_time,
                        "end_date": end_date,
                        "end_time": end_time,
                        "policy_confirmed": all(item.policy_confirmed for item in group),
                        "attendance_dates": sorted(
                            {day for item in group for day in item.attendance_dates or []}
                        )
                        if all(item.attendance_dates is not None for item in group)
                        else None,
                        "excluded_periods": [
                            excluded for item in group for excluded in item.excluded_periods
                        ],
                        "confirmed_effective_days": next(
                            (
                                item.confirmed_effective_days
                                for item in group
                                if item.confirmed_effective_days is not None
                            ),
                            None,
                        ),
                        "no_subsidy_exception": any(item.no_subsidy_exception for item in group),
                        "manual_subsidy_amount": next(
                            (
                                item.manual_subsidy_amount
                                for item in group
                                if item.manual_subsidy_amount is not None
                            ),
                            None,
                        ),
                    }
                )
            )
    return sorted(
        merged,
        key=lambda item: (
            item.start_date,
            item.end_date,
            item.related_approval_id or "",
        ),
    )


def request_trips(*, trip: TripInput | None, trips: list[TripInput]) -> list[TripInput]:
    return trips if trips else ([trip] if trip is not None else [])
