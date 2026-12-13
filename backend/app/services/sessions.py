from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass
from datetime import timedelta
from threading import Lock
from time import monotonic
from typing import Annotated

from fastapi import Depends, Header, Request, status
from sqlalchemy import delete, inspect, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session, sessionmaker
from starlette.concurrency import run_in_threadpool

from app.core.config import Settings
from app.core.errors import ApiError
from app.core.request_diagnostics import set_diagnostic_identity
from app.core.security import random_token, token_hash, tokens_match
from app.database.session import get_db
from app.models.session import UserSession, utc_now
from app.services.application_settings import get_additional_admin_ids, get_admin_department_ids
from app.services.dingtalk import DepartmentIdentity, DingTalkIdentity


@dataclass(frozen=True, slots=True)
class CurrentSession:
    record: UserSession
    departments: tuple[DepartmentIdentity, ...]
    beneficiary: DingTalkIdentity | None = None
    beneficiary_department: DepartmentIdentity | None = None
    reimbursement_context: str | None = None
    reimbursement_operator_department_ids: tuple[str, ...] = ()

    @property
    def reimbursement_user_id(self) -> str:
        return self.beneficiary.user_id if self.beneficiary else self.record.dingtalk_user_id

    @property
    def reimbursement_union_id(self) -> str:
        return self.beneficiary.union_id if self.beneficiary else self.record.dingtalk_union_id

    @property
    def reimbursement_name(self) -> str:
        return self.beneficiary.name if self.beneficiary else self.record.name

    @property
    def reimbursement_department_id(self) -> str | None:
        if self.beneficiary:
            return self.beneficiary_department.id if self.beneficiary_department else None
        return self.record.current_department_id

    @property
    def reimbursement_department_name(self) -> str | None:
        if self.beneficiary:
            return self.beneficiary_department.name if self.beneficiary_department else None
        return self.record.current_department_name

    @property
    def reimbursement_departments(self) -> tuple[DepartmentIdentity, ...]:
        if self.beneficiary:
            return selectable_departments(self.beneficiary.departments)
        return self.departments

    @property
    def reimbursement_operator_user_id(self) -> str | None:
        return self.record.dingtalk_user_id if self.beneficiary else None


@dataclass(frozen=True, slots=True)
class SessionIdentity:
    """Keep the authenticated identity across work that releases the transaction."""

    session_id_hash: str
    corp_id: str
    user_id: str
    union_id: str

    @classmethod
    def from_record(cls, record: UserSession) -> SessionIdentity:
        union_id = record.dingtalk_union_id
        if not union_id or not union_id.strip():
            raise ApiError("UNAUTHORIZED", "登录身份数据已更新，请重新进入", 401)
        return cls(
            record.session_id_hash, record.corp_id, record.dingtalk_user_id, union_id,
        )

    def require_active(self, database: Session) -> UserSession:
        identity = database.scalar(
            select(UserSession).where(
                UserSession.session_id_hash == self.session_id_hash,
                UserSession.corp_id == self.corp_id,
                UserSession.dingtalk_user_id == self.user_id,
                UserSession.dingtalk_union_id == self.union_id,
                UserSession.expires_at > utc_now(),
            )
        )
        if identity is None:
            raise ApiError("UNAUTHORIZED", "登录状态已失效，请重新进入", 401)
        return identity


class SessionCleanupGate:
    """Limit opportunistic expiry cleanup without a scheduler or worker thread."""

    def __init__(self, interval_seconds: int) -> None:
        self._interval_seconds = interval_seconds
        self._last_completed_at = 0.0
        self._lock = Lock()

    def mark_completed(self) -> None:
        with self._lock:
            self._last_completed_at = monotonic()

    def run_if_due(self, action: Callable[[], None]) -> bool:
        now = monotonic()
        if now - self._last_completed_at < self._interval_seconds:
            return False
        if not self._lock.acquire(blocking=False):
            return False
        try:
            now = monotonic()
            if now - self._last_completed_at < self._interval_seconds:
                return False
            action()
            self._last_completed_at = monotonic()
            return True
        finally:
            self._lock.release()


def _configured_settings(request: Request) -> Settings:
    return request.app.state.settings


