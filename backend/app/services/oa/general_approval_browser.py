"""Bounded approval browsing reuse, never authorization or submission evidence."""

from __future__ import annotations

import asyncio
import json
import logging
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from copy import deepcopy
from dataclasses import dataclass, field, replace
from datetime import date
from time import monotonic, time
from typing import TypeAlias, cast
from uuid import uuid4

from app.core.errors import ApiError
from app.core.request_id import current_request_id
from app.core.security import token_hash
from app.integrations.dingtalk.workflow import (
    TEMPLATE_DIRECTORY_LIMIT_ERROR,
    DingTalkWorkflowClient,
    WorkflowApprovalSummary,
    WorkflowInstanceIdPage,
    WorkflowTemplateDirectoryInterrupted,
    WorkflowVisibleTemplate,
    template_directory_limit_error,
)
from app.services.oa.general_approvals import (
    ApprovalSearchPosition,
    approval_search_cursor_expired,
    approval_search_scope,
    approval_summary,
    approval_windows,
    directory_incomplete_reasons,
    find_general_approvals,
    read_approval_search_position,
    read_general_approval_directory,
    read_general_approval_id_page,
)

logger = logging.getLogger(__name__)
Directory: TypeAlias = tuple[tuple[WorkflowVisibleTemplate, ...], bool]
BrowseValue: TypeAlias = Directory | WorkflowApprovalSummary
IdPageKey: TypeAlias = tuple[str, int, int, int]
_MAX_REFRESH_SCOPES = 1024
_INCOMPLETE_ID_SCAN_REASONS = {"list", "limit", "pagination"}


@dataclass
class _Query:
    expires_at: float
    workflow: DingTalkWorkflowClient
    owner_key: str
    process_code: str
    cursor_generation: str
    excluded_codes: tuple[str, ...] = ()
    policy_revision: str = ""
    force_fresh: bool = False
    observation: object = field(default_factory=object)
    reused: bool = False
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    directory: tuple[tuple[WorkflowVisibleTemplate, ...], bool] | None = None
    directory_stale: bool = False
    directory_size: int = 0
    pages: dict[ApprovalSearchPosition, dict[str, object]] = field(default_factory=dict)
    id_pages: dict[IdPageKey, WorkflowInstanceIdPage] = field(default_factory=dict)
    id_pages_next_cursor: str | None = None
    id_snapshot: str | None = None
    size: int = 0

    def clear_pages(self) -> None:
        self.pages.clear()
        self.id_pages.clear()
        self.id_pages_next_cursor = None
        self.id_snapshot = None
        self.size = 0


@dataclass
class _SharedRead:
    expires_at: float
    workflow: DingTalkWorkflowClient
    owner_key: str
    process_code: str | None
    observation: object
    task: asyncio.Task[BrowseValue]
    source_request_id: str
    value: BrowseValue | None = None
    readers: int = 0
    size: int = 0


