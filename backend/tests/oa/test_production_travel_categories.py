import hashlib
import json
from dataclasses import replace
from datetime import date
from types import SimpleNamespace

import pytest

from app.api.oa_templates import TravelCatalogConfirmation
from app.core.errors import ApiError
from app.integrations.dingtalk.workflow import FormOption, WorkflowFormValue, WorkflowInstanceIdPage
from app.schemas.expenses import TripPurpose
from app.services.oa.oa_reimbursement_payload import (
    build_snapshot,
    number_submission_snapshot,
    parse_snapshot,
    require_current_travel_template,
    serialize_snapshot,
)
from app.services.oa.oa_template_profiles import (
    _deserialize_travel_profiles,
    _serialize_travel_profiles,
    validate_travel_type_mappings,
)
from app.services.oa.travel_approvals import (
    TravelApprovalSelection,
    list_current_user_travel_approvals,
    reverify_travel_approval_selection,
    runtime_options,
    travel_accounting_options,
    travel_instance_type_option,
)
from app.services.reimbursement.subsidy_calculation import subsidy_purpose_for_travel_type
from tests.helpers.snapshots import snapshot_component, snapshot_schema, snapshot_source
from tests.oa.test_travel_approvals import FakeWorkflow, _catalog, _instance, _profile, _window


def _dynamic_source(
    *, source_value="商务出差", source_label="商务出差", purpose=TripPurpose.BUSINESS,
):
    source = snapshot_source()
    source = replace(
        source,
        draft_input=source.draft_input.model_copy(
            update={
                "trip": source.draft_input.trip.model_copy(
                    update={"trip_type": purpose}
                )
            }
        ),
        totals_data=source.totals_data
        | {"subsidy": source.totals_data["subsidy"] | {"tripType": purpose.value}},
    )
    profile = source.catalog.travel_profiles[0]
    source_options = (
        FormOption(source_value, source_label, "business"),
        FormOption("公司内部出差（长期）", "公司内部出差（长期）", "internal"),
    )
    target = profile.travel_type_option
    profile = replace(
        profile,
        schema=snapshot_schema(
            profile.process_code,
            (
                *profile.schema.components,
                snapshot_component(
                    "source-type", "DDSelectField", "出差类别", options=source_options
                ),
            ),
        ),
        travel_type_component_id="source-type",
        travel_type_mappings={option.value: target for option in source_options},
    )
    related = replace(
        source.related_approvals[0],
        schema_fingerprint=profile.schema.fingerprint,
        source_travel_type_value=source_value,
    )
    return replace(
        source,
        catalog=replace(source.catalog, travel_profiles=(profile,)),
        related_approvals=(related,),
    )


@pytest.mark.parametrize(
    ("source_label", "target_label", "expected_policy"),
    [
        ("商务出差", "境内商务出差", "business"),
        ("市外项目出差（长期）", "境内市外项目出差（长期）", "long_term_project"),
        ("市外项目出差（短期）", "境内市外项目出差（短期）", "short_term_project"),
        ("市内项目出差（长/短期）", "境内市内项目出差（长/短期）", "same_city_project"),
        ("公司内部出差（长期）", "公司内部出差（长期）", "long_term_internal"),
        ("公司内部出差（短期）", "公司内部出差（短期）", "short_term_internal"),
        ("境外长期出差", "境外商务出差（长期）", "long_term_overseas"),
        ("境外短期出差", "境外商务出差（短期）", "short_term_overseas"),
    ],
)
def test_source_travel_categories_map_to_reimbursement_categories(
    source_label,
    target_label,
    expected_policy,
):
    source_option = FormOption(source_label, source_label, f"source-{expected_policy}")
    target_option = FormOption(target_label, target_label, f"target-{expected_policy}")
    source_schema = SimpleNamespace(
        components=(SimpleNamespace(component_id="source-type", options=(source_option,)),)
    )
    instance = replace(
        _instance("source-category"),
        form_values=(
            WorkflowFormValue(
                "source-type",
                "出差类别",
                "DDSelectField",
                source_label,
                None,
                None,
            ),
        ),
    )

    mapped, canonical_source, reason = travel_instance_type_option(
        instance,
        source_schema=source_schema,
        component_id="source-type",
        mappings={source_label: target_option},
        fixed_option=target_option,
    )

    assert reason is None
    assert mapped == target_option
    assert canonical_source == source_label
    assert subsidy_purpose_for_travel_type(target_label).value == expected_policy