def selectable_departments(
    departments: tuple[DepartmentIdentity, ...],
) -> tuple[DepartmentIdentity, ...]:
    """Return ordered, unambiguous departments available to reimbursement users."""

    result: list[DepartmentIdentity] = []
    seen_ids: set[str] = set()
    seen_names: set[str] = set()
    for department in departments:
        department_id = department.id.strip()
        department_name = department.name.strip()
        if (
            not department_id
            or not department_name
            or department_name.startswith("其他")
            or department_id in seen_ids
            or department_name in seen_names
        ):
            continue
        seen_ids.add(department_id)
        seen_names.add(department_name)
        result.append(DepartmentIdentity(department_id, department_name))
    return tuple(result)


def serialize_departments(departments: tuple[DepartmentIdentity, ...]) -> str:
    return json.dumps(
        [
            {"id": item.id, "name": item.name}
            for item in departments
        ],
        ensure_ascii=False,
        separators=(",", ":"),
    )


def deserialize_directory_departments(raw: str) -> tuple[DepartmentIdentity, ...]:
    try:
        values = json.loads(raw)
        return tuple(
            DepartmentIdentity(id=str(item["id"]).strip(), name=str(item["name"]).strip())
            for item in values
            if isinstance(item, dict) and item.get("id") and item.get("name")
        )
    except (TypeError, ValueError, KeyError):
        return ()


def deserialize_departments(raw: str) -> tuple[DepartmentIdentity, ...]:
    return selectable_departments(deserialize_directory_departments(raw))


def session_directory_department_ids(record: UserSession) -> tuple[str, ...]:
    return tuple(item.id for item in deserialize_directory_departments(record.departments_json))


def purge_expired_sessions(database: Session) -> None:
    bind = database.get_bind()
    if not inspect(bind).has_table(UserSession.__tablename__):
        return
    database.execute(delete(UserSession).where(UserSession.expires_at <= utc_now()))
    database.commit()


def delete_session(session_factory: sessionmaker[Session], session_id_hash: str) -> None:
    with session_factory.begin() as database:
        database.execute(delete(UserSession).where(UserSession.session_id_hash == session_id_hash))


def require_fresh_active_file_session(
    session_factory: sessionmaker[Session],
    settings: Settings,
    session_id_hash: str,
) -> None:
    """Revalidate file access from SQLite after acquiring the file lease.

    The request dependency may still hold an ORM identity loaded before a
    concurrent logout. A short-lived Session plus a scalar SQL query ensures
    that file access observes the committed session row as it exists now.
    """

    with session_factory() as database:
        active_union_id = database.scalar(
            select(UserSession.dingtalk_union_id).where(
                UserSession.session_id_hash == session_id_hash,
                UserSession.corp_id == settings.dingtalk_corp_id,
                UserSession.expires_at > utc_now(),
            )
        )
    if not str(active_union_id or "").strip():
        raise ApiError("UNAUTHORIZED", "登录状态已失效，请重新进入", 401)


def create_session(
    database: Session,
    settings: Settings,
    identity: DingTalkIdentity,
    existing_cookie: str | None,
) -> tuple[UserSession, str, str]:
    departments = selectable_departments(identity.departments)
    if existing_cookie:
        existing = database.get(
            UserSession,
            token_hash(existing_cookie, settings.session_secret),
        )
        if existing is not None:
            database.delete(existing)

    session_token = random_token()
    csrf_token = _csrf_token_for_session(settings, session_token)
    now = utc_now()
    selected = departments[0] if len(departments) == 1 else None
    record = UserSession(
        session_id_hash=token_hash(session_token, settings.session_secret),
        dingtalk_user_id=identity.user_id,
        dingtalk_union_id=identity.union_id,
        name=identity.name,
        corp_id=settings.dingtalk_corp_id,
        departments_json=serialize_departments(identity.departments),
        current_department_id=selected.id if selected else None,
        current_department_name=selected.name if selected else None,
        csrf_token_hash=token_hash(csrf_token, settings.session_secret),
        is_admin=identity.user_id in (
            settings.admin_ids | get_additional_admin_ids(database, settings.dingtalk_corp_id)
        ),
        created_at=now,
        expires_at=now + timedelta(minutes=settings.session_ttl_minutes),
        last_seen_at=now,
    )
    database.add(record)
    database.commit()
    database.refresh(record)
    return record, session_token, csrf_token


def _csrf_token_for_session(settings: Settings, session_token: str) -> str:
    """Derive one stable CSRF token per login session.

    Rotating the token from ``GET /me`` invalidated other DingTalk tabs that
    shared the same HttpOnly session cookie. The session token already rotates
    on login, so deriving the CSRF value from it keeps separate login sessions
    isolated without introducing a cross-tab race.
    """

    return token_hash(f"csrf:{session_token}", settings.session_secret)


