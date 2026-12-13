"""Build independent synthetic travel inputs, templates and files for OA snapshot tests."""

from __future__ import annotations

import json
from dataclasses import replace
from datetime import date, datetime
from decimal import Decimal

from app.domain.expenses import calculate_expense_totals
from app.domain.subsidy import TripType, calculate_subsidy
from app.integrations.dingtalk.storage import ApprovalAttachment
from app.integrations.dingtalk.workflow import (
    FormComponent,
    FormOption,
    FormSchema,
    RelatedTemplatePolicy,
    schema_fingerprint,
)
from app.models.oa_template_profile import OaTemplateProfile
from app.schemas.expenses import TripInput
from app.schemas.reimbursements import ReimbursementDraftInput
from app.services.excel_generator import ResolvedProject
from app.services.oa.oa_reimbursement_payload import (
    OriginalFileSource,
    RelatedApprovalSource,
    SnapshotIdentity,
    SnapshotSource,
)
from app.services.oa.oa_template_profiles import (
    OaTemplateCatalogContract,
    ReimbursementTemplateContract,
    TravelTemplateContract,
    _serialize_travel_profiles,
)


def snapshot_component(
    component_id: str,
    component_type: str,
    label: str,
    *,
    options: tuple[FormOption, ...] = (),
) -> FormComponent:
    return FormComponent(
        component_id=component_id,
        component_type=component_type,
        label=label,
        biz_alias=f"alias-{component_id}",
        required=True,
        disabled=False,
        hidden=False,
        ancestor_disabled=False,
        ancestor_hidden=False,
        nested=False,
        in_subtable=False,
        unsupported_container_ancestor=False,
        value_format=("yyyy-MM-dd" if component_type == "DDDateField" else None),
        unit=None,
        options=options,
        parent_component_id=None,
        related_template_policy=(
            RelatedTemplatePolicy(mode="RESTRICTED", process_codes=("PROC-TRAVEL",))
            if component_type == "RelateField" else None
        ),
    )


def snapshot_schema(process_code: str, components: tuple[FormComponent, ...]) -> FormSchema:
    fingerprint = schema_fingerprint(
        process_code,
        process_code,
        f"uuid-{process_code}",
        "2026-09-04T00:00:00Z",
        "PUBLISHED",
        components,
    )
    return FormSchema(
        process_code=process_code,
        form_code=process_code,
        form_uuid=f"uuid-{process_code}",
        modified_at="2026-09-04T00:00:00Z",
        status="PUBLISHED",
        template_name="差旅费报销申请",
        title="差旅费报销申请",
        components=components,
        fingerprint=fingerprint,
    )


def snapshot_catalog() -> OaTemplateCatalogContract:
    company = FormOption(value="北京", label="北京公司", key="company-beijing")
    budget = FormOption(value="DEMO-001 项目", label="DEMO-001 项目", key="budget-DEMO-001")
    travel_type = FormOption(
        value="市外项目出差（短期）",
        label="市外项目出差（短期）",
        key="short-project",
    )
    field_data = (
        ("company", "DDSelectField", "所属公司", (company,)),
        ("budgetCode", "DDSelectField", "预算代码", (budget,)),
        ("travelType", "DDSelectField", "出差类别", (travel_type,)),
        ("startDate", "DDDateField", "开始时间", ()),
        ("endDate", "DDDateField", "结束时间", ()),
        ("durationDays", "NumberField", "时长（天）", ()),
        ("description", "TextareaField", "明细说明", ()),
        ("reimbursementAmount", "NumberField", "报销金额", ()),
        ("relatedApprovals", "RelateField", "关联审批单", ()),
        ("attachments", "DDAttachment", "附件", ()),
    )
    components = tuple(
        snapshot_component(f"component-{key}", component_type, label, options=options)
        for key, component_type, label, options in field_data
    )
    reimbursement_schema = snapshot_schema("PROC-REIMBURSEMENT", components)
    travel_components = (
        snapshot_component("travel-start", "DDDateField", "开始日期"),
        snapshot_component("travel-end", "DDDateField", "结束日期"),
    )
    travel_schema = snapshot_schema("PROC-TRAVEL", travel_components)
    return OaTemplateCatalogContract(
        config_version=7,
        reimbursement=ReimbursementTemplateContract(
            process_code=reimbursement_schema.process_code,
            schema=reimbursement_schema,
            mappings={key: f"component-{key}" for key, *_rest in field_data},
        ),
        travel_profiles=(
            TravelTemplateContract(
                profile_key="domestic",
                display_name="境内出差",
                process_code=travel_schema.process_code,
                schema=travel_schema,
                start_date_component_id="travel-start",
                end_date_component_id="travel-end",
                travel_type_option=travel_type,
            ),
        ),
    )


