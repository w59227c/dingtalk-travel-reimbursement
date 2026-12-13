"""Synthetic ordinary expense and purchase approvals shared with browser smoke tests."""

from __future__ import annotations

import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta

from app.integrations.dingtalk.workflow import (
    FormOption,
    WorkflowInstanceIdPage,
    WorkflowVisibleTemplate,
)
from app.models.reimbursement import ReimbursementDraft
from app.services.oa.oa_template_profiles import TravelProfileConfirmation, confirm_template_catalog
from app.services.reimbursement.general_reimbursement import confirm_general_catalog
from tests.helpers.oa import (
    MAPPINGS,
    TRAVEL_INSTANCE_ID,
    TRAVEL_PROCESS_CODE,
    LocalWorkflowBoundary,
    oa_component,
    oa_schema,
    oa_schemas,
)

GENERAL_CODE = "PROC-SYNTHETIC-EXPENSE"
PURCHASE_CODE = "PROC-SYNTHETIC-PURCHASE"
PURCHASE_INSTANCE = "synthetic-purchase-instance"
SUBJECTS = (
    "办公费",
    "交通费",
    "快递费",
    "招待费",
    "通讯费",
    "福利费",
    "咨询费",
    "广告费",
    "租赁费",
    "物业费",
    "水电费",
    "劳务费",
    "会议费",
    "住宿费",
    "其他",
)


class GeneralWorkflow(LocalWorkflowBoundary):
    def __init__(self) -> None:
        reimbursement, travel, self.travel_type = oa_schemas()
        super().__init__(reimbursement, travel)
        companies = tuple(
            FormOption(value=value, label=label, key=None)
            for value, label in (
                ("synthetic-company", "示例公司"),
                ("synthetic-company-north", "示例华北分公司"),
                ("synthetic-company-east", "示例华东分公司"),
                ("synthetic-company-service", "示例技术服务公司"),
            )
        )
        budgets = tuple(
            FormOption(value=value, label=label, key=None)
            for value, label in (
                ("synthetic-budget", "DEMO-002 日常费用"),
                ("synthetic-budget-office", "DEMO-003 办公采购"),
                ("synthetic-budget-project", "DEMO-004 项目交付"),
                ("synthetic-budget-operations", "DEMO-005 运营支持"),
                ("synthetic-budget-meetings", "DEMO-006 会议与培训"),
                ("synthetic-budget-services", "DEMO-007 技术服务"),
            )
        )
        subjects = tuple(
            FormOption(value=f"synthetic-subject-{i}", label=label, key=None)
            for i, label in enumerate(SUBJECTS)
        )
        self.general = oa_schema(
            GENERAL_CODE,
            (
                oa_component("company", "DDSelectField", "报销主体", options=companies),
                oa_component("budget", "DDSelectField", "预算代码", options=budgets),
                oa_component("subjects", "DDMultiSelectField", "费用科目", options=subjects),
                oa_component("description", "TextareaField", "明细说明"),
                oa_component("amount", "MoneyField", "金额（元）"),
                replace(oa_component("related", "RelateField", "关联审批单"), required=False),
                oa_component("attachments", "DDAttachment", "附件"),
            ),
        )
        self.schemas[GENERAL_CODE] = self.general
        self.approval_time = datetime.now(UTC)

    async def list_visible_templates(self, user_id):
        assert user_id == "mock-user"
        return tuple(
            WorkflowVisibleTemplate(
                code, self.schemas[code].template_name if code in self.schemas else "采购申请"
            )
            for code in (*self.schemas, PURCHASE_CODE)
        ), True

    async def list_enterprise_templates(self):
        return await self.list_visible_templates("mock-user")

    async def list_process_instance_ids(self, *, process_code, next_token, **kwargs):
        if process_code == TRAVEL_PROCESS_CODE:
            page = await super().list_process_instance_ids(
                process_code=process_code,
                next_token=next_token,
                **kwargs,
            )
        elif process_code == PURCHASE_CODE:
            assert kwargs["user_ids"] == ("mock-user",)
            assert kwargs["statuses"] == ("COMPLETED", "RUNNING", "TERMINATED")
            page = WorkflowInstanceIdPage((PURCHASE_INSTANCE, "synthetic-other-user"), None)
        else:
            return WorkflowInstanceIdPage((), None)
        matching = []
        for instance_id in page.instance_ids:
            instance = await self.get_process_instance(instance_id)
            created_ms = int(datetime.fromisoformat(instance.created_at).timestamp() * 1000)
            if kwargs["start_time"] <= created_ms <= kwargs["end_time"]:
                matching.append(instance_id)
        return WorkflowInstanceIdPage(tuple(matching), page.next_token)

    async def get_process_instance(self, instance_id):
        if instance_id in {PURCHASE_INSTANCE, "synthetic-other-user"}:
            source = await super().get_process_instance(TRAVEL_INSTANCE_ID)
            return replace(
                source,
                instance_id=instance_id,
                title="合成采购审批",
                business_id="SYNTHETIC-PURCHASE",
                status="COMPLETED",
                result="agree",
                created_at=self.approval_time.isoformat(),
                originator_user_id=(
                    "mock-user" if instance_id == PURCHASE_INSTANCE else "synthetic-other-user"
                ),
            )
        source = await super().get_process_instance(instance_id)
        if instance_id == TRAVEL_INSTANCE_ID:
            # Keep an older request to exercise historical searches outside the default.
            created = self.approval_time - timedelta(days=140)
            return replace(
                source,
                created_at=created.isoformat(),
                finished_at=(created + timedelta(hours=1)).isoformat(),
            )
        return source


async def configure_profiles(app, workflow: GeneralWorkflow) -> None:
    app.state.dingtalk_workflow = workflow
    reimbursement, travel, _ = oa_schemas()
    with app.state.database_session_factory() as database:
        await confirm_template_catalog(
            database,
            workflow,
            reimbursement_process_code=reimbursement.process_code,
            expected_config_version=None,
            reimbursement_schema_fingerprint=reimbursement.fingerprint,
            reimbursement_mappings=MAPPINGS,
            travel_profiles=[
                TravelProfileConfirmation(
                    profile_key="domestic",
                    display_name="境内出差",
                    process_code=travel.process_code,
                    schema_fingerprint=travel.fingerprint,
                    mappings={"startDate": "travel-start-id", "endDate": "travel-end-id"},
                    travel_type_option=workflow.travel_type,
                )
            ],
            administrator_user_id="mock-user",
        )
        confirm_general_catalog(
            database,
            schema=workflow.general,
            expected_version=0,
            administrator="mock-user",
        )


def seed_legacy_general_approval_ids(client, headers, instance_ids):
    created = client.post(
        "/api/reimbursements/drafts",
        headers=headers,
        json={"kind": "general", "expectedRevision": 0, "input": {"items": []}},
    )
    assert created.status_code == 201, created.text
    draft = created.json()["data"]
    with client.app.state.database_session_factory() as database:
        stored = database.get(ReimbursementDraft, draft["id"])
        draft_input = dict(json.loads(stored.input_json), generalApprovalIds=instance_ids)
        stored.input_json = json.dumps(draft_input)
        stored.related_instance_ids_json = json.dumps(instance_ids)
        database.commit()
    return draft