def test_conflicting_approval_text_and_source_label_require_reselection():
    option = FormOption("市外项目出差（短期）", "市外项目出差（长期）", "P1")
    field = WorkflowFormValue("type", "类别", "DDSelectField", option.value, None, None)
    mapped, _, reason = travel_instance_type_option(
        replace(_instance("a"), form_values=(field,)),
        source_schema=SimpleNamespace(
            components=(SimpleNamespace(component_id="type", options=(option,)),)
        ),
        component_id="type",
        mappings={option.value: option},
        fixed_option=option,
    )
    assert mapped is None
    assert "类别" in reason


def test_dynamic_config_roundtrip_and_api_contract():
    source = _dynamic_source()
    profile = source.catalog.travel_profiles[0]
    raw = _serialize_travel_profiles([profile])
    restored = _deserialize_travel_profiles(
        raw,
        reimbursement_schema=source.catalog.reimbursement.schema,
        reimbursement_mapping=source.catalog.reimbursement.mappings,
        allow_empty=False,
    )
    assert restored == [replace(profile, confirmed_schema_fingerprint=profile.schema.fingerprint)]
    parsed = TravelCatalogConfirmation.model_validate(
        {
            "profileKey": profile.profile_key,
            "displayName": profile.display_name,
            "processCode": profile.process_code,
            "schemaFingerprint": profile.schema.fingerprint,
            "mappings": profile.mappings,
            "travelTypeOption": profile.travel_type_option.as_dict(),
            "travelTypeMappings": {
                key: option.as_dict() for key, option in profile.travel_type_mappings.items()
            },
        }
    ).as_confirmation()
    assert parsed.travel_type_mappings == profile.travel_type_mappings
    assert parsed.mappings["travelType"] == "source-type"
    with pytest.raises(ApiError):
        validate_travel_type_mappings(
            profile.schema,
            profile.mappings,
            {},
            source.catalog.reimbursement.schema,
            source.catalog.reimbursement.mappings,
        )


def test_dynamic_snapshot_roundtrip_uses_current_version():
    snapshot = build_snapshot(_dynamic_source())
    assert snapshot.snapshot_version == 11
    assert parse_snapshot(serialize_snapshot(snapshot)) == snapshot
    assert snapshot.related_approvals[0].source_travel_type_value == "商务出差"


def test_dynamic_snapshot_freezes_verified_source_label_separately_from_mapping_value():
    source = _dynamic_source(source_value="市外项目出差（短期）")
    snapshot = number_submission_snapshot(
        build_snapshot(source), submission_date=date(2026, 9, 4), sequence=1
    )
    raw = serialize_snapshot(snapshot)
    assert parse_snapshot(raw) == snapshot
    assert snapshot.related_approvals[0].source_travel_type_value == "市外项目出差（短期）"
    assert snapshot.related_approvals[0].source_travel_type_label == "商务出差"
    assert snapshot.input.trip.trip_type == TripPurpose.BUSINESS
    changed = raw.replace(
        '"sourceTravelTypeLabel":"商务出差"',
        '"sourceTravelTypeLabel":"市外项目出差（短期）"',
    )
    with pytest.raises(ApiError):
        parse_snapshot(changed)