def seed_snapshot_catalog(database) -> None:
    """Persist the confirmed template used by synthetic travel submission fixtures."""
    if database.get(OaTemplateProfile, "reimbursement") is not None:
        return
    catalog = snapshot_catalog()
    template = catalog.reimbursement
    schema = template.schema
    database.add(OaTemplateProfile(
        profile_key="reimbursement",
        process_code=template.process_code,
        config_version=catalog.config_version,
        template_name=schema.template_name,
        schema_fingerprint=schema.fingerprint,
        confirmed_schema_fingerprint=schema.fingerprint,
        schema_json=json.dumps(schema.as_dict()),
        mapping_json=json.dumps(template.mappings),
        allowed_travel_process_codes_json=json.dumps(
            [p.process_code for p in catalog.travel_profiles]
        ),
        travel_profiles_json=_serialize_travel_profiles(list(catalog.travel_profiles)),
        compatibility_status="COMPATIBLE",
        confirmed_by_user_id="synthetic-admin",
    ))


def snapshot_draft_input(
    *,
    trip: bool = True,
    source_file_id: str | None = "source-file-0",
) -> ReimbursementDraftInput:
    value: dict[str, object] = {
        "ocrDispositionVersion": 1,
        "companyValue": "北京",
        "budgetCodeValue": "DEMO-001 项目",
        "project": {"mode": "manual", "text": "DEMO-001 示例项目"},
        "items": [
            {
                "category": "local_transport",
                "date": "2026-09-01",
                "displayDate": "9月1日",
                "description": "机场到酒店",
                "amount": "44.89",
                "receiptCount": 1 if source_file_id else 2,
                **({"sourceFileId": source_file_id} if source_file_id else {}),
            },
            {
                "category": "rail_fare",
                "date": "2026-09-03",
                "displayDate": "9月3日",
                "description": "北京南-合肥南",
                "amount": "473.50",
                "receiptCount": 1,
            },
        ],
        "dismissedOcrFileIds": [],
    }
    if trip:
        value["trip"] = {
            "tripType": "short_term_project",
            "startDate": "2026-09-01",
            "startTime": "08:00",
            "endDate": "2026-09-03",
            "endTime": "18:00",
        }
    return ReimbursementDraftInput.model_validate(value)


