"""Offline notice ingestion and atomic, revision-checked calendar composition.

Each annual notice owns its contributions, including dates in adjacent years.
Reimporting or deleting it cannot discard a different annual notice's dates.
"""

from __future__ import annotations

import copy
import hashlib
import json
from collections.abc import Iterator
from datetime import UTC, date, datetime
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import delete, insert, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.errors import ApiError
from app.models.setting import Setting
from app.schemas.primitives import StrictCalendarDate
from app.services.calendar.holiday_calendar_correction import CalendarCorrection, corrected_calendar
from app.services.calendar.holiday_calendar_import import (
    SOURCE_LABELS,
    missing_festivals,
    parse_calendar_content,
)
from app.services.calendar.holiday_notice_parser import MAX_NOTICE_CHARS, ParsedNotice

PREFIX = "attendance_calendar:"
MAX_BODY_BYTES = 128 * 1024


class CalendarDay(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    date: StrictCalendarDate
    working: bool
    name: str = Field(default="", max_length=80)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        value = value.strip()
        if any(ord(char) < 32 for char in value):
            raise ValueError("说明不能包含控制字符")
        return value


class CalendarEditContext(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    year: int = Field(ge=1, le=9999)
    expectedRevisions: dict[str, str | None] = Field(max_length=3)


class NoticeInput(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    text: str = Field(max_length=MAX_NOTICE_CHARS)
    correction: CalendarCorrection | None = None
    editContext: CalendarEditContext | None = None


class NoticeApply(NoticeInput):
    previewDigest: str = Field(min_length=64, max_length=64, pattern=r"^[a-f0-9]+$")
    expectedRevisions: dict[str, str | None] = Field(max_length=3)


def _conflict() -> ApiError:
    return ApiError(
        "ATTENDANCE_CALENDAR_CONFLICT",
        "相关年度日历已变更，填写内容仍保留；请重新核对最新差异后保存",
        409,
    )


def _json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _days(values: list, year: int) -> list[dict]:
    checked = [CalendarDay.model_validate(value) for value in values]
    if len(checked) > 366 or len({day.date for day in checked}) != len(checked):
        raise ValueError
    if any(day.date.year != year for day in checked):
        raise ValueError
    return [day.model_dump(mode="json") for day in sorted(checked, key=lambda day: day.date)]


def _combined_days(record: dict, valid_sources: set[str] | None = None) -> list[dict]:
    values = {day["date"]: day for day in record["legacyDays"]}
    for source in sorted(record["noticeParts"], key=int):
        if valid_sources is not None and source not in valid_sources:
            continue
        values.update((day["date"], day) for day in record["noticeParts"][source]["days"])
    return sorted(values.values(), key=lambda day: day["date"])


def _compose(record: dict) -> dict:
    record["days"] = _combined_days(record)
    own = record["noticeParts"].get(str(record["year"]))
    # Older imports could count a neighbouring year's holidays. Verify the
    # target year's own contribution, before any adjacent overrides.
    record["complete"] = record["legacyComplete"] or (
        own is not None
        and not missing_festivals(day["name"] for day in own["days"] if not day["working"])
    )
    return record


def _stored(key: str, raw: str) -> dict:
    try:
        data = json.loads(raw)
        year = data["year"]
        if type(year) is not int or not 1 <= year <= 9999 or key != f"{PREFIX}{year}":
            raise ValueError
        if not isinstance(data["revision"], str) or not 1 <= len(data["revision"]) <= 36:
            raise ValueError
        datetime.fromisoformat(data["updatedAt"])
        old_days = _days(data["days"], year)
        if "noticeParts" not in data:  # Previous offline calendars remain valid.
            data.update(legacyDays=old_days, legacyComplete=True, noticeParts={})
        data["legacyDays"] = _days(data["legacyDays"], year)
        if type(data["legacyComplete"]) is not bool or not isinstance(data["noticeParts"], dict):
            raise ValueError
        if len(data["noticeParts"]) > 3:
            raise ValueError
        for source, part in data["noticeParts"].items():
            if (
                not source.isdecimal()
                or str(int(source)) != source
                or not 1 <= int(source) <= 9999
                or abs(int(source) - year) > 1
            ):
                raise ValueError
            if not isinstance(part["title"], str) or len(part["title"]) > 100:
                raise ValueError
            part["days"] = _days(part["days"], year)
        _compose(data)
        if data["days"] != old_days:
            raise ValueError
        return data
    except (ValueError, TypeError, KeyError, AttributeError):
        raise ApiError(
            "ATTENDANCE_CALENDAR_INVALID", "已保存的出勤日历无效，请联系管理员检查配置", 500
        ) from None


def _records(database: Session) -> dict[int, tuple[str, dict]]:
    rows = database.execute(
        select(Setting.key, Setting.value)
        .where(Setting.key.startswith(PREFIX, autoescape=True))
        .order_by(Setting.key)
    )
    return {data["year"]: (raw, data) for key, raw in rows for data in [_stored(key, raw)]}


def _valid_sources(records: dict) -> set[str]:
    return {str(year) for year, (_, item) in records.items() if item["complete"]}


def _public(record: dict, valid_sources: set[str]) -> dict:
    own = record["noticeParts"].get(str(record["year"]))
    return {key: record[key] for key in ("year", "revision", "updatedAt", "complete")} | {
        "days": _combined_days(record, valid_sources),
        "noticeTitle": own["title"] if own else "",
        "sourceYears": sorted(int(source) for source in record["noticeParts"]),
        "legacy": record["legacyComplete"],
    }


def list_calendars(database: Session) -> list[dict]:
    records = _records(database)
    valid_sources = _valid_sources(records)
    return [_public(data, valid_sources) for _, data in records.values()]


def _edit_revisions(records: dict, year: int) -> dict[str, str | None]:
    return {
        str(target): records[target][1]["revision"] if target in records else None
        for target in range(max(1, year - 1), min(9999, year + 1) + 1)
    }


def _editable_record(records: dict, year: int) -> dict:
    record = records.get(year, (None, None))[1]
    if record is None or not (record["legacyComplete"] or str(year) in record["noticeParts"]):
        raise ApiError(
            "ATTENDANCE_CALENDAR_EDIT_UNAVAILABLE",
            "该年没有完整年度安排，请修改对应来源年度，或使用手动填写重新录入",
            409,
        )
    return record


def calendar_for_edit(database: Session, year: int) -> dict:
    records = _records(database)
    record = _editable_record(records, year)
    # Edit the annual source, not the composed display. Adjacent notices keep
    # ownership of their own contributions, including overlapping December dates.
    own_days = {day["date"]: day for day in record["legacyDays"]}
    for _, value in records.values():
        part = value["noticeParts"].get(str(year))
        if part:
            own_days.update((day["date"], day) for day in part["days"])
    ranges = []
    for day in sorted(own_days.values(), key=lambda item: item["date"]):
        previous = ranges[-1] if ranges else None
        current = date.fromisoformat(day["date"])
        if (
            previous
            and previous["name"] == day["name"]
            and previous["working"] == day["working"]
            and (current - date.fromisoformat(previous["endDate"])).days == 1
            and (current - date.fromisoformat(previous["startDate"])).days < 32
        ):
            previous["endDate"] = day["date"]
        else:
            ranges.append(
                {
                    "name": day["name"],
                    "working": day["working"],
                    "startDate": day["date"],
                    "endDate": day["date"],
                }
            )
    if len(ranges) > 80:
        raise ApiError(
            "ATTENDANCE_CALENDAR_EDIT_LIMIT",
            "已保存内容超过 80 段，请通过粘贴年度内容重新录入",
            422,
        )
    return {
        "correction": {"year": year, "ranges": ranges},
        "editContext": {"year": year, "expectedRevisions": _edit_revisions(records, year)},
    }


def _require_edit_base(records: dict, edit: CalendarEditContext) -> None:
    _editable_record(records, edit.year)
    if edit.expectedRevisions != _edit_revisions(records, edit.year):
        raise _conflict()


def _parse_input(
    text: str, correction: CalendarCorrection | None, edit: CalendarEditContext | None
) -> ParsedNotice:
    if edit is not None and (correction is None or correction.year != edit.year or text.strip()):
        raise ApiError("ATTENDANCE_NOTICE_INVALID", "修改年度安排时请保留原年份并核对日期", 422)
    parsed = (
        parse_calendar_content(text) if correction is None else corrected_calendar(text, correction)
    )
    if edit is not None:
        parsed.title = f"{edit.year} 年年度安排（手动修改）"
    return parsed


def attendance_calendar(database: Session) -> dict[str, object]:
    records = _records(database)
    valid_sources = _valid_sources(records)
    # Retain the original contributions for administrative correction, but
    # exclude incomplete notices even from the neighbouring year's defaults.
    return {
        "years": [year for year in records if str(year) in valid_sources],
        "days": {
            day["date"]: {"working": day["working"], "name": day["name"]}
            for _, item in records.values()
            for day in _combined_days(item, valid_sources)
        },
    }


def _plan(parsed: ParsedNotice, records: dict, *, editing: bool = False) -> dict[int, dict]:
    source = str(parsed.year)
    grouped: dict[int, list] = {parsed.year: []}
    for day in parsed.days:
        grouped.setdefault(day.date.year, []).append(day.as_dict())
    affected = set(grouped) | {
        year for year, (_, data) in records.items() if source in data["noticeParts"]
    }
    plan = {}
    for year in sorted(affected):
        value = (
            copy.deepcopy(records[year][1])
            if year in records
            else {
                "year": year,
                "revision": "",
                "updatedAt": "",
                "legacyDays": [],
                "legacyComplete": False,
                "noticeParts": {},
            }
        )
        value["noticeParts"].pop(source, None)
        if year == parsed.year:
            value["legacyDays"] = []
            value["legacyComplete"] = False
        if year in grouped:
            value["noticeParts"][source] = {"title": parsed.title, "days": grouped[year]}
        plan[year] = _compose(value)
    if editing:
        # Opening and confirming an unmodified editor is a no-op. A title-only
        # change must not produce a "changed" plan with no visible date diff.
        originals = {year: records.get(year, (None, {}))[1] for year in plan}
        if all(
            old.get("legacyDays", []) == value["legacyDays"]
            and old.get("legacyComplete", False) == value["legacyComplete"]
            and old.get("noticeParts", {}).get(source, {}).get("days")
            == value["noticeParts"].get(source, {}).get("days")
            for year, value in plan.items()
            for old in [originals[year]]
        ):
            for year, value in plan.items():
                if source in value["noticeParts"]:
                    value["noticeParts"][source]["title"] = originals[year]["noticeParts"][source][
                        "title"
                    ]
    return plan


def _same(old: dict | None, new: dict) -> bool:
    if old is None:
        return not new["noticeParts"] and not new["legacyComplete"]
    return all(old[key] == new[key] for key in ("legacyDays", "legacyComplete", "noticeParts"))


def _plan_changes(
    records: dict, plan: dict[int, dict],
) -> Iterator[tuple[int, list[dict], list[dict], bool]]:
    # Repairing an incomplete annual notice can activate an unchanged part
    # in another year. Preview and CAS must both account for that change.
    before = _valid_sources(records)
    after = before.difference(str(year) for year in plan)
    after.update(str(year) for year, value in plan.items() if value["complete"])
    for year, value in plan.items():
        old = records.get(year, (None, None))[1]
        previous_days = _combined_days(old, before) if old else []
        new_days = _combined_days(value, after)
        changed = previous_days != new_days or not _same(old, value)
        yield year, previous_days, new_days, changed


def _digest(
    text: str, correction: CalendarCorrection | None = None, edit: CalendarEditContext | None = None
) -> str:
    content = (
        text
        if correction is None
        else _json({"text": text, "correction": correction.model_dump(mode="json")})
    )
    if edit is not None:
        content = _json({"content": content, "editContext": edit.model_dump(mode="json")})
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def preview_notice(
    database: Session,
    text: str,
    correction: CalendarCorrection | None = None,
    edit: CalendarEditContext | None = None,
) -> dict:
    parsed = _parse_input(text, correction, edit)
    response = {
        "year": parsed.year,
        "title": parsed.title,
        "sourceFormat": parsed.source_format,
        "sourceLabel": SOURCE_LABELS[parsed.source_format],
        "canSave": parsed.can_save,
        "sections": parsed.sections,
        "errors": parsed.errors,
        "warnings": parsed.warnings,
        "previewDigest": _digest(text, correction, edit),
        "expectedRevisions": {},
        "changes": [],
        "unchanged": False,
    }
    if not parsed.can_save:
        return response
    records = _records(database)
    if edit is not None:
        _require_edit_base(records, edit)
    plan = _plan(parsed, records, editing=edit is not None)
    changes = []
    for year, previous_days, new_days, changed in _plan_changes(records, plan):
        old = records.get(year, (None, None))[1]
        previous = {day["date"]: day for day in previous_days}
        after = {day["date"]: day for day in new_days}
        changes.append(
            {
                "year": year,
                "complete": plan[year]["complete"],
                "days": new_days,
                "mode": "annual" if year == parsed.year else "adjacent",
                "added": [after[key] for key in sorted(after.keys() - previous.keys())],
                "removed": [previous[key] for key in sorted(previous.keys() - after.keys())],
                "modified": [
                    {"before": previous[key], "after": after[key]}
                    for key in sorted(after.keys() & previous.keys())
                    if previous[key] != after[key]
                ],
                "changed": changed,
            }
        )
        response["expectedRevisions"][str(year)] = old["revision"] if old else None
    response["changes"] = changes
    response["unchanged"] = not any(change["changed"] for change in changes)
    return response


def _write_plan(
    database: Session, records: dict, plan: dict[int, dict], *, source_year: int
) -> None:
    try:
        for year, _, _, changed in _plan_changes(records, plan):
            # The source version covers its contributions to every year.
            if year != source_year and not changed:
                continue
            value = plan[year]
            raw = records.get(year, (None, None))[0]
            key = f"{PREFIX}{year}"
            empty = not value["noticeParts"] and not value["legacyComplete"]
            value.update(revision=str(uuid4()), updatedAt=datetime.now(UTC).isoformat())
            if raw is None:
                if not empty:
                    database.execute(insert(Setting).values(key=key, value=_json(value)))
            else:
                statement = delete(Setting) if empty else update(Setting).values(value=_json(value))
                result = database.execute(
                    statement.where(Setting.key == key, Setting.value == raw),
                    execution_options={"synchronize_session": False},
                )
                if result.rowcount != 1:
                    raise _conflict()
    except IntegrityError:
        database.rollback()
        raise _conflict() from None
    except Exception:
        database.rollback()
        raise


def apply_notice(database: Session, body: NoticeApply, *, commit: bool = True) -> dict:
    parsed = _parse_input(body.text, body.correction, body.editContext)
    if not parsed.can_save or body.previewDigest != _digest(
        body.text, body.correction, body.editContext
    ):
        raise ApiError("ATTENDANCE_NOTICE_INVALID", "内容或预览已变化，请重新解析并核对后保存", 422)
    if commit:
        # The automatic fetch already holds this lock while checking its lease.
        database.connection().exec_driver_sql("BEGIN IMMEDIATE")
    records = _records(database)
    plan = _plan(parsed, records, editing=body.editContext is not None)
    unchanged = all(
        _same(records.get(year, (None, None))[1], value) for year, value in plan.items()
    )
    if not unchanged and body.editContext is not None:
        _require_edit_base(records, body.editContext)
    # A lost successful response may be retried with the same preview safely.
    if not unchanged and body.expectedRevisions != {
        str(year): records[year][1]["revision"] if year in records else None for year in plan
    }:
        raise _conflict()
    if not unchanged:
        _write_plan(database, records, plan, source_year=parsed.year)
    items = list_calendars(database)
    if commit:
        database.commit()
    return {"items": items, "unchanged": unchanged, "year": parsed.year}


def delete_calendar(database: Session, year: int, revision: str) -> list[dict]:
    database.connection().exec_driver_sql("BEGIN IMMEDIATE")
    records = _records(database)
    old = records.get(year, (None, None))[1]
    if old is None or old["revision"] != revision:
        raise _conflict()
    if not old["legacyComplete"] and str(year) not in old["noticeParts"]:
        raise ApiError(
            "ATTENDANCE_CALENDAR_PARTIAL", "这些日期来自相邻年度通知，请在对应通知年度删除", 422
        )
    plan = {}
    for target, (_, data) in records.items():
        if target == year or str(year) in data["noticeParts"]:
            value = copy.deepcopy(data)
            value["noticeParts"].pop(str(year), None)
            if target == year:
                value.update(legacyDays=[], legacyComplete=False)
            plan[target] = _compose(value)
    # Pause this year's automatic job in the same transaction as deletion.
    # A response already in flight must not restore a deliberately removed year.
    from app.services.calendar.attendance_calendar_sync import pause_year

    _write_plan(database, records, plan, source_year=year)
    pause_year(database, year)
    items = list_calendars(database)
    database.commit()
    return items