def test_legacy_dynamic_snapshot_keeps_original_hash_and_category_rule():
    raw = json.loads(serialize_snapshot(build_snapshot(_dynamic_source())))
    del raw["relatedApprovals"][0]["sourceTravelTypeLabel"]
    del raw["relatedApprovals"][0]["categoryRuleVersion"]
    legacy = json.dumps(raw, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    digest = hashlib.sha256(legacy.encode()).hexdigest()
    assert serialize_snapshot(parse_snapshot(legacy, expected_sha256=digest)) == legacy


def test_one_snapshot_cannot_mix_duration_rules_even_when_amounts_match():
    source = snapshot_source()
    first = source.related_approvals[0]
    second = replace(first, sort_order=1, process_instance_id="travel-instance-2")
    snapshot = build_snapshot(replace(source, related_approvals=(first, second)))
    raw = json.loads(serialize_snapshot(snapshot))
    assert [item["categoryRuleVersion"] for item in raw["relatedApprovals"]] == [2, 2]
    del raw["relatedApprovals"][1]["categoryRuleVersion"]
    with pytest.raises(ApiError):
        parse_snapshot(json.dumps(raw, sort_keys=True, ensure_ascii=False, separators=(",", ":")))


def test_legacy_combined_label_preserves_frozen_category_but_blocks_new_creation(monkeypatch):
    # The old parser chose long term when both words occurred in the source.
    source = _dynamic_source(
        source_value="P1",
        source_label="市外项目出差（长期）",
        purpose=TripPurpose.LONG_TERM_PROJECT,
    )
    numbered = number_submission_snapshot(
        build_snapshot(source), submission_date=date(2026, 9, 4), sequence=1,
    )
    raw = json.loads(serialize_snapshot(numbered))
    combined = "市外项目出差（长期/短期）"
    raw["relatedApprovals"][0]["sourceTravelTypeLabel"] = combined
    del raw["relatedApprovals"][0]["categoryRuleVersion"]
    legacy = json.dumps(raw, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    digest = hashlib.sha256(legacy.encode()).hexdigest()
    snapshot = parse_snapshot(legacy, expected_sha256=digest)
    assert serialize_snapshot(snapshot) == legacy
    assert snapshot.input.trip.trip_type == TripPurpose.LONG_TERM_PROJECT
    current = _dynamic_source(source_value="P1", source_label=combined)
    draft = SimpleNamespace(
        template_process_code=snapshot.template.process_code,
        template_config_version=snapshot.template.config_version,
    )
    monkeypatch.setattr(
        "app.services.oa.oa_reimbursement_payload.require_submission_ready_catalog",
        lambda _: current.catalog,
    )
    with pytest.raises(ApiError) as failure:
        require_current_travel_template(None, draft, snapshot)
    assert failure.value.code == "TRAVEL_APPROVAL_TYPE_CHANGED"
    # A later rename can accidentally match the original misclassification.
    profile = current.catalog.travel_profiles[0]
    with pytest.raises(ApiError) as renamed:
        snapshot.related_approvals[0].require_current_category(
            profile.schema, profile.travel_type_component_id,
            frozen_target_label=snapshot.selections.travel_type.label,
            current_target_label="市外项目出差（长期）",
        )
    assert renamed.value.code == "TRAVEL_APPROVAL_TYPE_CHANGED"


def test_final_template_check_allows_cosmetic_changes_but_not_new_subsidy_category(monkeypatch):
    source = _dynamic_source()
    snapshot = build_snapshot(source)
    draft = SimpleNamespace(
        template_process_code=snapshot.template.process_code,
        template_config_version=snapshot.template.config_version,
    )
    current = _dynamic_source(source_label="境内商务出差")
    monkeypatch.setattr(
        "app.services.oa.oa_reimbursement_payload.require_submission_ready_catalog",
        lambda _: current.catalog,
    )
    require_current_travel_template(None, draft, snapshot)
    current = _dynamic_source(source_label="公司内部出差（短期）")
    with pytest.raises(ApiError) as failure:
        require_current_travel_template(None, draft, snapshot)
    assert failure.value.code == "TRAVEL_APPROVAL_TYPE_CHANGED"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "source_value,source_label,target_label,expected",
    [
        (
            "市外项目出差（短期）",
            "市外项目出差（长期）",
            "境内市外项目出差（长期）",
            "long_term_project",
        ),
        ("P1", "公司内部出差（长期）", "公司内部出差", "long_term_internal"),
        ("P2", "市外项目出差（长/短期）", "市外项目出差（长期）", "long_term_project"),
        ("P3", "市外项目出差（长期/短期）", "市外项目出差（短期）", "short_term_project"),
        ("P4", "公司内部出差（短、长期）", "公司内部出差（短期）", "short_term_internal"),
        ("P5", "境外长短期出差", "境外商务出差（长期）", "long_term_overseas"),
        ("P6", "境外长期或短期出差", "境外商务出差（长／短期）", None),
    ],
)
async def test_dynamic_subsidy_uses_approved_label_on_selection_and_restore(
    source_value, source_label, target_label, expected,
):
    profile = _profile("domestic", "PROC-DOMESTIC")
    profile.travel_type_component_id = "source-type"
    profile.travel_type_mappings = {source_value: FormOption("code", target_label, "t")}
    profile.schema.components = (
        SimpleNamespace(
            component_id="source-type",
            options=(FormOption(source_value, source_label, "k"),),
        ),
    )
    instance = _instance("a")
    field = WorkflowFormValue("source-type", "类别", "DDSelectField", source_label, None, None)
    workflow = FakeWorkflow(
        {("PROC-DOMESTIC", 0): WorkflowInstanceIdPage(("a",), None)},
        {"a": replace(instance, form_values=(*instance.form_values, field))},
    )
    catalog = _catalog(profile)
    candidates = await list_current_user_travel_approvals(
        workflow, catalog, current_user_id="employee-1", query_window=_window()
    )
    selected = candidates[0].as_dict()
    assert selected["sourceTravelTypeValue"] == source_value
    assert selected["subsidyTripType"] == expected
    assert runtime_options(catalog)["travelProfiles"][0]["subsidyTripTypeMappings"] == {
        source_value: expected,
    }


@pytest.mark.asyncio
async def test_two_types_in_one_template_resolve_per_instance_and_missing_is_unavailable():
    profile = _profile("domestic", "PROC-DOMESTIC")
    business = FormOption("境内商务出差", "境内商务出差", "b")
    internal = FormOption("公司内部出差", "公司内部出差", "i")
    profile.travel_type_component_id = "source-type"
    profile.travel_type_mappings = {"商务出差": business, "公司内部出差（长期）": internal}
    profile.schema.components = (
        SimpleNamespace(
            component_id="source-type",
            options=(
                FormOption("商务出差", "商务出差", "source-b"),
                FormOption("公司内部出差（长期）", "公司内部出差（长期）", "source-i"),
            ),
        ),
    )
    details = {}
    for key, raw in (("a", "source-b"), ("b", "公司内部出差（长期）"), ("c", "未知")):
        item = _instance(key)
        details[key] = replace(
            item,
            form_values=(
                *item.form_values,
                WorkflowFormValue("source-type", "类别", "DDSelectField", raw, None, None),
            ),
        )
    workflow = FakeWorkflow(
        {("PROC-DOMESTIC", 0): WorkflowInstanceIdPage(tuple(details), None)}, details
    )
    candidates = await list_current_user_travel_approvals(
        workflow, _catalog(profile), current_user_id="employee-1", query_window=_window()
    )
    by_id = {item.instance.instance_id: item for item in candidates}
    assert by_id["a"].listed.travel_type_option == business
    assert by_id["a"].as_dict()["sourceTravelTypeValue"] == "商务出差"
    assert by_id["b"].listed.travel_type_option == internal
    assert by_id["c"].unavailable_reason
    selections = tuple(TravelApprovalSelection("domestic", key, _window()) for key in ("a", "b"))
    with pytest.raises(ApiError) as error:
        await reverify_travel_approval_selection(
            workflow, _catalog(profile), current_user_id="employee-1", selections=selections
        )
    assert error.value.code == "TRAVEL_APPROVAL_TYPE_MISMATCH"
    profile.travel_type_mappings["公司内部出差（长期）"] = business
    with pytest.raises(ApiError) as same_target_error:
        await reverify_travel_approval_selection(
            workflow, _catalog(profile), current_user_id="employee-1", selections=selections
        )
    assert same_target_error.value.code == "TRAVEL_APPROVAL_TYPE_MISMATCH"
    details["b"] = replace(
        details["b"],
        form_values=tuple(
            replace(value, value="source-b") if value.component_id == "source-type" else value
            for value in details["b"].form_values
        ),
    )
    verified = await reverify_travel_approval_selection(
        workflow, _catalog(profile), current_user_id="employee-1", selections=selections
    )
    assert verified.travel_type_option == business


@pytest.mark.asyncio
async def test_same_option_id_across_templates_cannot_mix_long_and_short_approvals():
    profiles, pages, details, selections = [], {}, {}, []
    for key, duration in (("a", "长期"), ("b", "短期")):
        profile = _profile(key, f"PROC-{key}", travel_type="公司内部出差")
        profile.travel_type_component_id = "source-type"
        profile.travel_type_mappings = {"P1": profile.travel_type_option}
        profile.schema.components = (
            SimpleNamespace(
                component_id="source-type",
                options=(FormOption("P1", f"公司内部出差（{duration}）", "k"),),
            ),
        )
        profiles.append(profile)
        pages[(profile.process_code, 0)] = WorkflowInstanceIdPage((key,), None)
        instance = _instance(key)
        field = WorkflowFormValue("source-type", "类别", "DDSelectField", "P1", None, None)
        details[key] = replace(instance, form_values=(*instance.form_values, field))
        selections.append(TravelApprovalSelection(key, key, _window()))
    with pytest.raises(ApiError) as error:
        await reverify_travel_approval_selection(
            FakeWorkflow(pages, details), _catalog(*profiles),
            current_user_id="employee-1", selections=tuple(selections),
        )
    assert error.value.code == "TRAVEL_APPROVAL_TYPE_MISMATCH"


@pytest.mark.asyncio
@pytest.mark.parametrize("same_value", [False, True])
async def test_worker_rejects_changed_source_even_when_target_is_same(monkeypatch, same_value):
    from app.services.oa.oa_reimbursement_payload import snapshot_sha256
    from app.services.oa.oa_submission_materials import SnapshotSubmissionMaterializer

    source = _dynamic_source()
    snapshot = build_snapshot(source)
    profile = (
        _dynamic_source(source_label="市外项目出差（长期）").catalog
        if same_value else source.catalog
    ).travel_profiles[0]
    item = snapshot.related_approvals[0]
    instance = replace(
        _instance(item.process_instance_id, user_id=snapshot.identity.user_id),
        form_values=(
            WorkflowFormValue(
                "travel-start", "开始", "DDDateField", str(item.start_date), None, None
            ),
            WorkflowFormValue("travel-end", "结束", "DDDateField", str(item.end_date), None, None),
            WorkflowFormValue(
                "source-type", "类别", "DDSelectField",
                "business" if same_value else "公司内部出差（长期）", None, None
            ),
        ),
    )

    class Workflow:
        async def get_form_schema(self, code):
            return (
                profile.schema
                if code == profile.process_code
                else source.catalog.reimbursement.schema
            )

        async def get_process_instance(self, instance_id):
            return instance

        async def list_process_instance_ids(self, **kwargs):
            return WorkflowInstanceIdPage((item.process_instance_id,), None)

    monkeypatch.setattr(
        "app.services.oa.oa_submission_materials.verify_excel_template", lambda *args: None
    )
    job = SimpleNamespace(
        draft_id=snapshot.draft_id,
        process_code=snapshot.template.process_code,
        originator_user_id=snapshot.identity.user_id,
        originator_union_id=snapshot.identity.union_id,
        operator_user_id=None,
        department_id=int(snapshot.identity.department_id),
        snapshot_json=serialize_snapshot(snapshot),
        snapshot_sha256=snapshot_sha256(snapshot),
        uploads=(),
    )
    materializer = SnapshotSubmissionMaterializer(
        workflow=Workflow(), staging=None, excel_template_path="unused-in-test.xlsx",
        file_worker_limits={},
    )

    async def heartbeat():
        pass

    with pytest.raises(ApiError) as error:
        await materializer.validate(job, heartbeat=heartbeat)
    assert error.value.code == "TRAVEL_APPROVAL_TYPE_CHANGED"


@pytest.mark.parametrize(
    "labels,expected",
    [
        (("DEMO-001项目",), True),
        (("DEMO-001\t项目",), True),
        (("DEMO-001 其他项目",), False),
        (("DEMO-001项目", "DEMO-001 项目"), False),
    ],
)
def test_budget_full_label_whitespace_matching_never_prefix_or_ambiguous(labels, expected):
    company, budget, reason = travel_accounting_options(
        _instance("a"),
        source_schema=None,
        company_component_id="source-company",
        budget_code_component_id="source-budget",
        company_options=_catalog().reimbursement.schema.components[0].options,
        budget_options=tuple(
            FormOption(label, label, str(index)) for index, label in enumerate(labels)
        ),
    )
    assert (reason is None) is expected
    assert (budget is not None) is expected


def test_same_budget_value_with_different_full_label_is_not_a_match():
    instance = _instance("a")
    source_schema = SimpleNamespace(
        components=(
            SimpleNamespace(
                component_id="source-budget",
                options=(FormOption("DEMO-001", "DEMO-001 项目", "source"),),
            ),
        )
    )
    _company, budget, reason = travel_accounting_options(
        instance,
        source_schema=source_schema,
        company_component_id="source-company",
        budget_code_component_id="source-budget",
        company_options=_catalog().reimbursement.schema.components[0].options,
        budget_options=(FormOption("DEMO-001", "DEMO-001 另一个项目", "target"),),
    )
    assert budget is None
    assert reason