def snapshot_source(*, original_count: int = 2) -> SnapshotSource:
    catalog = snapshot_catalog()
    draft_input = snapshot_draft_input()
    assert draft_input.trip is not None
    subsidy = calculate_subsidy(
        trip_type=draft_input.trip.subsidy_trip_type(),
        period=draft_input.trip.as_period(),
        configured_daily_rate=Decimal("180.00"),
    )
    totals = calculate_expense_totals(draft_input.items, subsidy)
    totals_data = totals.as_api_dict()
    totals_data["subsidy"] = subsidy.as_api_dict()
    related = (
        RelatedApprovalSource(
            sort_order=0,
            process_instance_id="travel-instance-1",
            profile_key="domestic",
            process_code="PROC-TRAVEL",
            catalog_config_version=catalog.config_version,
            schema_fingerprint=catalog.travel_profiles[0].schema.fingerprint,
            listed_from_ms=1_780_000_000_000,
            listed_to_ms=1_790_000_000_000,
            start_date=date(2026, 9, 1),
            end_date=date(2026, 9, 3),
            title="测试员工提交的境内出差申请",
            business_id="TRAVEL-20260901",
            instance_created_at=datetime(2026, 8, 20, 1, 2, 3),
            verified_at=datetime(2026, 9, 4, 2, 3, 4),
            originator_department_id="100",
        ),
    )
    originals = tuple(
        OriginalFileSource(
            draft_file_id=f"source-file-{index}",
            sort_order=index,
            processing_role=("EXPENSE_SOURCE" if index == 0 else "ATTACHMENT_ONLY"),
            storage_key=f"drafts/draft-1/{index:08d}-receipt.{extension}",
            file_name=f"票据-{index}.{extension}",
            file_type=extension,
            media_type=("application/pdf" if extension == "pdf" else "image/png"),
            size_bytes=size,
            sha256=str(index + 1) * 64,
            ocr_status=("COMPLETE" if index == 0 else "NOT_REQUESTED"),
        )
        for index, (extension, size) in enumerate((("pdf", 101), ("png", 202))[:original_count])
    )
    return SnapshotSource(
        draft_id="draft-1",
        draft_revision=4,
        identity=SnapshotIdentity(
            corp_id="corp-1",
            user_id="employee-1",
            union_id="union-1",
            name="测试员工",
            department_id="100",
            department_name="示例业务部门",
            microapp_agent_id=1_234_567_890,
        ),
        catalog=catalog,
        draft_input=draft_input,
        resolved_project=ResolvedProject(
            display_text="DEMO-001 示例项目",
            filename_component="DEMO-001",
        ),
        totals_data=totals_data,
        related_approvals=related,
        original_files=originals,
        excel_template_sha256="e" * 64,
    )


def snapshot_attachments(snapshot) -> tuple[ApprovalAttachment, ...]:
    return (
        ApprovalAttachment(
            space_id="space-1",
            file_id="remote-bundle",
            file_name="票据汇总.pdf",
            file_size=12_345,
            file_type="pdf",
        ),
        ApprovalAttachment(
            space_id="space-1",
            file_id="remote-excel",
            file_name=snapshot.excel.file_name,
            file_size=12_345,
            file_type="xlsx",
        ),
    )


def attendance_trip(**changes):
    return {
        "tripType": "same_city_project",
        "startDate": "2026-09-01",
        "endDate": "2026-09-10",
        "startTime": "09:00",
        "endTime": "18:00",
        "attendanceDates": ["2026-09-01", "2026-09-05", "2026-09-06"],
        **changes,
    }


def attendance_source():
    source = snapshot_source()
    city = FormOption("市内项目", "境内市内项目出差（长/短期）", "synthetic-city")
    schema = source.catalog.reimbursement.schema
    schema = snapshot_schema(
        schema.process_code,
        tuple(
            replace(component, options=(city,))
            if component.component_id == "component-travelType"
            else component
            for component in schema.components
        ),
    )
    catalog = replace(
        source.catalog,
        reimbursement=replace(source.catalog.reimbursement, schema=schema),
        travel_profiles=(replace(source.catalog.travel_profiles[0], travel_type_option=city),),
    )
    trip = TripInput.model_validate(
        attendance_trip(endDate="2026-09-03", attendanceDates=["2026-09-01", "2026-09-03"])
    )
    draft_input = source.draft_input.model_copy(update={"trip": trip})
    subsidy = calculate_subsidy(
        trip_type=TripType.SAME_CITY_PROJECT,
        period=trip.as_period(),
        configured_daily_rate=Decimal("50"),
        attendance_dates=trip.attendance_dates,
    )
    totals = calculate_expense_totals(draft_input.items, subsidy).as_api_dict()
    totals["subsidy"] = subsidy.as_api_dict()
    return replace(source, catalog=catalog, draft_input=draft_input, totals_data=totals)
