from __future__ import annotations

import json
import logging
import sys
from datetime import UTC, datetime

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.request_diagnostics import DiagnosticLogHandler, diagnostic_exception_type
from app.core.request_id import current_request_id


def safe_lifespan_failures(app: ASGIApp) -> ASGIApp:
    """Keep Starlette's pre-rendered traceback out of the server's log message."""
    async def middleware(scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "lifespan":
            await app(scope, receive, send)
            return

        async def send_status(message: Message) -> None:
            event = message["type"]
            if event in ("lifespan.startup.failed", "lifespan.shutdown.failed"):
                error = sys.exception()
                kind = diagnostic_exception_type(error) if isinstance(error, Exception) else None
                logging.getLogger(__name__).error(event, extra={"exception_type": kind})
                message = {"type": event, "message": ""}
            await send(message)

        await app(scope, receive, send_status)

    return middleware


class JsonFormatter(logging.Formatter):
    """Small structured formatter that only emits an explicit safe field set."""

    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, object] = {
            "timestamp": datetime.now(UTC).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
        }
        request_id = getattr(record, "request_id", "") or current_request_id()
        if request_id:
            payload["requestId"] = request_id
        for key in ("method", "path", "status_code", "duration_ms"):
            if hasattr(record, key):
                payload[key] = getattr(record, key)
        if hasattr(record, "exception_type"):
            payload["exceptionType"] = record.exception_type
        elif record.exc_info and record.exc_info[0]:
            payload["exceptionType"] = record.exc_info[0].__name__
        for attribute, field_name in (
            ("error_code", "errorCode"),
            ("upstream", "upstream"),
            ("upstream_api", "upstreamApi"),
            ("upstream_operation", "upstreamOperation"),
            ("upstream_http_status", "upstreamHttpStatus"),
            ("transport_status", "transportStatus"),
            ("upstream_error_code", "upstreamErrorCode"),
            ("upstream_subcode", "upstreamSubcode"),
            ("upstream_request_id", "upstreamRequestId"),
            ("source_request_id", "sourceRequestId"),
            ("failure_kind", "failureKind"),
            ("api_trigger", "apiTrigger"),
            ("api_retry", "apiRetry"),
            ("api_attempt_count", "apiAttemptCount"),
            ("cache_outcome", "cacheOutcome"),
        ):
            if hasattr(record, attribute):
                payload[field_name] = getattr(record, attribute)
        return json.dumps(payload, ensure_ascii=False, separators=(",", ":"))


def configure_logging(level: str) -> None:
    handler = logging.StreamHandler()
    handler.setFormatter(JsonFormatter())
    handler.setLevel(level)
    root = logging.getLogger()
    root.handlers.clear()
    root.addHandler(handler)
    root.addHandler(DiagnosticLogHandler())
    root.setLevel(level)
    # These events must reach the indexed handler even when console output
    # is limited to warnings or errors.
    for name in DiagnosticLogHandler.logger_names:
        logging.getLogger(name).setLevel(logging.DEBUG)

    # Uvicorn normally keeps a non-propagating handler that prints traceback
    # exception bodies, including SQL bound parameters. Use the same safe
    # formatter for ASGI failures as for application failures.
    for name in ("uvicorn", "uvicorn.error"):
        logger = logging.getLogger(name)
        logger.handlers.clear()
        logger.propagate = True
        logger.setLevel(level)
    logging.getLogger("uvicorn.access").disabled = True

    # httpx logs full request URLs at INFO. DingTalk's legacy OAPI carries the
    # application access token in the query string, so those records must never
    # reach the application handler even when our own log level is DEBUG.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
