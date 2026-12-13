"""Persistent exclusions for general approval discovery, never association authorization."""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from uuid import uuid4

from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Session

from app.core.errors import ApiError
from app.integrations.dingtalk.workflow import WorkflowVisibleTemplate
from app.models.setting import Setting

MAX_EXCLUDED_TEMPLATES = 1000
PROCESS_CODE_PATTERN = r"[A-Za-z0-9_-]{1,128}"
_EMPTY = '{"excludedTemplates":[]}'


def _key(corp_id: str, client_id: str) -> str:
    return f"general_approval_exclusions:{_scope(corp_id, client_id)}"


def _scope(corp_id: str, client_id: str) -> str:
    return hashlib.sha256(json.dumps([corp_id, client_id]).encode()).hexdigest()


def read_cached_enterprise_directory(
    database: Session, corp_id: str, client_id: str,
) -> tuple[str | None, tuple[WorkflowVisibleTemplate, ...] | None]:
    key = f"general_approval_directory:{_scope(corp_id, client_id)}"
    row = database.get(Setting, key, populate_existing=True)
    if row is None:
        return None, None
    try:
        items = json.loads(row.value)["items"]
        if not isinstance(items, list):
            raise ValueError
        templates = tuple(
            WorkflowVisibleTemplate(item["processCode"], item["name"]) for item in items
        )
        if any(
            not isinstance(item.process_code, str) or not isinstance(item.name, str)
            for item in templates
        ):
            raise ValueError
        return row.value, templates
    except (ValueError, TypeError, KeyError):
        return row.value, None


def cache_enterprise_directory(
    database: Session, corp_id: str, client_id: str, *,
    previous: str | None, templates: tuple[WorkflowVisibleTemplate, ...],
) -> None:
    key = f"general_approval_directory:{_scope(corp_id, client_id)}"
    raw = json.dumps({
        "observation": uuid4().hex,
        "items": [{"processCode": item.process_code, "name": item.name} for item in templates],
    }, ensure_ascii=False, separators=(",", ":"))
    database.rollback()
    statement = insert(Setting).values(key=key, value=raw)
    if previous is None:
        database.execute(statement.on_conflict_do_nothing())
    else:
        database.execute(statement.on_conflict_do_update(
            index_elements=[Setting.key], set_={"value": raw}, where=Setting.value == previous,
        ))
    database.commit()


@dataclass(frozen=True)
class GeneralApprovalQueryPolicy:
    excluded_templates: tuple[WorkflowVisibleTemplate, ...]
    revision: str
    valid: bool = True

    @property
    def excluded_codes(self) -> tuple[str, ...]:
        return tuple(item.process_code for item in self.excluded_templates)

    def as_dict(self) -> dict[str, object]:
        return {
            "excludedTemplates": [
                {"processCode": item.process_code, "name": item.name}
                for item in self.excluded_templates
            ],
            "revision": self.revision,
            "valid": self.valid,
        }

    def require_valid(self) -> None:
        if not self.valid:
            raise ApiError(
                "GENERAL_APPROVAL_QUERY_POLICY_INVALID",
                "审批查询范围配置无效，请管理员在系统设置中恢复查询范围",
                503,
            )


def get_general_approval_query_policy(
    database: Session, corp_id: str, client_id: str,
) -> GeneralApprovalQueryPolicy:
    row = database.get(Setting, _key(corp_id, client_id), populate_existing=True)
    raw = row.value if row is not None else _EMPTY
    revision = hashlib.sha256(raw.encode()).hexdigest()
    try:
        value = json.loads(raw)
        if not isinstance(value, dict) or set(value) != {"excludedTemplates"}:
            raise ValueError
        items = value["excludedTemplates"]
        if not isinstance(items, list) or len(items) > MAX_EXCLUDED_TEMPLATES:
            raise ValueError
        templates = []
        for item in items:
            if not isinstance(item, dict) or set(item) != {"processCode", "name"}:
                raise ValueError
            code, name = item["processCode"], item["name"]
            if (
                not isinstance(code, str) or re.fullmatch(PROCESS_CODE_PATTERN, code) is None
                or not isinstance(name, str) or len(name) > 1024
            ):
                raise ValueError
            templates.append(WorkflowVisibleTemplate(code, name))
        if len({item.process_code for item in templates}) != len(templates):
            raise ValueError
        return GeneralApprovalQueryPolicy(
            tuple(sorted(templates, key=lambda item: item.process_code)), revision,
        )
    except (ValueError, TypeError, KeyError):
        # Admins can explicitly reset malformed data using the raw row revision.
        return GeneralApprovalQueryPolicy((), revision, valid=False)


def update_general_approval_query_policy(
    database: Session,
    *,
    corp_id: str,
    client_id: str,
    excluded_codes: tuple[str, ...],
    expected_revision: str,
    directory_names: dict[str, str],
) -> GeneralApprovalQueryPolicy:
    database.rollback()
    database.connection().exec_driver_sql("BEGIN IMMEDIATE")
    try:
        current = get_general_approval_query_policy(database, corp_id, client_id)
        if current.valid and current.excluded_codes == excluded_codes:
            database.rollback()
            return current
        if current.revision != expected_revision:
            raise ApiError(
                "SETTINGS_REVISION_CONFLICT",
                "审批查询范围已由其他管理员更新，请重新加载核对后保存",
                409,
            )
        previous = {item.process_code: item.name for item in current.excluded_templates}
        if set(excluded_codes) - previous.keys() - directory_names.keys():
            raise ApiError(
                "GENERAL_APPROVAL_QUERY_TEMPLATE_UNAVAILABLE",
                "部分模板已不在完整企业目录中，请更新模板后重新选择",
                422,
            )
        raw = json.dumps({"excludedTemplates": [
            {"processCode": code, "name": directory_names.get(code, previous.get(code, ""))}
            for code in excluded_codes
        ]}, ensure_ascii=False, separators=(",", ":"))
        database.merge(Setting(key=_key(corp_id, client_id), value=raw))
        database.commit()
    except Exception:
        database.rollback()
        raise
    return get_general_approval_query_policy(database, corp_id, client_id)
