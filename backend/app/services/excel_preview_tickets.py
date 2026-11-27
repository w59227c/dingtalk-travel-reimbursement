from __future__ import annotations

import base64
import json
from collections import OrderedDict
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from hashlib import sha256

from app.core.errors import ApiError
from app.core.security import random_token, token_hash, tokens_match

_TICKET_VERSION = 1
_MAX_TICKET_LENGTH = 2048
_MAX_TICKET_LIFETIME = timedelta(minutes=5)
_FAILURE_READ_GRACE = timedelta(seconds=90)
_MAX_PREVIEW_FAILURES = 256


class InvalidExcelPreviewTicket(ValueError):
    """The native download credential is malformed, expired, or untrusted."""


@dataclass(frozen=True, slots=True)
class ExcelPreviewTicket:
    draft_id: str
    expected_revision: int
    session_id_hash: str
    expires_at: datetime
    reimbursement_context: str | None = None
    history: bool = False


class ExpiredExcelPreviewTicket(InvalidExcelPreviewTicket):
    """A verified ticket that can still identify a failed download."""

    def __init__(self, ticket: ExcelPreviewTicket) -> None:
        super().__init__("ticket has expired")
        self.ticket = ticket


class NativeExcelPreviewFailures:
    """Short-lived diagnostics for native downloads that cannot return JSON to the page."""

    def __init__(self) -> None:
        self._failures: OrderedDict[str, tuple[datetime, dict[str, str]]] = OrderedDict()

    def remember(
        self, token: str, ticket: ExcelPreviewTicket, error: ApiError, request_id: str,
    ) -> None:
        self._prune()
        deadline = ticket.expires_at + _FAILURE_READ_GRACE
        if deadline <= datetime.now(UTC):
            return
        key = sha256(token.encode()).hexdigest()
        self._failures[key] = (deadline, {
            "code": error.code, "message": error.message, "requestId": request_id,
        })
        self._failures.move_to_end(key)
        if len(self._failures) > _MAX_PREVIEW_FAILURES:
            self._failures.popitem(last=False)

    def read(self, token: str) -> dict[str, str] | None:
        self._prune()
        entry = self._failures.get(sha256(token.encode()).hexdigest())
        return entry[1] if entry else None

    def discard(self, token: str) -> None:
        self._failures.pop(sha256(token.encode()).hexdigest(), None)

    def _prune(self) -> None:
        now = datetime.now(UTC)
        for key, (expires_at, _) in list(self._failures.items()):
            if expires_at <= now:
                del self._failures[key]


def issue_excel_preview_ticket(
    *,
    draft_id: str,
    expected_revision: int,
    session_id_hash: str,
    secret: str,
    lifetime: timedelta = timedelta(seconds=60),
    now: datetime | None = None,
    reimbursement_context: str | None = None,
    history: bool = False,
) -> str:
    issued_at = _as_utc(now or datetime.now(UTC))
    if not draft_id or len(draft_id) > 128:
        raise ValueError("draft_id is invalid")
    if (
        isinstance(expected_revision, bool)
        or not isinstance(expected_revision, int)
        or expected_revision < 1
    ):
        raise ValueError("expected_revision is invalid")
    if len(session_id_hash) != 64:
        raise ValueError("session_id_hash is invalid")
    if lifetime <= timedelta(0) or lifetime > _MAX_TICKET_LIFETIME:
        raise ValueError("ticket lifetime is invalid")
    payload = {
        "v": _TICKET_VERSION,
        "d": draft_id,
        "r": expected_revision,
        "s": session_id_hash,
        "e": int((issued_at + lifetime).timestamp()),
        "n": random_token(),
    }
    if reimbursement_context is not None:
        payload["c"] = reimbursement_context
    if history:
        payload["h"] = True
    encoded = _encode_payload(payload)
    return f"{encoded}.{token_hash(encoded, secret)}"


def verify_excel_preview_ticket(
    token: str,
    *,
    secret: str,
    now: datetime | None = None,
    for_failure_lookup: bool = False,
) -> ExcelPreviewTicket:
    checked_at = _as_utc(now or datetime.now(UTC))
    if not token or len(token) > _MAX_TICKET_LENGTH:
        raise InvalidExcelPreviewTicket("ticket is missing or too long")
    try:
        encoded, signature = token.split(".")
    except ValueError:
        raise InvalidExcelPreviewTicket("ticket shape is invalid") from None
    if len(signature) != 64 or not tokens_match(encoded, signature, secret):
        raise InvalidExcelPreviewTicket("ticket signature is invalid")
    try:
        payload = json.loads(_decode_payload(encoded))
    except (UnicodeDecodeError, ValueError):
        raise InvalidExcelPreviewTicket("ticket payload is invalid") from None
    if not isinstance(payload, dict) or set(payload).difference({"c", "h"}) != {
        "v",
        "d",
        "r",
        "s",
        "e",
        "n",
    }:
        raise InvalidExcelPreviewTicket("ticket claims are invalid")
    version = payload["v"]
    draft_id = payload["d"]
    revision = payload["r"]
    session_id_hash = payload["s"]
    expires_at_seconds = payload["e"]
    nonce = payload["n"]
    reimbursement_context = payload.get("c")
    history = payload.get("h", False)
    if not isinstance(history, bool) or (history and reimbursement_context is not None):
        raise InvalidExcelPreviewTicket("ticket history scope is invalid")
    if "c" in payload and not (isinstance(reimbursement_context, str) and reimbursement_context):
        raise InvalidExcelPreviewTicket("ticket reimbursement context is invalid")
    if version != _TICKET_VERSION:
        raise InvalidExcelPreviewTicket("ticket version is invalid")
    if not isinstance(draft_id, str) or not draft_id or len(draft_id) > 128:
        raise InvalidExcelPreviewTicket("ticket draft is invalid")
    if isinstance(revision, bool) or not isinstance(revision, int) or revision < 1:
        raise InvalidExcelPreviewTicket("ticket revision is invalid")
    if not isinstance(session_id_hash, str) or len(session_id_hash) != 64:
        raise InvalidExcelPreviewTicket("ticket session is invalid")
    if (
        isinstance(expires_at_seconds, bool)
        or not isinstance(expires_at_seconds, int)
        or not isinstance(nonce, str)
        or len(nonce) < 32
    ):
        raise InvalidExcelPreviewTicket("ticket expiry is invalid")
    expires_at = datetime.fromtimestamp(expires_at_seconds, UTC)
    if expires_at <= checked_at - _FAILURE_READ_GRACE:
        raise InvalidExcelPreviewTicket("ticket has expired")
    if expires_at - checked_at > _MAX_TICKET_LIFETIME:
        raise InvalidExcelPreviewTicket("ticket expiry is invalid")
    ticket = ExcelPreviewTicket(
        draft_id=draft_id,
        expected_revision=revision,
        session_id_hash=session_id_hash,
        expires_at=expires_at,
        reimbursement_context=reimbursement_context,
        history=history,
    )
    if expires_at <= checked_at and not for_failure_lookup:
        raise ExpiredExcelPreviewTicket(ticket)
    return ticket


def _encode_payload(payload: dict[str, object]) -> str:
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _decode_payload(value: str) -> str:
    padding = "=" * (-len(value) % 4)
    return base64.b64decode(
        f"{value}{padding}",
        altchars=b"-_",
        validate=True,
    ).decode("utf-8")


def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)
