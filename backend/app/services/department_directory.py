from __future__ import annotations

import asyncio
import json
import logging
from collections import deque
from hashlib import sha256
from time import perf_counter, time
from typing import TypedDict
from uuid import uuid4

from pydantic import FiniteFloat, TypeAdapter, ValidationError
from sqlalchemy import select, update
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Session, sessionmaker

from app.core.errors import ApiError
from app.core.request_diagnostics import record_diagnostic
from app.models.setting import Setting
from app.services.dingtalk import DepartmentIdentity, DingTalkService

logger = logging.getLogger(__name__)

_ROOT_ID = "1"
_SYNC_SECONDS = 180
_BATCH_SIZE = 4
_MAX_DEPARTMENTS = 5_000
_MAX_DEPTH = 64


class DepartmentRow(TypedDict):
    id: str
    name: str
    parentId: str


class DirectorySync(TypedDict):
    requestId: str
    expiresAt: FiniteFloat


class DirectoryState(TypedDict):
    items: list[DepartmentRow] | None
    version: str | None
    sync: DirectorySync | None
    error: str | None
    requestId: str | None


_DIRECTORY_STATE = TypeAdapter(DirectoryState)


def _key(corp_id: str) -> str:
    return f"department_directory:{sha256(corp_id.encode()).hexdigest()}"


def _read(database: Session, key: str) -> tuple[str | None, DirectoryState]:
    raw = database.scalar(select(Setting.value).where(Setting.key == key))
    if raw is not None:
        try:
            return raw, _DIRECTORY_STATE.validate_json(raw, strict=True)
        except ValidationError:
            # Keep the unreadable value for compare-and-swap when starting a fresh sync.
            pass
    return raw, {"items": None, "version": None, "sync": None, "error": None, "requestId": None}


def _status(state: DirectoryState) -> dict[str, object]:
    sync = state["sync"]
    expired = sync is not None and sync["expiresAt"] <= time()
    return {
        "items": state["items"],
        "version": state["version"],
        "syncing": sync is not None and not expired,
        "error": "部门同步已中断" if expired else state["error"],
        "requestId": sync["requestId"] if expired else state["requestId"],
    }


class DepartmentDirectory:
    """One persisted picker snapshot per company, replaced after a complete traversal."""

    def __init__(self, session_factory: sessionmaker[Session], dingtalk: DingTalkService):
        self._session_factory = session_factory
        self._dingtalk = dingtalk
        self._tasks: set[asyncio.Task[None]] = set()

    def status(self, database: Session, corp_id: str) -> dict[str, object]:
        _, state = _read(database, _key(corp_id))
        return _status(state)

    def labels(self, database: Session, corp_id: str, ids: list[str]) -> list[dict[str, str]]:
        _, state = _read(database, _key(corp_id))
        names = {item["id"]: item["name"] for item in state["items"] or ()}
        return [{"id": item, "name": names[item]} for item in dict.fromkeys(ids) if item in names]

    def start(self, corp_id: str, request_id: str, *, only_if_missing: bool) -> dict[str, object]:
        key = _key(corp_id)
        with self._session_factory() as database:
            while True:
                previous, state = _read(database, key)
                status = _status(state)
                if status["syncing"] or (
                    only_if_missing and (state["items"] is not None or status["error"])
                ):
                    return status
                state.update(
                    sync={"requestId": request_id, "expiresAt": time() + _SYNC_SECONDS + 15},
                    error=None,
                    requestId=None,
                )
                claimed = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
                database.rollback()
                statement = insert(Setting).values(key=key, value=claimed)
                statement = (
                    statement.on_conflict_do_nothing()
                    if previous is None
                    else statement.on_conflict_do_update(
                        index_elements=[Setting.key],
                        set_={"value": claimed},
                        where=Setting.value == previous,
                    )
                )
                won = database.execute(statement).rowcount == 1
                database.commit()
                if won:
                    break
        task = asyncio.create_task(self._run(key, claimed, state, request_id))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return _status(state)

    async def close(self) -> None:
        tasks = list(self._tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def _run(self, key: str, claimed: str, state: DirectoryState, request_id: str) -> None:
        started_at = perf_counter()
        error_code = None
        try:
            async with asyncio.timeout(_SYNC_SECONDS):
                items = await self._collect()
            state.update(items=items, version=uuid4().hex)
        except asyncio.CancelledError:
            error_code = "DIRECTORY_SYNC_INTERRUPTED"
            state.update(error="部门同步已中断", requestId=request_id)
            raise
        except TimeoutError:
            error_code = "DIRECTORY_SYNC_TIMEOUT"
            state.update(error="同步部门超时", requestId=request_id)
        except ApiError as exc:
            error_code = exc.code
            state.update(error=exc.message, requestId=request_id)
        except Exception as exc:
            error_code = "DIRECTORY_SYNC_FAILED"
            logger.error(
                "Department directory sync failed",
                extra={"error_type": type(exc).__name__},
            )
            state.update(error="暂时无法同步部门", requestId=request_id)
        finally:
            state["sync"] = None
            try:
                with self._session_factory() as database:
                    updated = database.execute(
                        update(Setting)
                        .where(Setting.key == key, Setting.value == claimed)
                        .values(
                            value=json.dumps(state, ensure_ascii=False, separators=(",", ":")),
                        ),
                    ).rowcount
                    database.commit()
                    if updated != 1:
                        error_code = "DIRECTORY_SYNC_INTERRUPTED"
            except Exception as exc:
                error_code = "DIRECTORY_SYNC_STORAGE"
                logger.error(
                    "Department directory sync result could not be saved",
                    extra={"error_type": type(exc).__name__},
                )
            record_diagnostic(
                "directory", operation="department_directory_sync", errorCode=error_code,
                durationMs=round((perf_counter() - started_at) * 1000, 2),
            )

    async def _collect(self) -> list[DepartmentRow]:
        seen = {_ROOT_ID}
        pending = deque([(_ROOT_ID, 0)])
        items: list[DepartmentRow] = []

        async def direct_children(parent_id: str) -> tuple[DepartmentIdentity, ...]:
            return await self._dingtalk.list_child_departments(int(parent_id))

        while pending:
            batch = [pending.popleft() for _ in range(min(len(pending), _BATCH_SIZE))]
            results = await asyncio.gather(
                *(direct_children(parent_id) for parent_id, _ in batch),
                return_exceptions=True,
            )
            for (parent_id, depth), children in zip(batch, results, strict=True):
                if isinstance(children, BaseException):
                    raise children
                for child in children:
                    if child.id in seen:
                        raise ApiError(
                            "DIRECTORY_TREE_INVALID",
                            "钉钉部门层级异常，未能完成同步",
                            502,
                        )
                    if len(items) >= _MAX_DEPARTMENTS or depth >= _MAX_DEPTH:
                        raise ApiError("DIRECTORY_TREE_LIMIT", "部门目录超过同步上限", 502)
                    seen.add(child.id)
                    items.append({"id": child.id, "name": child.name, "parentId": parent_id})
                    pending.append((child.id, depth + 1))
        return items
