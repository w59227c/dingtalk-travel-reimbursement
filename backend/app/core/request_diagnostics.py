from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import sqlite3
from collections import deque
from collections.abc import Iterator
from contextlib import closing, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime
from enum import StrEnum
from pathlib import Path
from threading import Lock
from time import time

from app.core.ocr_stages import OcrStageEntry
from app.core.request_id import is_request_id
from app.core.security import token_hash

_RETENTION_SECONDS = 14 * 24 * 60 * 60
_MAX_ROWS = 50_000
_MAX_PENDING = 4096
_PAGE_SIZE = 50
_EXPORT_REQUESTS = 500
_EXPORT_EVENTS = 5_000
_log = logging.getLogger(__name__)
_EXCEPTION_NAME = re.compile(r"[A-Za-z_][A-Za-z_0-9]{0,63}\Z")
_CACHE_OUTCOMES = frozenset({"hit", "miss", "list_hit", "read_hit"})
_API_TRIGGERS = frozenset({
    "background", "login", "approval_browse", "display_options", "business_request",
})

EventValue = str | int | float | bool | list[str] | list[OcrStageEntry]
EventFields = dict[str, EventValue]

_SCHEMA = """
CREATE TABLE IF NOT EXISTS request_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    corp_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    occurred_at REAL NOT NULL,
    payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS request_events_lookup
ON request_events (corp_id, request_id, occurred_at, id);
CREATE INDEX IF NOT EXISTS request_events_retention ON request_events (occurred_at);
CREATE INDEX IF NOT EXISTS request_events_by_company ON request_events (corp_id, occurred_at, id);
CREATE TABLE IF NOT EXISTS request_search_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    corp_id TEXT NOT NULL,
    actor_key TEXT NOT NULL,
    request_id TEXT NOT NULL,
    occurred_at REAL NOT NULL,
    matches INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS request_search_retention ON request_search_audit (occurred_at);
CREATE TABLE IF NOT EXISTS diagnostic_browse_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    corp_id TEXT NOT NULL,
    actor_key TEXT NOT NULL,
    view TEXT NOT NULL,
    filters TEXT NOT NULL,
    occurred_at REAL NOT NULL,
    matches INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS diagnostic_browse_retention ON diagnostic_browse_audit (occurred_at);
CREATE TABLE IF NOT EXISTS system_incidents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL,
    subject INTEGER NOT NULL,
    first_at REAL NOT NULL,
    last_at REAL NOT NULL,
    resolved_at REAL,
    occurrences INTEGER NOT NULL,
    reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS system_incidents_open
ON system_incidents (code, subject) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS system_incidents_resolution
ON system_incidents (code, subject, resolved_at);
CREATE TABLE IF NOT EXISTS system_recoveries (
    code TEXT NOT NULL,
    subject INTEGER NOT NULL,
    checked_at REAL NOT NULL,
    PRIMARY KEY (code, subject)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS system_recoveries_retention ON system_recoveries (checked_at);
"""