def get_session_csrf(
    database: Session,
    settings: Settings,
    record: UserSession,
    session_token: str,
) -> str:
    csrf_token = _csrf_token_for_session(settings, session_token)
    expected_hash = token_hash(csrf_token, settings.session_secret)
    if not tokens_match(csrf_token, record.csrf_token_hash, settings.session_secret):
        # Transparently migrate sessions created before stable CSRF tokens were
        # introduced. This write happens once, not on every /me request.
        record.csrf_token_hash = expected_hash
        database.commit()
    return csrf_token


def session_payload(
    current: CurrentSession, csrf_token: str, *, can_delegate: bool = False,
    is_admin: bool | None = None,
) -> dict[str, object]:
    record = current.record
    payload = {
        "user": {
            "userId": current.reimbursement_user_id,
            "name": current.reimbursement_name,
        },
        "departments": [
            {"id": item.id, "name": item.name} for item in current.reimbursement_departments
        ],
        "selectedDepartment": (
            {
                "id": current.reimbursement_department_id,
                "name": current.reimbursement_department_name,
            }
            if current.reimbursement_department_id and current.reimbursement_department_name
            else None
        ),
        "isAdmin": record.is_admin if is_admin is None else is_admin,
        "csrfToken": csrf_token,
    }
    if can_delegate:
        payload["canDelegateReimbursements"] = True
    if current.beneficiary:
        payload["operator"] = {"userId": record.dingtalk_user_id, "name": record.name}
        payload["reimbursementContext"] = current.reimbursement_context
    return payload


def get_current_session(
    request: Request,
    database: Annotated[Session, Depends(get_db)],
) -> CurrentSession:
    settings = _configured_settings(request)
    cleanup_gate: SessionCleanupGate = request.app.state.session_cleanup_gate
    cleanup_gate.run_if_due(lambda: purge_expired_sessions(database))
    cookie = request.cookies.get(settings.session_cookie_name)
    if not cookie:
        raise ApiError("UNAUTHORIZED", "请从公司钉钉工作台进入本应用", 401)
    record = database.get(UserSession, token_hash(cookie, settings.session_secret))
    now = utc_now()
    if record is None:
        raise ApiError("UNAUTHORIZED", "登录状态已失效，请重新进入", 401)
    if record.expires_at <= now:
        database.delete(record)
        database.commit()
        raise ApiError("UNAUTHORIZED", "登录状态已过期，请重新进入", 401)
    if record.corp_id != settings.dingtalk_corp_id:
        database.delete(record)
        database.commit()
        raise ApiError("INVALID_CORP_CONTEXT", "当前登录不属于本公司应用", 401)
    if not str(record.dingtalk_union_id or "").strip():
        database.delete(record)
        database.commit()
        raise ApiError("UNAUTHORIZED", "登录身份数据已更新，请重新进入", 401)
    set_diagnostic_identity(record.corp_id, record.dingtalk_user_id)
    changed = False
    current_admin = record.dingtalk_user_id in (
        settings.admin_ids | get_additional_admin_ids(database, record.corp_id)
    )
    if record.is_admin != current_admin:
        # The database column is only a cache for inspection. Authorization is
        # always re-derived from current configuration on every session load.
        record.is_admin = current_admin
        changed = True
    if (now - record.last_seen_at).total_seconds() >= 300:
        record.last_seen_at = now
        changed = True
    departments = deserialize_departments(record.departments_json)
    selected_is_valid = any(
        item.id == record.current_department_id
        and item.name == record.current_department_name
        for item in departments
    )
    if (record.current_department_id or record.current_department_name) and not selected_is_valid:
        record.current_department_id = None
        record.current_department_name = None
        changed = True
    if changed:
        database.commit()
    return CurrentSession(record=record, departments=departments)


def get_read_session(request: Request) -> CurrentSession:
    """Authenticate without holding a connection until the handler runs.

    FastAPI schedules dependencies and synchronous routes separately. If each
    waiting request holds its login connection, the next wave of logins can
    occupy every worker waiting for one. The detached record is read-only.
    Writers using it must revalidate the login in their own transaction.
    """
    with request.app.state.database_session_factory() as database:
        return get_current_session(request, database)


