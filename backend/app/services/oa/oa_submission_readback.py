"""Match OA instances to the frozen create request for automatic and manual verification."""

from __future__ import annotations

import json
from collections.abc import Callable

from app.integrations.dingtalk.workflow import (
    CreateProcessInstanceCommand,
    CreateWorkflowFormValue,
    WorkflowFormValue,
    WorkflowProcessInstance,
)
from app.services.oa.oa_date_range import parse_date_range
from app.services.oa.oa_reimbursement_payload import ReimbursementSnapshot, SnapshotTemplateField

_JSON_FORM_COMPONENT_TYPES = frozenset({"RelateField", "DDAttachment", "DDMultiSelectField"})


def matches_checkpointed_instance(
    command: CreateProcessInstanceCommand,
    instance: WorkflowProcessInstance,
    load_snapshot: Callable[[], ReimbursementSnapshot],
) -> bool:
    empty_relation = None
    if not any(field.component_type == "RelateField" for field in command.form_values):
        snapshot = load_snapshot()
        if snapshot.kind == "general" and not snapshot.input.general_approval_ids:
            empty_relation = next(
                field for field in snapshot.template.fields
                if field.logical_key == "relatedApprovals"
            )
    return strict_instance_matches_command(command, instance, empty_relation=empty_relation)


def strict_instance_matches_command(
    command: CreateProcessInstanceCommand,
    instance: WorkflowProcessInstance,
    *,
    empty_relation: SnapshotTemplateField | None = None,
) -> bool:
    """Fail closed unless every submitted form value is present and exact."""

    if instance.originator_user_id != command.originator_user_id:
        return False
    if instance.originator_department_id != str(command.department_id):
        return False

    by_id = {
        value.component_id: value
        for value in instance.form_values
        if value.component_id is not None
    }
    by_name: dict[str, list[WorkflowFormValue]] = {}
    for value in instance.form_values:
        by_name.setdefault(value.name, []).append(value)
    if empty_relation is not None:
        relations = [
            value
            for value in instance.form_values
            if value.component_id == empty_relation.component_id
            or (value.component_id is None and value.name == empty_relation.name)
        ]
        if len(relations) > 1 or any(not _empty_relate_field_matches(value) for value in relations):
            return False
    for expected in command.form_values:
        if expected.component_id is not None:
            actual = by_id.get(expected.component_id)
        else:
            named = by_name.get(expected.name, [])
            actual = named[0] if len(named) == 1 else None
        if actual is None:
            return False
        if actual.name != expected.name or not _form_value_matches(expected, actual):
            return False
        if expected.component_type is not None and actual.component_type != expected.component_type:
            return False
        if expected.biz_alias is not None and actual.biz_alias != expected.biz_alias:
            return False
    return True


def _empty_relate_field_matches(actual: WorkflowFormValue) -> bool:
    """Accept an omitted or genuinely empty relation, including DingTalk's empty extValue."""
    try:
        value = _strict_json_value(actual.value) if actual.value and actual.value.strip() else None
        ext = (
            _strict_json_value(actual.ext_value)
            if actual.ext_value and actual.ext_value.strip()
            else None
        )
    except ValueError:
        return False
    return value in (None, []) and ext in (None, [], {"list": []})


def _form_value_matches(
    expected: CreateWorkflowFormValue,
    actual: WorkflowFormValue,
) -> bool:
    """Compare structured controls semantically and plain controls byte-for-byte."""

    if expected.component_type == "RelateField":
        return _relate_field_matches(expected.value, actual)
    if expected.component_type == "DDDateRangeField":
        dates = parse_date_range(expected.value)
        return dates is not None and dates == parse_date_range(actual.value)
    if expected.component_type not in _JSON_FORM_COMPONENT_TYPES:
        return actual.value == expected.value
    if actual.value is None:
        return False
    try:
        return _strict_json_value(actual.value) == _strict_json_value(expected.value)
    except ValueError:
        return False


def _relate_field_matches(expected_raw: str, actual: WorkflowFormValue) -> bool:
    """Accept DingTalk's title display value only when extValue proves the exact IDs."""

    try:
        expected = _strict_json_value(expected_raw)
        if (
            not isinstance(expected, list)
            or any(not isinstance(item, str) or not item for item in expected)
            or len(expected) != len(set(expected))
        ):
            return False
        display = _strict_json_value(actual.value) if actual.value is not None else None
        if actual.ext_value is None:
            # Older responses can echo IDs directly. An explicit relation list
            # is authoritative whenever present, even if the display matches.
            return display == expected
        ext_value = _strict_json_value(actual.ext_value)
        if not isinstance(ext_value, dict) or set(ext_value) != {"list"}:
            return False
        entries = ext_value["list"]
        if not isinstance(entries, list):
            return False
        actual_ids = []
        for entry in entries:
            if not isinstance(entry, dict):
                return False
            instance_id = entry.get("procInstId")
            if not isinstance(instance_id, str) or not instance_id:
                return False
            actual_ids.append(instance_id)
        return actual_ids == expected
    except ValueError:
        return False


def _strict_json_value(raw: str) -> object:
    def object_pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
        value: dict[str, object] = {}
        for key, item in pairs:
            if key in value:
                raise ValueError("duplicate JSON key")
            value[key] = item
        return value

    try:
        return json.loads(
            raw,
            object_pairs_hook=object_pairs,
            parse_constant=lambda _value: (_ for _ in ()).throw(ValueError()),
        )
    except (TypeError, ValueError):
        raise ValueError("invalid JSON form value") from None