_REQUEST_LIST_ROWS = """
WITH events AS (
    SELECT id, request_id, occurred_at, payload,
           payload ->> '$.kind' AS kind, payload ->> '$.operation' AS operation,
           payload ->> '$.status' AS status, payload ->> '$.phase' AS phase,
           payload ->> '$.transportStatus' AS transport_status
    FROM request_events
    WHERE corp_id = ? AND occurred_at >= ? AND id <= ?
      AND (? IS NULL OR payload ->> '$._employeeKey' = ?)
), diagnostic_requests AS (
    SELECT request_id FROM events
    WHERE kind = 'http' AND operation LIKE '/api/admin/diagnostics/request-logs/%'
), ranked AS (
    SELECT *, ROW_NUMBER() OVER (
        PARTITION BY request_id ORDER BY
        CASE WHEN kind = 'directory' THEN 0
             WHEN kind IN ('http', 'oa', 'ocr') THEN 1 ELSE 2 END,
        occurred_at DESC, id DESC
    ) AS rank
    FROM events
    WHERE kind IN ('http', 'oa', 'ocr', 'dingtalk', 'directory')
      AND request_id NOT IN (SELECT request_id FROM diagnostic_requests)
), summaries AS (
    SELECT *,
        CASE
            WHEN kind = 'ocr' OR operation LIKE '%/files/%/ocr'
              OR operation = '/api/admin/receipts/diagnose'
                THEN 'ocr'
            WHEN operation LIKE '%/excel%' OR payload ->> '$._previewKind' = 'excel' THEN 'excel'
            WHEN kind = 'oa' OR operation LIKE '%/submission%' OR operation LIKE '%/submit'
                THEN 'oa'
            WHEN operation LIKE '%/files%' OR payload ->> '$._previewKind' = 'bundle' THEN 'files'
            WHEN operation LIKE '/api/oa/%approvals%'
              OR operation = '/api/reimbursements/drafts/{draft_id}/general-approvals'
              OR operation LIKE '/api/admin/oa/%approvals%' THEN 'approvals'
            WHEN kind = 'directory' OR operation LIKE '/api/admin/%' THEN 'settings'
            WHEN kind = 'dingtalk' THEN 'dingtalk'
            ELSE 'other'
        END AS category,
        CASE
            WHEN status >= 400 OR transport_status >= 400
              OR (payload ->> '$.apiFamily' = 'signed_upload'
                  AND (transport_status < 200 OR transport_status >= 300))
              OR phase IN ('FAILED_FINAL', 'ORPHAN_CLEANUP')
              OR operation = 'worker_failure' THEN 'failure'
            WHEN phase IN ('FAILED_RETRYABLE', 'MANUAL_REVIEW', 'RECONCILING')
              OR COALESCE(json_array_length(payload, '$.incompleteReasons'), 0) > 0 THEN 'warning'
            WHEN NULLIF(payload ->> '$.errorCode', '') IS NOT NULL
              OR payload ->> '$.failureKind' IS NOT NULL THEN 'failure'
            WHEN status = 202 OR (kind = 'oa' AND COALESCE(phase, '') <> 'SUBMITTED')
              OR (kind = 'dingtalk' AND status IS NULL)
                THEN 'processing'
            ELSE 'success'
        END AS outcome
    FROM ranked WHERE rank = 1
)
SELECT id, occurred_at, payload, request_id, category, outcome
FROM summaries
WHERE (? = 'all' OR category = ?)
  AND (? = 'all' OR outcome = ? OR (? = 'abnormal' AND outcome IN ('warning', 'failure')))
  AND (occurred_at, id) < (?, ?)
ORDER BY occurred_at DESC, id DESC LIMIT ?
"""


class InvalidRequestLogCursor(ValueError):
    pass


class SystemIssue(StrEnum):
    OCR_STARTUP = "OCR_STARTUP"
    OA_WORKER_POLL = "OA_WORKER_POLL"
    CALENDAR_FETCH = "CALENDAR_FETCH"
    CALENDAR_SCHEDULER = "CALENDAR_SCHEDULER"
    SERVICE_READINESS = "SERVICE_READINESS"
    TEMP_FILE_CLEANUP = "TEMP_FILE_CLEANUP"
    STAGING_CLEANUP = "STAGING_CLEANUP"


def diagnostic_exception_type(error: Exception) -> str | None:
    name = type(error).__name__
    return name if _EXCEPTION_NAME.fullmatch(name) else None


@dataclass(frozen=True, slots=True)
class SystemObservation:
    code: SystemIssue
    subject: int
    at: float
    failed: bool
    reason: str | None


@dataclass(frozen=True, slots=True)
class RequestListCursor:
    snapshot_id: int
    before_id: int