def read_diagnostic_identity(request: Request) -> tuple[str, str | None]:
    """Attribute a pre-routing rejection only if its session is still valid."""
    settings = _configured_settings(request)
    cookie = request.cookies.get(settings.session_cookie_name)
    if not cookie:
        return "", None
    try:
        with request.app.state.database_session_factory() as database:
            identity = database.execute(
                select(UserSession.corp_id, UserSession.dingtalk_user_id).where(
                    UserSession.session_id_hash == token_hash(cookie, settings.session_secret),
                    UserSession.expires_at > utc_now(),
                    UserSession.corp_id == settings.dingtalk_corp_id,
                    UserSession.dingtalk_union_id.is_not(None),
                    UserSession.dingtalk_union_id != "",
                )
            ).one_or_none()
            return (identity.corp_id, identity.dingtalk_user_id) if identity else ("", None)
    except SQLAlchemyError:
        return "", None


def require_csrf(
    request: Request,
    current: Annotated[CurrentSession, Depends(get_current_session)],
    csrf_token: Annotated[str | None, Header(alias="X-CSRF-Token")] = None,
) -> CurrentSession:
    settings = _configured_settings(request)
    if not csrf_token or not tokens_match(
        csrf_token,
        current.record.csrf_token_hash,
        settings.session_secret,
    ):
        raise ApiError("CSRF_INVALID", "页面安全令牌已失效，请刷新后重试", 403)
    return current


@dataclass(frozen=True, slots=True)
class AdminAuthorization:
    login: SessionIdentity
    verified_department_ids: tuple[str, ...] = ()

    def require_current_access(self, database: Session, settings: Settings) -> None:
        """Recheck local grants under the writer lock, without calling the directory."""
        self.login.require_active(database)
        corp_id = self.login.corp_id
        if self.login.user_id in (settings.admin_ids | get_additional_admin_ids(database, corp_id)):
            return
        if get_admin_department_ids(database, corp_id).isdisjoint(self.verified_department_ids):
            raise ApiError("FORBIDDEN", "仅管理员可以执行此操作", status.HTTP_403_FORBIDDEN)


async def _admin_authorization(
    request: Request, database: Session, current: CurrentSession, *, fresh_directory: bool = False,
) -> AdminAuthorization | None:
    login = SessionIdentity.from_record(current.record)
    settings = _configured_settings(request)
    if login.user_id in (settings.admin_ids | get_additional_admin_ids(database, login.corp_id)):
        return AdminAuthorization(login)
    if not get_admin_department_ids(database, login.corp_id):
        return None
    database.rollback()
    try:
        employee = await request.app.state.dingtalk_service.get_employee_identity(
            login.user_id, fresh=fresh_directory
        )
    except ApiError as exc:
        if exc.code == "REIMBURSEMENT_EMPLOYEE_NOT_FOUND":
            return None
        raise
    database.expire_all()
    live = await run_in_threadpool(get_current_session, request, database)
    if SessionIdentity.from_record(live.record) != login:
        raise ApiError("UNAUTHORIZED", "登录状态已失效，请重新进入", 401)
    if live.record.is_admin:
        return AdminAuthorization(login)
    if employee.user_id != login.user_id or employee.union_id != login.union_id:
        return None
    verified = tuple(item.id for item in employee.departments)
    if get_admin_department_ids(database, login.corp_id).isdisjoint(verified):
        return None
    return AdminAuthorization(login, verified)


async def has_admin_access(
    request: Request, database: Session, current: CurrentSession, *, fresh_directory: bool = False,
) -> bool:
    authorization = await _admin_authorization(
        request, database, current, fresh_directory=fresh_directory
    )
    return authorization is not None


async def require_admin(
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(get_current_session)],
) -> CurrentSession:
    if not await has_admin_access(request, database, current):
        raise ApiError("FORBIDDEN", "仅管理员可以执行此操作", status.HTTP_403_FORBIDDEN)
    return current


async def require_admin_authorization(
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_csrf)],
) -> AdminAuthorization:
    authorization = await _admin_authorization(request, database, current, fresh_directory=True)
    if authorization is None:
        raise ApiError("FORBIDDEN", "仅管理员可以执行此操作", status.HTTP_403_FORBIDDEN)
    return authorization


async def require_admin_csrf(
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_csrf)],
) -> CurrentSession:
    await require_admin_authorization(request, database, current)
    return current


async def require_admin_read_csrf(
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_csrf)],
) -> CurrentSession:
    # Read-only POSTs keep their CSRF check without forcing a directory refresh.
    return await require_admin(request, database, current)
