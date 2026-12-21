from collections.abc import Awaitable
from typing import TypeVar

import anyio
from fastapi import Request

from app.core.errors import ApiError


async def _cancel_on_disconnect(request: Request, scope: anyio.CancelScope) -> None:
    while (await request.receive())["type"] != "http.disconnect":
        pass
    scope.cancel()


_Result = TypeVar("_Result")


async def run_until_disconnect(
    request: Request, operation: Awaitable[_Result], cancelled: ApiError,
) -> _Result:
    failure: Exception | None = None
    async with anyio.create_task_group() as tasks:
        tasks.start_soon(_cancel_on_disconnect, request, tasks.cancel_scope)
        try:
            return await operation
        except Exception as exc:
            # Keep the original error available for the existing HTTP error mapping.
            failure = exc
        finally:
            tasks.cancel_scope.cancel()
    if failure is not None:
        raise failure
    raise cancelled