class RequestDiagnostics:
    """Bounded diagnostics kept outside the business database and stdout logs."""

    def __init__(self, database_name: str | None, *, employee_secret: str | None = None) -> None:
        self._path = (
            None if not database_name or database_name == ":memory:"
            else Path(database_name + ".request-diagnostics.db")
        )
        self._employee_secret = employee_secret
        self._pending: deque[tuple[str, str, float, str]] = deque(maxlen=_MAX_PENDING)
        self._system_pending: deque[SystemObservation] = deque(maxlen=_MAX_PENDING)
        self._queue_lock = Lock()
        self._database_lock = Lock()
        self._memory: sqlite3.Connection | None = None
        self._last_cleanup = 0.0

    @contextmanager
    def _database(self) -> Iterator[sqlite3.Connection]:
        if self._path is None:
            if self._memory is None:
                self._memory = sqlite3.connect(":memory:", check_same_thread=False)
                self._memory.executescript(_SCHEMA)
            yield self._memory
            return

        try:
            fd = os.open(self._path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            pass
        else:
            os.close(fd)
        with closing(sqlite3.connect(self._path, timeout=0.5)) as database:
            database.executescript(_SCHEMA)
            yield database

    def _employee_key(self, corp_id: str, employee_id: str) -> str | None:
        if self._employee_secret is None:
            return None
        identity = json.dumps(["request-employee", corp_id, employee_id], ensure_ascii=False)
        return token_hash(identity, self._employee_secret)

    def enqueue(
        self, corp_id: str, request_id: str, fields: EventFields, *,
        observed_at: float | None = None,
        employee_id: str | None = None,
    ) -> None:
        if employee_id and (key := self._employee_key(corp_id, employee_id)):
            fields = {**fields, "_employeeKey": key}
        with self._queue_lock:
            at = time() if observed_at is None else observed_at
            self._pending.append((corp_id, request_id, at, json.dumps(fields)))

    def observe_system(
        self, code: SystemIssue, *, failed: bool, subject: int = 0, reason: str | None = None,
        observed_at: float | None = None,
    ) -> None:
        """Record known checks, including automated work that has no request context."""
        with self._queue_lock:
            at = time() if observed_at is None else observed_at
            self._system_pending.append(SystemObservation(code, subject, at, failed, reason))

    def _cleanup(self, database: sqlite3.Connection, now: float) -> None:
        for table in ("request_events", "request_search_audit", "diagnostic_browse_audit"):
            database.execute(
                f"DELETE FROM {table} WHERE occurred_at < ?", (now - _RETENTION_SECONDS,)
            )
            database.execute(
                f"DELETE FROM {table} WHERE id <= "
                f"(SELECT id FROM {table} ORDER BY id DESC LIMIT 1 OFFSET ?)",
                (_MAX_ROWS,),
            )
        database.execute(
            "DELETE FROM system_incidents WHERE COALESCE(resolved_at, last_at) < ?",
            (now - _RETENTION_SECONDS,),
        )
        database.execute(
            "DELETE FROM system_incidents WHERE id <= "
            "(SELECT id FROM system_incidents ORDER BY id DESC LIMIT 1 OFFSET ?)",
            (_MAX_ROWS,),
        )
        database.execute(
            "DELETE FROM system_recoveries WHERE checked_at < ?", (now - _RETENTION_SECONDS,),
        )
        self._last_cleanup = now

    def _write_system(self, database: sqlite3.Connection, observation: SystemObservation) -> None:
        key = (observation.code, observation.subject)
        if observation.failed:
            database.execute(
                "INSERT INTO system_incidents "
                "(code, subject, first_at, last_at, occurrences, reason) "
                "SELECT ?, ?, ?, ?, 1, ? WHERE NOT EXISTS ("
                "SELECT 1 FROM system_recoveries WHERE code = ? AND subject = ? AND checked_at >= ?"
                ") AND NOT EXISTS ("
                "SELECT 1 FROM system_incidents WHERE code = ? AND subject = ? AND resolved_at >= ?"
                ") ON CONFLICT (code, subject) WHERE resolved_at IS NULL "
                "DO UPDATE SET first_at = MIN(first_at, excluded.first_at), "
                "last_at = MAX(last_at, excluded.last_at), "
                "occurrences = occurrences + 1, "
                "reason = CASE WHEN excluded.last_at >= last_at "
                "THEN excluded.reason ELSE reason END",
                (*key, observation.at, observation.at, observation.reason,
                 *key, observation.at, *key, observation.at),
            )
        else:
            database.execute(
                "INSERT INTO system_recoveries (code, subject, checked_at) VALUES (?, ?, ?) "
                "ON CONFLICT (code, subject) DO UPDATE SET checked_at = excluded.checked_at "
                "WHERE excluded.checked_at > system_recoveries.checked_at",
                (*key, observation.at),
            )
            database.execute(
                "UPDATE system_incidents SET resolved_at = ? "
                "WHERE code = ? AND subject = ? AND resolved_at IS NULL AND last_at <= ?",
                (observation.at, *key, observation.at),
            )

    def flush(self) -> None:
        with self._database_lock:
            with self._queue_lock:
                batch = list(self._pending)
                self._pending.clear()
                system_batch = list(self._system_pending)
                self._system_pending.clear()
            if not batch and not system_batch and self._last_cleanup > time() - 3600:
                return
            try:
                with self._database() as database, database:
                    database.executemany(
                        "INSERT INTO request_events (corp_id, request_id, occurred_at, payload) "
                        "VALUES (?, ?, ?, ?)",
                        batch,
                    )
                    for observation in system_batch:
                        self._write_system(database, observation)
                    self._cleanup(database, time())
            except (OSError, sqlite3.Error):
                with self._queue_lock:
                    # Prefer the newest events when the disk is temporarily unavailable.
                    room = _MAX_PENDING - len(self._pending)
                    if room:
                        self._pending.extendleft(reversed(batch[-room:]))
                    system_room = _MAX_PENDING - len(self._system_pending)
                    if system_room:
                        self._system_pending.extendleft(reversed(system_batch[-system_room:]))
                raise

    async def run(self, stop: asyncio.Event) -> None:
        unavailable = False
        while True:
            try:
                await asyncio.to_thread(self.flush)
                unavailable = False
            except (OSError, sqlite3.Error) as error:
                if not unavailable:
                    _log.warning("Request diagnostics storage unavailable", extra={
                        "exception_type": type(error).__name__,
                    })
                unavailable = True
            if stop.is_set():
                return
            try:
                await asyncio.wait_for(stop.wait(), timeout=0.5 if not unavailable else 5)
            except TimeoutError:
                pass

    def close(self) -> None:
        with self._database_lock:
            if self._memory is not None:
                self._memory.close()
                self._memory = None

    def search(
        self, corp_id: str, actor_key: str, request_id: str, after_id: int | None,
    ) -> dict[str, object]:
        self.flush()
        now = time()
        scope = (corp_id, request_id, now - _RETENTION_SECONDS)
        where = "corp_id = ? AND request_id = ? AND occurred_at >= ?"
        with self._database_lock, self._database() as database, database:
            after: tuple[float, int] = (0.0, 0)
            if after_id is not None:
                anchor = database.execute(
                    f"SELECT occurred_at, id FROM request_events WHERE {where} AND id = ?",
                    (*scope, after_id),
                ).fetchone()
                if anchor is None:
                    raise InvalidRequestLogCursor()
                after = anchor
            latest = database.execute(
                f"SELECT id, occurred_at, payload FROM request_events WHERE {where} "
                "ORDER BY (payload ->> '$.kind' = 'directory') DESC, occurred_at DESC, id DESC "
                "LIMIT 1", scope,
            ).fetchone()
            stats = database.execute(
                f"""
                SELECT COUNT(*),
                       SUM(payload ->> '$.kind' = 'dingtalk'
                           AND json_type(payload, '$.retry') IN ('true', 'false')),
                       SUM(payload ->> '$.kind' = 'dingtalk' AND payload ->> '$.retry' = 1),
                       SUM(payload ->> '$.kind' = 'oa'
                           AND payload ->> '$.operation' = 'worker_attempt')
                FROM request_events WHERE {where}
                """,
                scope,
            ).fetchone()
            earlier_issue = None
            if latest:
                earlier_issue = database.execute(
                    f"""
                    SELECT id, occurred_at, payload FROM request_events
                    WHERE {where} AND id <> ? AND (
                        payload ->> '$.errorCode' <> '' OR payload ->> '$.status' >= 400
                        OR payload ->> '$.transportStatus' >= 400
                        OR (payload ->> '$.apiFamily' = 'signed_upload'
                            AND (payload ->> '$.transportStatus' < 200
                                 OR payload ->> '$.transportStatus' >= 300))
                        OR payload ->> '$.failureKind' IS NOT NULL
                        OR json_array_length(payload, '$.incompleteReasons') > 0
                    )
                    ORDER BY occurred_at DESC, id DESC LIMIT 1
                    """,
                    (*scope, latest[0]),
                ).fetchone()
            rows = database.execute(
                f"SELECT id, occurred_at, payload FROM request_events WHERE {where} "
                "AND (occurred_at, id) > (?, ?) ORDER BY occurred_at, id LIMIT ?",
                (*scope, *after, _PAGE_SIZE + 1),
            ).fetchall()
            page = rows[:_PAGE_SIZE]
            database.execute(
                "INSERT INTO request_search_audit "
                "(corp_id, actor_key, request_id, occurred_at, matches) VALUES (?, ?, ?, ?, ?)",
                (corp_id, actor_key, request_id, now, len(page)),
            )
            self._cleanup(database, now)
        return {
            "requestId": request_id,
            "latest": _response_event(latest) if latest else None,
            "earlierIssue": _response_event(earlier_issue) if earlier_issue else None,
            "activity": {
                "events": stats[0], "dingtalkAttempts": stats[1] or 0,
                "dingtalkRetries": stats[2] or 0, "oaAttempts": stats[3] or 0,
            },
            "events": [_response_event(row) for row in page],
            "nextAfterId": page[-1][0] if len(rows) > _PAGE_SIZE else None,
        }

    def has_employee_logs(self, corp_id: str, employee_id: str) -> bool:
        employee_key = self._employee_key(corp_id, employee_id)
        if employee_key is None:
            return False
        self.flush()
        with self._database_lock, self._database() as database:
            return database.execute(
                "SELECT 1 FROM request_events WHERE corp_id = ? AND occurred_at >= ? "
                "AND payload ->> '$._employeeKey' = ? LIMIT 1",
                (corp_id, time() - _RETENTION_SECONDS, employee_key),
            ).fetchone() is not None

    def list_requests(
        self, corp_id: str, actor_key: str, *, hours: int, category: str, outcome: str,
        cursor: RequestListCursor | None,
        employee_id: str | None = None,
    ) -> dict[str, object]:
        employee_key = self._employee_filter(corp_id, employee_id)
        self.flush()
        now = time()
        cutoff = now - hours * 3600
        with self._database_lock, self._database() as database, database:
            if cursor is None:
                snapshot_id = _request_snapshot(database)
                before = (now + 1, 2**63 - 1)
            else:
                snapshot_id = cursor.snapshot_id
                before = database.execute(
                    "SELECT occurred_at, id FROM request_events "
                    "WHERE corp_id = ? AND occurred_at >= ? AND id = ? "
                    "AND (? IS NULL OR payload ->> '$._employeeKey' = ?)",
                    (corp_id, cutoff, cursor.before_id, employee_key, employee_key),
                ).fetchone()
                if before is None or cursor.before_id > snapshot_id:
                    raise InvalidRequestLogCursor()
            rows = _request_summaries(
                database, corp_id, cutoff, snapshot_id, employee_key, category, outcome,
                before, _PAGE_SIZE + 1,
            )
            page = rows[:_PAGE_SIZE]
            filters = (hours, category, outcome)
            if employee_key:
                filters = (*filters, employee_key)
            self._audit_browse(database, corp_id, actor_key, "requests", filters, now, len(page))
        return {
            "items": [_response_summary(row) for row in page],
            "nextCursor": {"snapshotId": snapshot_id, "beforeId": page[-1][0]}
            if len(rows) > _PAGE_SIZE else None,
        }

    def list_system(
        self, corp_id: str, actor_key: str, *, hours: int, before_id: int | None,
    ) -> dict[str, object]:
        self.flush()
        now = time()
        with self._database_lock, self._database() as database, database:
            rows = _system_rows(database, now - hours * 3600, before_id, _PAGE_SIZE + 1)
            page = rows[:_PAGE_SIZE]
            self._audit_browse(database, corp_id, actor_key, "system", (hours,), now, len(page))
        return {
            "items": [_response_system_event(row) for row in page],
            "nextBeforeId": page[-1][0] if len(rows) > _PAGE_SIZE else None,
        }

    def export_requests(
        self, corp_id: str, actor_key: str, *, request_id: str | None = None,
        hours: int = 24, category: str = "all", outcome: str = "abnormal",
        employee_id: str | None = None,
    ) -> dict[str, object]:
        employee_key = self._employee_filter(corp_id, employee_id)
        self.flush()
        now = time()
        retained_since = now - _RETENTION_SECONDS
        scope = "request" if request_id is not None else "requests"
        with self._database_lock, self._database() as database, database:
            snapshot_id = _request_snapshot(database)
            groups: dict[str, dict[str, object]] = {}
            request_limit_reached = False
            if request_id is None:
                rows = _request_summaries(
                    database, corp_id, now - hours * 3600, snapshot_id, employee_key, category,
                    outcome, (now + 1, 2**63 - 1), _EXPORT_REQUESTS + 1,
                )
                request_limit_reached = len(rows) > _EXPORT_REQUESTS
                for row in rows[:_EXPORT_REQUESTS]:
                    groups[row[3]] = {"requestId": row[3], "summary": _response_summary(row)}
                filters = {"hours": hours, "category": category, "outcome": outcome,
                           "employeeFiltered": employee_id is not None}
                audit_filters = (hours, category, outcome, employee_key)
            else:
                groups[request_id] = {"requestId": request_id}
                filters = {"requestId": request_id}
                audit_filters = (request_id,)

            events_by_request: dict[str, list[dict[str, object]]] = {
                number: [] for number in groups
            }
            for number, group in groups.items():
                group["events"] = events_by_request[number]
            event_rows = database.execute(
                "SELECT id, occurred_at, payload, request_id FROM request_events "
                "WHERE corp_id = ? AND occurred_at >= ? AND id <= ? "
                "AND request_id IN (SELECT value FROM json_each(?)) "
                "ORDER BY occurred_at DESC, id DESC LIMIT ?",
                (corp_id, retained_since, snapshot_id, json.dumps(list(groups)),
                 _EXPORT_EVENTS + 1),
            ).fetchall()
            for row in reversed(event_rows[:_EXPORT_EVENTS]):
                events_by_request[row[3]].append(_response_event(row[:3]))
            self._audit_browse(
                database, corp_id, actor_key, f"export_{scope}", audit_filters, now,
                min(len(event_rows), _EXPORT_EVENTS),
            )
        return {
            "version": 1, "scope": scope, "generatedAt": _iso(now),
            "timelineRetainedSince": _iso(retained_since), "filters": filters,
            "requestLimitReached": request_limit_reached,
            "eventLimitReached": len(event_rows) > _EXPORT_EVENTS,
            "requests": list(groups.values()) if event_rows or request_id is None else [],
        }

    def export_system(self, corp_id: str, actor_key: str, *, hours: int) -> dict[str, object]:
        self.flush()
        now = time()
        with self._database_lock, self._database() as database, database:
            rows = _system_rows(database, now - hours * 3600, None, _EXPORT_EVENTS + 1)
            events = [_response_system_event(row) for row in rows[:_EXPORT_EVENTS]]
            self._audit_browse(
                database, corp_id, actor_key, "export_system", (hours,), now, len(events),
            )
        return {
            "version": 1, "scope": "system", "generatedAt": _iso(now), "filters": {"hours": hours},
            "eventLimitReached": len(rows) > _EXPORT_EVENTS, "systemEvents": events,
        }

    def _employee_filter(self, corp_id: str, employee_id: str | None) -> str | None:
        if employee_id is None:
            return None
        return self._employee_key(corp_id, employee_id) or ""

    def _audit_browse(
        self, database: sqlite3.Connection, corp_id: str, actor_key: str, view: str,
        filters: tuple, now: float, matches: int,
    ) -> None:
        database.execute(
            "INSERT INTO diagnostic_browse_audit "
            "(corp_id, actor_key, view, filters, occurred_at, matches) VALUES (?, ?, ?, ?, ?, ?)",
            (corp_id, actor_key, view, json.dumps(filters), now, matches),
        )
        self._cleanup(database, now)


def _iso(timestamp: float) -> str:
    return datetime.fromtimestamp(timestamp, UTC).isoformat()


def _request_snapshot(database: sqlite3.Connection) -> int:
    return database.execute("SELECT COALESCE(MAX(id), 0) FROM request_events").fetchone()[0]


def _request_summaries(
    database: sqlite3.Connection, corp_id: str, cutoff: float, snapshot_id: int,
    employee_key: str | None, category: str, outcome: str, before: tuple[float, int], limit: int,
) -> list[tuple[int, float, str, str, str, str]]:
    return database.execute(
        _REQUEST_LIST_ROWS,
        (corp_id, cutoff, snapshot_id, employee_key, employee_key,
         category, category, outcome, outcome, outcome, *before, limit),
    ).fetchall()


def _system_rows(
    database: sqlite3.Connection, cutoff: float, before_id: int | None, limit: int,
) -> list[tuple[int, str, int, float, float, float | None, int, str | None]]:
    return database.execute(
        "SELECT id, code, subject, first_at, last_at, resolved_at, occurrences, reason "
        "FROM system_incidents WHERE COALESCE(resolved_at, last_at) >= ? AND id < ? "
        "ORDER BY id DESC LIMIT ?",
        (cutoff, before_id or 2**63 - 1, limit),
    ).fetchall()


def _response_system_event(
    row: tuple[int, str, int, float, float, float | None, int, str | None],
) -> dict[str, object]:
    return {
        "id": row[0], "code": row[1], "year": row[2] or None, "firstAt": _iso(row[3]),
        "lastAt": _iso(row[4]), "resolvedAt": _iso(row[5]) if row[5] is not None else None,
        "occurrences": row[6], "reason": row[7],
    }


def _response_summary(row: tuple[int, float, str, str, str, str]) -> dict[str, object]:
    return _response_event(row[:3]) | {
        "requestId": row[3], "category": row[4], "outcome": row[5],
    }


def _response_event(row: tuple[int, float, str]) -> dict[str, object]:
    event_id, occurred_at, payload = row
    fields = json.loads(payload)
    fields.pop("_employeeKey", None)
    fields.pop("_previewKind", None)
    return {
        "id": event_id,
        "at": _iso(occurred_at),
        **fields,
    }


@dataclass(slots=True)
class _Scope:
    diagnostics: RequestDiagnostics | None
    request_id: str
    corp_id: str = ""
    employee_id: str | None = None


_scope: ContextVar[_Scope | None] = ContextVar("request_diagnostics_scope", default=None)


@contextmanager
def diagnostic_scope(
    diagnostics: RequestDiagnostics | None, request_id: str, *, corp_id: str = "",
    employee_id: str | None = None,
) -> Iterator[None]:
    token = _scope.set(_Scope(diagnostics, request_id, corp_id, employee_id))
    try:
        yield
    finally:
        _scope.reset(token)


def set_diagnostic_identity(corp_id: str, employee_id: str | None = None) -> None:
    scope = _scope.get()
    if scope is not None:
        scope.corp_id = corp_id
        scope.employee_id = employee_id


def record_diagnostic(kind: str, **fields: EventValue | None) -> None:
    scope = _scope.get()
    if scope is None or scope.diagnostics is None or not scope.corp_id:
        return
    scope.diagnostics.enqueue(scope.corp_id, scope.request_id, {
        "kind": kind, **{name: value for name, value in fields.items() if value is not None},
    }, employee_id=scope.employee_id)


class DiagnosticLogHandler(logging.Handler):
    """Project the connector's structured fields without using its message or URL."""

    _DINGTALK_LOGGERS = frozenset({
        "app.integrations.dingtalk.client", "app.integrations.dingtalk.usage",
    })
    _SOURCE_LOGGERS = frozenset({
        "app.services.oa.general_approval_browser",
        "app.services.reimbursement.reimbursement_options_reader",
    })
    logger_names = _DINGTALK_LOGGERS | _SOURCE_LOGGERS

    def emit(self, record: logging.LogRecord) -> None:
        if record.name in self._DINGTALK_LOGGERS:
            trigger = getattr(record, "api_trigger", None)
            api = getattr(record, "upstream_api", None)
            record_diagnostic(
                "dingtalk",
                operation=getattr(record, "upstream_operation", None),
                errorCode=getattr(record, "error_code", None),
                upstreamErrorCode=getattr(record, "upstream_error_code", None),
                upstreamSubcode=getattr(record, "upstream_subcode", None),
                upstreamRequestId=getattr(record, "upstream_request_id", None),
                status=getattr(record, "upstream_http_status", None),
                failureKind=getattr(record, "failure_kind", None),
                retry=getattr(record, "api_retry", None),
                trigger=trigger if trigger in _API_TRIGGERS else None,
                apiFamily=api if api in {"openapi", "oapi"} else None,
                durationMs=getattr(record, "duration_ms", None),
                transportStatus=getattr(record, "transport_status", None),
                level=record.levelname,
            )
        elif record.name in self._SOURCE_LOGGERS:
            source_id = getattr(record, "source_request_id", None)
            if is_request_id(source_id):
                record_diagnostic(
                    "source", operation=getattr(record, "upstream_operation", None),
                    sourceRequestId=source_id,
                )
            outcome = getattr(record, "cache_outcome", None)
            if outcome in _CACHE_OUTCOMES:
                record_diagnostic(
                    "cache", operation=getattr(record, "upstream_operation", None),
                    cacheOutcome=outcome,
                )