class GeneralApprovalBrowser:
    """Reuse successful result and ID pages for five minutes within a query.

    Signed pages remain session-scoped. A complete directory and verified employee
    summaries may be reused across sessions in the same application scope. All
    entries share a bounded budget and preserve their original five-minute expiry.
    """

    def __init__(
        self,
        *,
        clock: Callable[[], float] = monotonic,
        cursor_clock: Callable[[], float] = time,
        ttl_seconds: float = 300,
        max_queries: int = 16,
        max_bytes: int = 8 * 1024 * 1024,
        max_shared_reads: int = 1024,
    ) -> None:
        self._clock = clock
        self._cursor_clock = cursor_clock
        self._ttl = ttl_seconds
        self._max_queries = max_queries
        self._max_bytes = max_bytes
        self._max_shared_reads = max_shared_reads
        self._queries: OrderedDict[str, _Query] = OrderedDict()
        self._shared: OrderedDict[str, _SharedRead] = OrderedDict()
        self._default_cursor_generation = uuid4().hex
        self._refresh_generations: OrderedDict[tuple[str, str], str] = OrderedDict()

    async def find(
        self,
        workflow: DingTalkWorkflowClient,
        *,
        user_id: str,
        date_range: tuple[date, date],
        keyword: str,
        session_id: str,
        secret: str,
        application_scope: str = "",
        cursor: str | None = None,
        process_code: str = "",
        refresh: bool = False,
        excluded_codes: tuple[str, ...] = (),
        policy_revision: str = "",
    ) -> dict[str, object]:
        self._trim()
        scope = [application_scope, id(workflow)]
        owner_key = token_hash(json.dumps([*scope, user_id]), secret)
        if cursor and not process_code:
            raise ApiError(
                "GENERAL_APPROVAL_SEARCH_CURSOR_INVALID", "请选定审批类别后重新查询", 422
            )
        key = token_hash(
            json.dumps(
                [
                    application_scope,
                    session_id,
                    user_id,
                    [day.isoformat() for day in date_range],
                    keyword,
                    process_code,
                ]
            ),
            secret,
        )
        category_key = (owner_key, process_code)
        if refresh and not cursor:
            if process_code:
                self._refresh_generations[category_key] = uuid4().hex
                self._refresh_generations.move_to_end(category_key)
                if len(self._refresh_generations) > _MAX_REFRESH_SCOPES:
                    self._refresh_generations.popitem(last=False)
                    # Eviction must not make a cursor from before a refresh valid again.
                    self._default_cursor_generation = uuid4().hex
            # Refresh directory discovery and the selected category across sessions.
            # Other categories can reuse their pages after rechecking the directory.
            for old_key, old_query in list(self._queries.items()):
                if old_query.owner_key != owner_key:
                    continue
                if not old_query.process_code or old_query.process_code == process_code:
                    del self._queries[old_key]
                else:
                    old_query.directory_stale = True
            for old_key, entry in list(self._shared.items()):
                if entry.owner_key == owner_key and entry.process_code in (None, process_code):
                    del self._shared[old_key]
        cursor_generation = self._refresh_generations.get(
            category_key, self._default_cursor_generation,
        )
        cursor_scope = approval_search_scope(
            session_id=session_id, user_id=user_id, date_range=date_range, keyword=keyword,
            process_code=process_code, codes=(process_code,), secret=secret,
            generation=cursor_generation,
        )
        position = (
            read_approval_search_position(cursor, cursor_scope, secret, self._cursor_clock)
            if cursor else ApprovalSearchPosition()
        )
        query = self._queries.get(key)
        self._require_id_snapshot(query, position)
        if (
            query is None or query.workflow is not workflow or (refresh and not cursor)
            or query.cursor_generation != cursor_generation
            or (not cursor and query.policy_revision != policy_revision)
        ):
            query = _Query(
                self._clock() + self._ttl, workflow, owner_key, process_code, cursor_generation,
                excluded_codes=excluded_codes, policy_revision=policy_revision,
                force_fresh=refresh and not cursor,
            )
            self._queries[key] = query
        self._queries.move_to_end(key)
        self._trim()
        async with query.lock:
            # One running scan keeps its discovery policy. Later scans adopt the
            # latest settings without turning exclusions into access control.
            directory_key = token_hash(
                json.dumps([*scope, "directory", user_id, query.policy_revision]), secret,
            )
            # A waiter may acquire the lock after the original query expired.
            # Start a fresh observation, including its directory, before reuse.
            if query.expires_at <= self._clock():
                query.clear_pages()
                query.directory = None
                query.directory_size = 0
                query.expires_at = self._clock() + self._ttl
                query.observation = object()
                query.reused = False
                query.force_fresh = refresh and not cursor
            if (
                cursor and query.policy_revision != policy_revision
                and (
                    query.directory_stale
                    or (query.directory is None and (query.pages or query.id_pages))
                )
            ):
                raise ApiError(
                    "GENERAL_APPROVAL_SEARCH_CURSOR_INVALID",
                    "审批查询范围已变化，请重新查询",
                    422,
                )
            if query.directory is None or query.directory_stale:
                directory_error = None
                query.directory_stale = False
                query.directory = None
                query.directory_size = 0
                try:
                    directory_value, reused = await self._read_shared(
                        directory_key, key, query, owner_key,
                        lambda: read_general_approval_directory(workflow, user_id=user_id),
                    )
                    directory = cast(Directory, directory_value)
                    query.reused |= reused
                except WorkflowTemplateDirectoryInterrupted as exc:
                    directory = exc.templates, False
                    directory_error = exc.error
                if not query.directory_stale and (
                    directory[1]
                    or (
                        directory_error is not None
                        and directory_error.code == TEMPLATE_DIRECTORY_LIMIT_ERROR
                    )
                ):
                    query.directory = directory
                    query.directory_size = len(
                        json.dumps(
                            [[item.process_code, item.name] for item in directory[0]]
                        ).encode()
                    )
                    # Enforce the budget before a cursor error or cancellation can
                    # exit this request without reaching the result path below.
                    self._trim()
            else:
                directory = query.directory
                directory_error = None if directory[1] else template_directory_limit_error()
            available = {
                item.process_code: item.name or "未命名审批单"
                for item in directory[0] if item.process_code not in query.excluded_codes
            }
            if (
                self._clock() >= query.expires_at
                or not directory[1]
                or (process_code and process_code not in available)
            ):
                query.clear_pages()
            templates = {
                "templates": [
                    {"processCode": code, "name": name} for code, name in available.items()
                ]
            } if not cursor else {}
            self._require_id_snapshot(self._queries.get(key), position)
            reuse_id_pages = (
                query.id_snapshot is not None
                and (not cursor or position.id_snapshot is not None)
                and not query.directory_stale
                and self._queries.get(key) is query
                and self._clock() < query.expires_at
            )
            if position.id_snapshot is not None and not reuse_id_pages:
                raise approval_search_cursor_expired()
            page_key = replace(position, expires_at=None, id_snapshot=None)
            if (
                (reuse_id_pages or not process_code)
                and not query.directory_stale
                and page_key in query.pages
            ):
                if cursor:
                    read_approval_search_position(cursor, cursor_scope, secret, self._cursor_clock)
                self._log("hit")
                result = deepcopy(query.pages[page_key])
                if reuse_id_pages:
                    self._bind_snapshot_cursor(result, query, cursor_scope, secret)
                return {**result, **templates, "reused": True}
            self._log("miss")

            if process_code and not cursor and not reuse_id_pages:
                query.clear_pages()
            track_id_pages = (
                bool(process_code) and directory[1] and query.id_snapshot is None
                and (not cursor or cursor == query.id_pages_next_cursor)
            )
            live_refresh = query.force_fresh and (
                refresh or (cursor is not None and not reuse_id_pages)
            )
            new_id_pages: dict[IdPageKey, WorkflowInstanceIdPage] = {}

            async def read_id_page(
                code: str, start_time: int, end_time: int, next_token: int,
            ) -> WorkflowInstanceIdPage:
                id_key = (code, start_time, end_time, next_token)
                if reuse_id_pages:
                    query.reused = True
                    self._log("list_hit")
                    return query.id_pages[id_key]
                page = await read_general_approval_id_page(workflow, user_id, *id_key)
                if track_id_pages and (page.next_token is None or page.next_token > next_token):
                    new_id_pages[id_key] = page
                return page

            async def read_summary(instance_id: str) -> WorkflowApprovalSummary:
                summary_key = token_hash(
                    json.dumps([*scope, user_id, process_code, instance_id]), secret
                )
                value, reused = await self._read_shared(
                    summary_key, key, query, owner_key,
                    lambda: workflow.get_process_instance_summary(instance_id),
                    user_id=user_id, instance_id=instance_id, process_code=process_code,
                )
                query.reused |= reused and not live_refresh
                return cast(WorkflowApprovalSummary, value)

            if process_code:
                result = await find_general_approvals(
                    workflow,
                    user_id=user_id,
                    date_range=date_range,
                    keyword=keyword,
                    session_id=session_id,
                    secret=secret,
                    cursor=cursor,
                    process_code=process_code,
                    directory=directory,
                    directory_error=directory_error,
                    read_id_page=read_id_page,
                    read_summary=read_summary,
                    excluded_codes=query.excluded_codes,
                    cursor_clock=self._cursor_clock,
                    cursor_scope=cursor_scope,
                )
            else:
                directory_reasons = sorted(
                    directory_incomplete_reasons(directory[1], directory_error)
                )
                result = {
                    "items": [],
                    "complete": directory[1],
                    "incompleteReasons": directory_reasons,
                    "batchIncompleteReasons": directory_reasons,
                }
            result.pop("templates", None)
            result["queryPolicy"] = {
                "revision": query.policy_revision,
                "restricted": bool(query.excluded_codes),
                "excludedTemplateCount": len(query.excluded_codes),
            }
            if (
                directory[1]
                and not query.directory_stale
                and self._queries.get(key) is query
                and self._clock() < query.expires_at
            ):
                reasons = cast(list[str], result["incompleteReasons"])
                if _INCOMPLETE_ID_SCAN_REASONS.intersection(reasons):
                    if track_id_pages or reuse_id_pages:
                        query.clear_pages()
                elif track_id_pages:
                    for id_key, page in new_id_pages.items():
                        query.id_pages[id_key] = page
                        query.size += len(
                            json.dumps([id_key, page.instance_ids, page.next_token]).encode()
                        )
                    query.id_pages_next_cursor = cast(str | None, result.get("nextCursor"))
                    if query.id_pages_next_cursor is None:
                        # Do not combine old offsets with live pages after an interrupted scan.
                        last_window = approval_windows(*date_range)[-1]
                        complete_id_scan = any(
                            (first, last) == last_window and page.next_token is None
                            for (_, first, last, _), page in new_id_pages.items()
                        )
                        if complete_id_scan:
                            query.id_snapshot = uuid4().hex
                        else:
                            query.clear_pages()
                if (
                    not reasons
                    and page_key not in query.pages
                    and (not process_code or track_id_pages or reuse_id_pages)
                ):
                    query.pages[page_key] = deepcopy(result)
                    query.size += len(json.dumps(result, ensure_ascii=False).encode())
            if reuse_id_pages:
                self._bind_snapshot_cursor(result, query, cursor_scope, secret)
            self._trim()
            return {**result, **templates, "reused": query.reused}

    def _require_id_snapshot(
        self, query: _Query | None, position: ApprovalSearchPosition,
    ) -> None:
        if position.id_snapshot is not None and (
            query is None
            or query.id_snapshot != position.id_snapshot
            or self._clock() >= query.expires_at
        ):
            raise approval_search_cursor_expired()

    def _bind_snapshot_cursor(
        self, result: dict[str, object], query: _Query, cursor_scope: str, secret: str,
    ) -> None:
        cursor = result.get("nextCursor")
        if isinstance(cursor, str):
            position = ApprovalSearchPosition.decode(cursor, cursor_scope, secret)
            remaining = max(0, query.expires_at - self._clock())
            snapshot_expiry = int(self._cursor_clock() + remaining)
            result["nextCursor"] = replace(
                position, id_snapshot=query.id_snapshot,
                expires_at=min(position.expires_at or snapshot_expiry, snapshot_expiry),
            ).encode(cursor_scope, secret)

    async def _read_shared(
        self,
        key: str,
        query_key: str,
        query: _Query,
        owner_key: str,
        read: Callable[[], Awaitable[BrowseValue]],
        *,
        user_id: str = "",
        instance_id: str = "",
        process_code: str | None = None,
    ) -> tuple[BrowseValue, bool]:
        self._trim()
        if self._queries.get(query_key) is not query:
            # An older request can finish for its caller without replacing a
            # shared entry already published by a newer refresh.
            return await read(), False
        entry = self._shared.get(key)
        fresh = process_code is not None and query.force_fresh
        if entry is not None and fresh and entry.observation is not query.observation:
            entry = None
        if entry is not None:
            self._shared.move_to_end(key)
            # A new page cache must not give an older shared value another TTL.
            query.expires_at = min(query.expires_at, entry.expires_at)
            if entry.value is not None:
                self._log("read_hit")
                return entry.value, True
        else:
            entry = _SharedRead(
                self._clock() + self._ttl, query.workflow, owner_key, process_code,
                query.observation,
                asyncio.create_task(read()), current_request_id(),
            )
            self._shared[key] = entry
        entry.readers += 1
        task = entry.task
        self._trim()
        try:
            try:
                value = await asyncio.shield(task)
            except ApiError:
                self._log_shared_failure(entry)
                raise
            if isinstance(value, tuple) and not value[1]:
                self._log_shared_failure(entry)
            if (
                self._shared.get(key) is entry
                and self._queries.get(query_key) is query
                and self._clock() < min(entry.expires_at, query.expires_at)
            ):
                if isinstance(value, tuple):
                    cacheable = value[1]
                    payload = [[item.process_code, item.name] for item in value[0]]
                else:
                    cacheable = (
                        value.instance_id == instance_id and value.originator_user_id == user_id
                    )
                    payload = [value.originator_user_id, approval_summary(value)]
                if cacheable:
                    entry.value = value
                    entry.size = len(json.dumps(payload, ensure_ascii=False).encode())
            return value, False
        finally:
            entry.readers -= 1
            if entry.readers == 0 and entry.value is None:
                if self._shared.get(key) is entry:
                    del self._shared[key]
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            self._trim()

    @staticmethod
    def _log_shared_failure(entry: _SharedRead) -> None:
        if entry.source_request_id and entry.source_request_id != current_request_id():
            logger.warning("Shared DingTalk approval read failed", extra={
                "source_request_id": entry.source_request_id,
                "upstream_operation": (
                    "workflow_template_list"
                    if entry.process_code is None else "workflow_instance_read"
                ),
            })

    def _trim(self) -> None:
        now = self._clock()
        for key, query in list(self._queries.items()):
            if query.expires_at <= now and not query.lock.locked():
                del self._queries[key]
        for key, entry in list(self._shared.items()):
            if entry.expires_at <= now:
                del self._shared[key]
        while len(self._shared) > self._max_shared_reads:
            self._shared.popitem(last=False)
        while self._queries and (
            len(self._queries) > self._max_queries
            or self._cache_size() > self._max_bytes
        ):
            self._queries.popitem(last=False)
        while self._shared and self._cache_size() > self._max_bytes:
            self._shared.popitem(last=False)

    def _cache_size(self) -> int:
        return sum(query.size + query.directory_size for query in self._queries.values()) + sum(
            entry.size for entry in self._shared.values()
        )

    @staticmethod
    def _log(outcome: str) -> None:
        logger.info(
            "Approval browse reuse",
            extra={
                "upstream_operation": "general_approval_browse",
                "cache_outcome": outcome,
            },
        )
