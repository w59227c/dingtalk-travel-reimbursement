from __future__ import annotations

import asyncio
import io
import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from conftest import mock_login
from fastapi.testclient import TestClient
from openpyxl import load_workbook
from sqlalchemy import event, select
from sqlalchemy.orm import Session
from test_oa_reimbursement_integration import (
    MAPPINGS,
    OA_INSTANCE_ID,
    TRAVEL_INSTANCE_ID,
    TRAVEL_PROCESS_CODE,
    LocalStorageBoundary,
    LocalWorkflowBoundary,
    _component,
    _schema,
    _schemas,
    _worker,
)
from test_receipt_bundle import pdf_bytes
from test_reimbursement_files import _upload

from app.api import oa_reimbursements, reimbursement_submissions
from app.core.errors import ApiError
from app.integrations.dingtalk.approval_summary import ApprovalSummaryField
from app.integrations.dingtalk.client import DingTalkOpenAPIError
from app.integrations.dingtalk.workflow import (
    FormOption,
    RelatedTemplatePolicy,
    WorkflowFormValue,
    WorkflowInstanceIdPage,
    WorkflowVisibleTemplate,
)
from app.models.oa_template_profile import OaTemplateProfile
from app.models.reimbursement import ReimbursementDraft, ReimbursementSubmission
from app.models.session import UserSession
from app.services import (
    excel_generator,
    general_approvals,
    general_reimbursement,
    receipt_bundle,
    reimbursement_drafts,
    reimbursement_preview,
)
from app.services.general_approval_browser import GeneralApprovalBrowser
from app.services.general_reimbursement import (
    PROFILE_KEY,
    confirm_general_catalog,
    refresh_general_catalog,
)
from app.services.oa_reimbursement_payload import parse_snapshot, serialize_snapshot
from app.services.oa_template_profiles import TravelProfileConfirmation, confirm_template_catalog
from app.services.sessions import SessionIdentity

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
        reimbursement, travel, self.travel_type = _schemas()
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
        self.general = _schema(
            GENERAL_CODE,
            (
                _component("company", "DDSelectField", "报销主体", options=companies),
                _component("budget", "DDSelectField", "预算代码", options=budgets),
                _component("subjects", "DDMultiSelectField", "费用科目", options=subjects),
                _component("description", "TextareaField", "明细说明"),
                _component("amount", "MoneyField", "金额（元）"),
                replace(_component("related", "RelateField", "关联审批单"), required=False),
                _component("attachments", "DDAttachment", "附件"),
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
    reimbursement, travel, _ = _schemas()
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


@pytest.mark.parametrize("first_check", ["attachment-preview/bundle", "review"])
def test_general_budget_refresh_preserves_the_draft_and_requires_reselection_only_when_removed(
    client_factory,
    monkeypatch,
    first_check,
):
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    workflow = GeneralWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    root = "/api/reimbursements/drafts"
    initial = client.post(
        root,
        headers=headers,
        json={"kind": "general", "expectedRevision": 0, "input": {"items": []}},
    )
    assert initial.status_code == 201, initial.text
    draft = initial.json()["data"]
    path = f"{root}/{draft['id']}"
    options_path = "/api/oa/reimbursements/options?kind=general"
    budget_value = "synthetic-budget"
    initial_budgets = next(
        c.options for c in workflow.general.components if c.component_id == "budget"
    )

    def set_budgets(budgets):
        workflow.schemas[GENERAL_CODE] = _schema(
            GENERAL_CODE,
            tuple(
                replace(c, options=budgets) if c.component_id == "budget" else c
                for c in workflow.general.components
            ),
        )

    def save(revision, budget=budget_value, description="示例办公用品"):
        return client.put(
            path,
            headers=headers,
            json={
                "expectedRevision": revision,
                "input": {
                    "companyValue": "synthetic-company",
                    "budgetCodeValue": budget,
                    "items": [
                        {
                            "category": "office",
                            "subjectValue": "synthetic-subject-0",
                            "date": "2026-11-10",
                            "displayDate": "11月10日",
                            "amount": "12.50",
                            "description": description,
                        }
                    ],
                },
            },
        )

    saved = save(draft["revision"])
    assert saved.status_code == 200, saved.text
    draft = saved.json()["data"]
    new_budget = FormOption(value="synthetic-new-budget", label="新增预算", key=None)
    new_label = "DEMO-002 日常运营费用"
    set_budgets((replace(initial_budgets[0], label=new_label), *initial_budgets[1:], new_budget))

    async def concurrent_refresh():
        both_reading = asyncio.Event()
        read_count = 0
        get_schema = workflow.get_form_schema

        async def synchronized_read(process_code):
            nonlocal read_count
            read_count += 1
            if read_count == 2:
                both_reading.set()
            await asyncio.wait_for(both_reading.wait(), timeout=2)
            return await get_schema(process_code)

        with monkeypatch.context() as mock:
            mock.setattr(workflow, "get_form_schema", synchronized_read)
            factory = client.app.state.database_session_factory
            return await asyncio.gather(
                *(refresh_general_catalog(factory, workflow) for _ in range(2))
            )

    refreshed = asyncio.run(concurrent_refresh())
    assert all(catalog.config_version == draft["templateConfigVersion"] for catalog in refreshed)
    options = client.get(options_path).json()["data"]
    assert options["budgetCodeOptions"][0]["label"] == new_label
    assert options["budgetCodeOptions"][-1]["value"] == new_budget.value
    resaved = save(draft["revision"])
    assert resaved.status_code == 200, resaved.text
    draft = resaved.json()["data"]
    assert draft["input"]["budgetCodeValue"] == budget_value
    assert draft["input"]["project"]["text"] == new_label

    uploaded = _upload(
        client, headers["X-CSRF-Token"], draft["id"], revision=draft["revision"],
        name="synthetic-proof.png", role="ATTACHMENT_ONLY", attachment_kind="other",
    )
    assert uploaded.status_code == 201, uploaded.text
    revision = uploaded.json()["data"]["revision"]
    bundle_path = f"{path}/attachment-preview/bundle"
    bundle = client.post(bundle_path, headers=headers, json={"expectedRevision": revision})
    assert bundle.status_code == 200, bundle.text
    assert bundle.content.startswith(b"%PDF-")

    set_budgets((*initial_budgets[1:], new_budget))
    blocked = client.post(
        f"{path}/{first_check}", headers=headers, json={"expectedRevision": revision}
    )
    assert blocked.status_code == 422, blocked.text
    assert blocked.json()["error"]["code"] == "REIMBURSEMENT_BUDGET_OPTION_INVALID"
    unchanged = client.get(path).json()["data"]
    assert (unchanged["revision"], unchanged["status"]) == (revision, "DRAFT")
    edited = save(revision, description="停用后的合成草稿修改")
    assert edited.status_code == 200, edited.text
    draft = edited.json()["data"]
    assert draft["input"]["budgetCodeValue"] == budget_value
    assert draft["input"]["project"]["text"] == new_label
    assert draft["input"]["items"][0]["description"] == "停用后的合成草稿修改"
    assert save(draft["revision"], budget="not-an-option").status_code == 422
    preview = client.post(
        f"{path}/excel-preview", headers=headers, json={"expectedRevision": draft["revision"]}
    )
    assert preview.status_code == 422, preview.text
    assert preview.json()["error"]["code"] == "REIMBURSEMENT_BUDGET_OPTION_INVALID"
    reselected = save(draft["revision"], budget=new_budget.value)
    assert reselected.status_code == 200, reselected.text
    assert reselected.json()["data"]["input"]["project"]["text"] == new_budget.label
    draft = reselected.json()["data"]
    bundle = client.post(
        bundle_path, headers=headers, json={"expectedRevision": draft["revision"]},
    )
    assert bundle.status_code == 200, bundle.text
    reviewed = client.post(
        f"{path}/review", headers=headers, json={"expectedRevision": draft["revision"]}
    )
    assert reviewed.status_code == 200, reviewed.text
    draft = reviewed.json()["data"]
    assert draft["status"] == "REVIEW_READY"
    schema = workflow.schemas[GENERAL_CODE]
    workflow.schemas[GENERAL_CODE] = _schema(
        GENERAL_CODE,
        tuple(
            replace(c, options=c.options[1:]) if c.component_id == "subjects" else c
            for c in schema.components
        ),
    )
    assert client.get(options_path).status_code == 200
    preserved = save(draft["revision"], budget=new_budget.value, description="停用科目仍保留草稿")
    assert preserved.status_code == 200, preserved.text
    draft = preserved.json()["data"]
    invalid = client.post(
        f"{path}/review", headers=headers, json={"expectedRevision": draft["revision"]}
    )
    assert (
        invalid.status_code == 409
        and "第 1 笔费用的科目已停用" in invalid.json()["error"]["message"]
    )
    line = draft["input"]["items"][0]
    duplicate = client.put(
        path,
        headers=headers,
        json={
            "expectedRevision": draft["revision"],
            "input": {
                **draft["input"],
                "items": [line, {**line, "description": "不能新增已停用科目"}],
            },
        },
    )
    assert duplicate.status_code == 409


@pytest.mark.parametrize("operation", ["save", "review"])
def test_draft_write_returns_its_own_revision_when_another_page_saves_before_response(
    client_factory, monkeypatch, operation,
):
    first_page = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(first_page)["csrfToken"]}
    asyncio.run(configure_profiles(first_page.app, GeneralWorkflow()))
    second_page = TestClient(first_page.app, cookies=first_page.cookies)
    root = "/api/reimbursements/drafts"
    created = first_page.post(root, headers=headers, json={
        "expectedRevision": 0, "kind": "general", "input": {"items": []},
    })
    assert created.status_code == 201, created.text
    draft = created.json()["data"]
    path = f"{root}/{draft['id']}"
    item = {
        "category": "office", "subjectValue": "synthetic-subject-0", "date": "2026-10-20",
        "displayDate": "10月20日", "description": "合成页面 A", "amount": "15.00",
    }
    input_data = {
        "companyValue": "synthetic-company", "budgetCodeValue": "synthetic-budget",
        "items": [item],
    }
    if operation == "review":
        saved = first_page.put(path, headers=headers, json={
            "expectedRevision": draft["revision"], "input": input_data,
        })
        assert saved.status_code == 200, saved.text
        uploaded = _upload(
            first_page, headers["X-CSRF-Token"], draft["id"],
            revision=saved.json()["data"]["revision"], name="synthetic-proof.png",
            role="ATTACHMENT_ONLY", attachment_kind="other",
        )
        assert uploaded.status_code == 201, uploaded.text
        draft["revision"] = uploaded.json()["data"]["revision"]

    first_revision = draft["revision"] + 1
    first_status = "DRAFT" if operation == "save" else "REVIEW_READY"
    competing_saved = None
    original_commit = Session.commit
    factory = first_page.app.state.database_session_factory

    def commit_then_save_from_second_page(database):
        nonlocal competing_saved
        original_commit(database)
        if competing_saved is not None:
            return
        with factory() as other:
            saved = other.get(ReimbursementDraft, draft["id"])
            # Skip the live catalog refresh. Interleave only after the draft write.
            if saved.revision != first_revision:
                return
        latest = second_page.get(path).json()["data"]
        assert latest["status"] == first_status
        competing = second_page.put(path, headers=headers, json={
            "expectedRevision": latest["revision"],
            "input": {
                **latest["input"],
                "items": [{
                    **latest["input"]["items"][0], "description": "合成页面 B", "amount": "26.00",
                }],
            },
        })
        assert competing.status_code == 200, competing.text
        competing_saved = competing.json()["data"]

    with monkeypatch.context() as patch:
        patch.setattr(Session, "commit", commit_then_save_from_second_page)
        if operation == "save":
            response = first_page.put(path, headers=headers, json={
                "expectedRevision": draft["revision"], "input": input_data,
            })
        else:
            response = first_page.post(f"{path}/review", headers=headers, json={
                "expectedRevision": draft["revision"],
            })
        assert response.status_code == 200, response.text
        returned = response.json()["data"]
        assert (returned["revision"], returned["status"]) == (first_revision, first_status)
        assert returned["input"]["items"][0]["description"] == "合成页面 A"
        assert returned["totals"]["totalAmount"] == "15.00"
        assert competing_saved is not None
        assert competing_saved["revision"] == first_revision + 1
        assert competing_saved["totals"]["totalAmount"] == "26.00"
        conflict = first_page.put(path, headers=headers, json={
            "expectedRevision": returned["revision"], "input": returned["input"],
        })
        assert conflict.status_code == 409, conflict.text
        assert conflict.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_REVISION_CONFLICT"
        latest = second_page.get(path).json()["data"]
        assert latest["revision"] == competing_saved["revision"]
        assert latest["input"]["items"][0]["description"] == "合成页面 B"


@pytest.mark.parametrize("refresh_during_save", [False, True])
def test_review_requires_reconfirming_changed_subject_with_same_total(
    client_factory, refresh_during_save,
):
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    workflow = GeneralWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    root = "/api/reimbursements/drafts"
    created = client.post(root, headers=headers, json={
        "expectedRevision": 0, "kind": "general", "input": {"items": []},
    })
    assert created.status_code == 201, created.text
    draft = created.json()["data"]
    path = f"{root}/{draft['id']}"
    data = {
        "companyValue": "synthetic-company", "budgetCodeValue": "synthetic-budget",
        "items": [{
            "category": "office", "subjectValue": "synthetic-subject-0", "date": "2026-10-20",
            "displayDate": "10月20日", "description": "合成费用", "amount": "15.00",
        }],
    }
    saved = client.put(
        path, headers=headers, json={"expectedRevision": draft["revision"], "input": data},
    )
    assert saved.status_code == 200, saved.text
    uploaded = _upload(
        client, headers["X-CSRF-Token"], draft["id"], revision=saved.json()["data"]["revision"],
        name="synthetic-proof.png", role="ATTACHMENT_ONLY", attachment_kind="other",
    )
    assert uploaded.status_code == 201, uploaded.text
    revision = uploaded.json()["data"]["revision"]

    schema = workflow.schemas[GENERAL_CODE]

    def reclassify_subject(label):
        labels = {"办公费": label, label: "办公费"}
        workflow.schemas[GENERAL_CODE] = _schema(GENERAL_CODE, tuple(
            replace(component, options=tuple(
                replace(option, label=labels.get(option.label, option.label))
                for option in component.options
            )) if component.component_id == "subjects" else component
            for component in schema.components
        ))

    reclassify_subject("招待费")
    blocked = client.post(f"{path}/review", headers=headers, json={"expectedRevision": revision})
    assert blocked.status_code == 409, blocked.text
    assert blocked.json()["error"]["code"] == "REIMBURSEMENT_SUBJECT_CATEGORY_CHANGED"
    for endpoint in ("excel-preview", "attachment-preview/excel", "attachment-preview/bundle"):
        preview = client.post(
            f"{path}/{endpoint}", headers=headers, json={"expectedRevision": revision},
        )
        assert preview.status_code == 409, preview.text
        assert preview.json()["error"]["code"] == "REIMBURSEMENT_SUBJECT_CATEGORY_CHANGED"
    current = client.get(path).json()["data"]
    assert (current["revision"], current["status"]) == (revision, "DRAFT")
    assert current["input"]["items"][0]["category"] == "office"

    data["items"][0].update(
        description="只修改费用说明",
        receiptAttachmentFileIds=[uploaded.json()["data"]["file"]["id"]],
    )
    unrelated = client.put(
        path, headers=headers, json={"expectedRevision": revision, "input": data},
    )
    assert unrelated.status_code == 200, unrelated.text
    saved = unrelated.json()["data"]
    assert saved["input"]["items"][0]["description"] == "只修改费用说明"
    assert saved["input"]["items"][0]["category"] == "office"
    revision = saved["revision"]
    still_blocked = client.post(
        f"{path}/review", headers=headers, json={"expectedRevision": revision},
    )
    assert still_blocked.status_code == 409, still_blocked.text
    assert still_blocked.json()["error"]["code"] == "REIMBURSEMENT_SUBJECT_CATEGORY_CHANGED"

    reclassify_subject("通讯费")
    factory = client.app.state.database_session_factory
    engine = client.app.state.database_engine
    refreshed = False

    def refresh_before_first_write(_connection, _cursor, statement, *_):
        nonlocal refreshed
        if refreshed or not (
            statement == "BEGIN IMMEDIATE" or statement.startswith("UPDATE reimbursement_drafts ")
        ):
            return
        refreshed = True
        asyncio.run(refresh_general_catalog(factory, workflow))

    if refresh_during_save:
        event.listen(engine, "before_cursor_execute", refresh_before_first_write)
    else:
        options = client.get("/api/oa/reimbursements/options?kind=general")
        assert options.status_code == 200, options.text
    data["items"][0].update(category="hospitality")
    try:
        stale = client.put(
            path, headers=headers, json={"expectedRevision": revision, "input": data},
        )
    finally:
        if refresh_during_save:
            event.remove(engine, "before_cursor_execute", refresh_before_first_write)
    assert refreshed == refresh_during_save
    assert stale.status_code == 409, stale.text
    assert stale.json()["error"]["code"] == "REIMBURSEMENT_SUBJECT_CATEGORY_CHANGED"
    stored = client.get(path).json()["data"]
    assert (stored["revision"], stored["input"]["items"]) == (revision, saved["input"]["items"])

    data["items"][0].update(category="communications")
    confirmed = client.put(
        path, headers=headers, json={"expectedRevision": revision, "input": data},
    )
    assert confirmed.status_code == 200, confirmed.text
    ready = client.post(f"{path}/review", headers=headers, json={
        "expectedRevision": confirmed.json()["data"]["revision"],
    })
    assert ready.status_code == 200, ready.text
    assert ready.json()["data"]["input"]["items"][0]["category"] == "communications"
    assert ready.json()["data"]["totals"]["totalAmount"] == "15.00"


@pytest.mark.asyncio
async def test_general_catalog_refresh_keeps_sqlite_off_the_event_loop(client_factory, monkeypatch):
    client = client_factory(auth_mock_enabled=True)
    workflow = GeneralWorkflow()
    await configure_profiles(client.app, workflow)
    get_catalog = general_reimbursement.get_general_catalog

    def read_in_worker(database):
        with pytest.raises(RuntimeError, match="no running event loop"):
            asyncio.get_running_loop()
        return get_catalog(database)

    monkeypatch.setattr(general_reimbursement, "get_general_catalog", read_in_worker)
    refreshed = await refresh_general_catalog(client.app.state.database_session_factory, workflow)
    assert refreshed.reimbursement.process_code == GENERAL_CODE


def test_admin_general_template_reports_the_persisted_schema_fingerprint(client_factory):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    workflow = GeneralWorkflow()
    client.app.state.dingtalk_workflow = workflow
    path = "/api/admin/oa/templates/general"
    assert client.get(path).status_code == 401
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    assert client.get(path).json()["data"] is None
    body = {
        "processCode": GENERAL_CODE,
        "schemaFingerprint": workflow.general.fingerprint,
        "expectedConfigVersion": 0,
    }
    assert client.put(path, json=body).status_code == 403
    saved = client.put(path, headers=headers, json=body)
    assert saved.status_code == 200, saved.text
    stored = client.get(path).json()["data"]
    assert stored == saved.json()["data"]
    assert stored["schemaFingerprint"] == workflow.general.fingerprint
    assert stored["status"] == "COMPATIBLE"


def test_general_template_save_rechecks_session_after_remote_schema(client_factory):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}

    class Workflow(GeneralWorkflow):
        async def get_form_schema(self, process_code):
            result = await super().get_form_schema(process_code)
            with client.app.state.database_session_factory() as database:
                database.query(UserSession).delete()
                database.commit()
            return result

    workflow = Workflow()
    client.app.state.dingtalk_workflow = workflow
    response = client.put("/api/admin/oa/templates/general", headers=headers, json={
        "processCode": GENERAL_CODE, "schemaFingerprint": workflow.general.fingerprint,
        "expectedConfigVersion": 0,
    })
    assert response.status_code == 401, response.text


@pytest.mark.parametrize("kind", ["excel", "bundle"])
def test_general_attachment_preview_rechecks_template_after_rendering(
    client_factory, monkeypatch, kind
):
    client = client_factory(auth_mock_enabled=True)
    token = mock_login(client)["csrfToken"]
    headers = {"X-CSRF-Token": token}
    asyncio.run(configure_profiles(client.app, GeneralWorkflow()))
    root = "/api/reimbursements/drafts"
    created = client.post(
        root,
        headers=headers,
        json={"kind": "general", "expectedRevision": 0, "input": {"items": []}},
    )
    assert created.status_code == 201, created.text
    draft = created.json()["data"]
    uploaded = _upload(
        client, token, draft["id"], revision=draft["revision"], name="synthetic-proof.png",
        role="ATTACHMENT_ONLY", attachment_kind="other",
    )
    assert uploaded.status_code == 201, uploaded.text
    path = f"{root}/{draft['id']}"
    saved = client.put(path, headers=headers, json={
        "expectedRevision": uploaded.json()["data"]["revision"],
        "input": {
            "companyValue": "synthetic-company",
            "budgetCodeValue": "synthetic-budget",
            "items": [{
                "category": "office", "subjectValue": "synthetic-subject-0", "date": "2026-11-10",
                "displayDate": "11月10日", "amount": "12.50", "description": "合成费用",
            }],
        },
    })
    assert saved.status_code == 200, saved.text

    def render(*_args, **_kwargs):
        with client.app.state.database_session_factory() as database:
            profile = database.get(OaTemplateProfile, PROFILE_KEY)
            profile.compatibility_status = "DRIFTED"
            database.commit()
        return pdf_bytes("Synthetic attachment preview")

    if kind == "excel":
        async def convert(*args):
            return render(*args)

        monkeypatch.setattr(reimbursement_preview, "render_workbook_pdf", convert)
    else:
        async def run_worker(function, *args, **_kwargs):
            return function(*args)

        def apply_limits(limits):
            assert limits == client.app.state.settings.file_worker_limits

        monkeypatch.setattr(client.app.state.bundle_preview_runner, "_run_sync", run_worker)
        monkeypatch.setattr(receipt_bundle, "apply_worker_limits", apply_limits)
        monkeypatch.setattr(receipt_bundle, "generate_receipt_bundle", render)
    revision = saved.json()["data"]["revision"]
    response = client.post(
        f"{path}/attachment-preview/{kind}", headers=headers, json={"expectedRevision": revision}
    )
    assert response.status_code == 409, response.text
    assert response.json()["error"]["code"] == "OA_GENERAL_TEMPLATE_CHANGED"
    assert client.get(path, headers=headers).json()["data"]["revision"] == revision


def test_general_template_confirmation_and_excel_share_draft_binding(client_factory, monkeypatch):
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    workflow = GeneralWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    root = "/api/reimbursements/drafts"
    draft = client.post(
        root,
        headers=headers,
        json={
            "kind": "general",
            "expectedRevision": 0,
            "input": {"items": []},
        },
    ).json()["data"]
    uploaded = _upload(
        client,
        login["csrfToken"],
        draft["id"],
        revision=draft["revision"],
        name="synthetic-proof.png",
        role="ATTACHMENT_ONLY",
        attachment_kind="other",
    )
    assert uploaded.status_code == 201, uploaded.text
    path = f"{root}/{draft['id']}"
    saved = client.put(
        path,
        headers=headers,
        json={
            "expectedRevision": uploaded.json()["data"]["revision"],
            "input": {
                "companyValue": "synthetic-company",
                "budgetCodeValue": "synthetic-budget",
                "items": [
                    {
                        "category": "office",
                        "subjectValue": "synthetic-subject-0",
                        "date": "2026-11-10",
                        "displayDate": "11月10日",
                        "amount": "12.50",
                        "description": "合成费用",
                    }
                ],
            },
        },
    )
    assert saved.status_code == 200, saved.text
    revision = {"expectedRevision": saved.json()["data"]["revision"]}
    assert client.post(f"{path}/excel-preview", headers=headers, json=revision).status_code == 200

    def confirm(schema, version):
        with client.app.state.database_session_factory() as database:
            return confirm_general_catalog(
                database, schema=schema, expected_version=version, administrator="mock-user"
            ).config_version

    assert confirm(workflow.general, 1) == 1
    renamed = _schema(
        GENERAL_CODE,
        tuple(
            replace(
                component,
                options=(replace(component.options[0], label="预算改名"), *component.options[1:]),
            )
            if component.component_id == "budget"
            else component
            for component in workflow.general.components
        ),
    )
    workflow.schemas[GENERAL_CODE] = renamed
    assert confirm(renamed, 1) == 1
    assert client.post(f"{path}/excel-preview", headers=headers, json=revision).status_code == 200

    workbook_generator = excel_generator.generate_expense_workbook
    stopped_budget = _schema(
        GENERAL_CODE,
        tuple(
            replace(component, options=component.options[1:])
            if component.component_id == "budget"
            else component
            for component in renamed.components
        ),
    )

    def stop_budget_during_generation(**kwargs):
        workflow.schemas[GENERAL_CODE] = stopped_budget
        assert confirm(stopped_budget, 1) == 1
        return workbook_generator(**kwargs)

    with monkeypatch.context() as context:
        context.setattr(
            excel_generator, "generate_expense_workbook", stop_budget_during_generation
        )
        rejected_preview = client.post(f"{path}/excel-preview", headers=headers, json=revision)
    rejected_review = client.post(f"{path}/review", headers=headers, json=revision)
    read_schema = workflow.get_form_schema
    schema_reads = []

    async def counted_schema(process_code):
        schema_reads.append(process_code)
        return await read_schema(process_code)

    monkeypatch.setattr(workflow, "get_form_schema", counted_schema)

    def native_download():
        schema_reads.clear()
        ticket = client.post(f"{path}/excel-preview-ticket", headers=headers, json=revision)
        assert ticket.status_code == 200, ticket.text
        assert schema_reads == []
        preview = ticket.json()["data"]
        response = client.get(preview["downloadUrl"], headers={
            "X-Reimbursement-Download-Token": preview["downloadToken"],
        })
        assert schema_reads == [GENERAL_CODE]
        return response

    rejected_native = native_download()
    for response in (rejected_preview, rejected_review, rejected_native):
        assert response.status_code == 422, response.headers.get("Content-Type")
        assert response.json()["error"]["code"] == "REIMBURSEMENT_BUDGET_OPTION_INVALID"
    # Restore the upstream budget while SQLite still contains the disabled options.
    workflow.schemas[GENERAL_CODE] = renamed
    assert native_download().status_code == 200
    options = client.get("/api/oa/reimbursements/options?kind=general&storedOnly=true")
    assert options.status_code == 200
    assert schema_reads == [GENERAL_CODE]
    values = [option["value"] for option in options.json()["data"]["budgetCodeOptions"]]
    assert "synthetic-budget" in values
    assert confirm(renamed, 1) == 1

    rebound = _schema("PROC-SYNTHETIC-REBIND", renamed.components)
    workflow.schemas[rebound.process_code] = rebound
    assert confirm(rebound, 1) == 2
    for endpoint in ("excel-preview", "review"):
        response = client.post(f"{path}/{endpoint}", headers=headers, json=revision)
        assert response.status_code == 409, response.text[:200]
        assert response.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_TEMPLATE_CHANGED"
    related = client.put(
        f"{path}/general-approvals",
        headers=headers,
        json={**revision, "instanceIds": [PURCHASE_INSTANCE]},
    )
    assert related.status_code == 409, related.text
    assert related.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_TEMPLATE_CHANGED"
    assert client.get(path).json()["data"]["revision"] == revision["expectedRevision"]


def test_approval_descriptions_are_searchable_saved_restored_and_preserved_on_removal(
    client_factory,
):
    class DescribedWorkflow(GeneralWorkflow):
        async def get_process_instance_summary(self, instance_id):
            entry = await super().get_process_instance_summary(instance_id)
            return replace(
                entry,
                summary_fields=(
                    ApprovalSummaryField("所属公司", "合成公司"),
                    ApprovalSummaryField("预算项目", "SYNTHETIC-SEARCH-42"),
                ),
            )

    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    workflow = DescribedWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    page = client.get(
        "/api/oa/general-approvals", params={"processCode": PURCHASE_CODE, "q": "search-42"}
    ).json()["data"]
    assert page["items"]
    entry = next(item for item in page["items"] if item["processInstanceId"] == PURCHASE_INSTANCE)
    assert entry["summaryFields"][1]["value"] == "SYNTHETIC-SEARCH-42"
    assert (
        client.get(
            "/api/oa/general-approvals", params={"processCode": PURCHASE_CODE, "q": "not-present"}
        ).json()["data"]["items"]
        == []
    )
    draft = client.post(
        "/api/reimbursements/drafts",
        headers=headers,
        json={
            "kind": "general",
            "expectedRevision": 0,
            "input": {"items": []},
        },
    ).json()["data"]
    path = f"/api/reimbursements/drafts/{draft['id']}"
    linked = client.put(
        f"{path}/general-approvals",
        headers=headers,
        json={
            "expectedRevision": draft["revision"],
            "instanceIds": [PURCHASE_INSTANCE],
        },
    )
    assert linked.status_code == 200, linked.text
    current = client.get(path).json()["data"]
    assert (
        current["input"]["generalApprovalSummaries"][0]["summaryFields"] == entry["summaryFields"]
    )
    saved = client.get(f"{path}/general-approvals").json()["data"]
    assert saved[0]["summaryFields"] == entry["summaryFields"]
    forged = json.loads(json.dumps(current["input"]))
    forged["generalApprovalSummaries"][0]["summaryFields"] = [
        {"label": "伪造", "value": "客户端值"}
    ]
    updated = client.put(
        path,
        headers=headers,
        json={
            "expectedRevision": current["revision"],
            "input": forged,
        },
    )
    assert updated.status_code == 200, updated.text
    current = updated.json()["data"]
    assert (
        current["input"]["generalApprovalSummaries"][0]["summaryFields"] == entry["summaryFields"]
    )
    removed = client.put(
        f"{path}/general-approvals",
        headers=headers,
        json={
            "expectedRevision": current["revision"],
            "instanceIds": [],
        },
    )
    assert removed.status_code == 200, removed.text
    assert removed.json()["data"]["input"].get("generalApprovalIds", []) == []


def test_general_approval_removal_works_when_both_saved_approvals_are_unavailable(client_factory):
    class UnavailableApprovals(GeneralWorkflow):
        unavailable = False

        async def get_process_instance(self, instance_id):
            if self.unavailable:
                raise ApiError("SYNTHETIC_APPROVAL_NOT_FOUND", "审批已不可用", 404)
            if instance_id == "second-approval":
                return replace(
                    await super().get_process_instance(PURCHASE_INSTANCE), instance_id=instance_id
                )
            return await super().get_process_instance(instance_id)

    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    workflow = UnavailableApprovals()
    asyncio.run(configure_profiles(client.app, workflow))
    created = client.post(
        "/api/reimbursements/drafts",
        headers=headers,
        json={"kind": "general", "expectedRevision": 0, "input": {"items": []}},
    )
    assert created.status_code == 201, created.text
    draft = created.json()["data"]
    url = f"/api/reimbursements/drafts/{draft['id']}/general-approvals"
    linked = client.put(
        url,
        headers=headers,
        json={
            "expectedRevision": draft["revision"],
            "instanceIds": [PURCHASE_INSTANCE, "second-approval"],
        },
    )
    assert linked.status_code == 200, linked.text
    workflow.unavailable = True
    unchanged = linked.json()["data"]
    remaining = client.put(
        url,
        headers=headers,
        json={"expectedRevision": unchanged["revision"], "instanceIds": ["second-approval"]},
    )
    assert remaining.status_code == 200, remaining.text
    saved = remaining.json()["data"]
    assert saved["input"]["generalApprovalIds"] == ["second-approval"]
    assert (
        saved["input"]["generalApprovalSummaries"]
        == unchanged["input"]["generalApprovalSummaries"][1:]
    )
    assert (
        client.put(
            url,
            headers=headers,
            json={"expectedRevision": unchanged["revision"], "instanceIds": []},
        ).status_code
        == 409
    )
    cleared = client.put(
        url,
        headers=headers,
        json={"expectedRevision": saved["revision"], "instanceIds": []},
    )
    assert cleared.status_code == 200, cleared.text
    assert not cleared.json()["data"]["input"].get("generalApprovalIds")


def _seed_legacy_general_approval_ids(client, headers, instance_ids):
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


def test_legacy_saved_approvals_report_partial_failures_with_request_number(client_factory):
    failures = {
        "synthetic-busy": ("DINGTALK_UPSTREAM_BUSY", "钉钉服务繁忙，请稍后重试"),
        "synthetic-timeout": ("DINGTALK_REQUEST_TIMEOUT", "等待钉钉响应超时，请稍后重试"),
        "synthetic-quota": ("DINGTALK_API_QUOTA_EXCEEDED", "钉钉额度不足，请等额度恢复后重试"),
    }
    reads = []

    class LegacyApprovals(GeneralWorkflow):
        async def get_process_instance_summary(self, instance_id):
            reads.append(instance_id)
            if instance_id in failures:
                code, message = failures[instance_id]
                raise ApiError(code, message, 503)
            return await super().get_process_instance_summary(instance_id)

    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    asyncio.run(configure_profiles(client.app, LegacyApprovals()))
    unread = [f"synthetic-unread-{i}" for i in range(15)]
    draft_ids = [PURCHASE_INSTANCE, "synthetic-other-user", *failures, *unread]
    draft = _seed_legacy_general_approval_ids(client, headers, draft_ids)
    path = f"/api/reimbursements/drafts/{draft['id']}/general-approvals"
    response = client.get(path, headers={"X-Request-ID": "synthetic-legacy-request"})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["requestId"] == response.headers["X-Request-ID"] == "synthetic-legacy-request"
    assert [entry["processInstanceId"] for entry in result["data"]] == [PURCHASE_INSTANCE]
    assert result["failures"] == [
        {
            "processInstanceId": "synthetic-other-user",
            "code": "OA_GENERAL_APPROVAL_NOT_OWNED",
            "message": "无法确认这张审批由本人发起，请取消关联",
        },
        *[
            {"processInstanceId": instance_id, "code": code, "message": message}
            for instance_id, (code, message) in failures.items()
        ],
        *[
            {
                "processInstanceId": instance_id,
                "code": "DINGTALK_API_QUOTA_EXCEEDED",
                "message": "钉钉企业 API 调用额度已达上限，本次未读取这张审批。额度恢复后请重试",
            }
            for instance_id in unread
        ],
    ]
    assert reads == draft_ids[:5]
    reads.clear()
    retry = client.get(path, params=[
        ("instanceId", "synthetic-timeout"), ("instanceId", "synthetic-not-in-draft"),
    ])
    assert retry.status_code == 200, retry.text
    assert retry.json()["failures"] == [result["failures"][2]]
    assert reads == ["synthetic-timeout"]
    removed = client.put(
        path, headers=headers,
        json={"expectedRevision": draft["revision"], "instanceIds": [PURCHASE_INSTANCE]},
    )
    assert removed.status_code == 200, removed.text
    assert removed.json()["data"]["input"]["generalApprovalIds"] == [PURCHASE_INSTANCE]


@pytest.mark.parametrize("code,message", [
    ("DINGTALK_PERMISSION_MISSING", "钉钉应用权限不足，请联系管理员"),
    ("DINGTALK_IP_NOT_ALLOWED", "服务器出口 IP 不在钉钉应用白名单，请联系管理员检查配置"),
])
def test_legacy_saved_approval_batch_stops_on_configuration_denial(client_factory, code, message):
    calls = []

    class DeniedDetails(GeneralWorkflow):
        async def get_process_instance_summary(self, instance_id):
            calls.append(instance_id)
            if instance_id != PURCHASE_INSTANCE:
                raise ApiError(code, message, 502)
            return await super().get_process_instance_summary(instance_id)

    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    asyncio.run(configure_profiles(client.app, DeniedDetails()))
    draft = _seed_legacy_general_approval_ids(
        client, headers, [PURCHASE_INSTANCE, "synthetic-denied", "synthetic-unread"],
    )
    response = client.get(
        f"/api/reimbursements/drafts/{draft['id']}/general-approvals",
        headers={"X-Request-ID": "synthetic-config-denial"},
    )
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["requestId"] == response.headers["X-Request-ID"] == "synthetic-config-denial"
    assert calls == [PURCHASE_INSTANCE, "synthetic-denied"]
    assert [entry["processInstanceId"] for entry in result["data"]] == [PURCHASE_INSTANCE]
    assert result["failures"] == [
        {"processInstanceId": "synthetic-denied", "code": code, "message": message},
        {
            "processInstanceId": "synthetic-unread",
            "code": code,
            "message": f"{message}。本次未读取这张审批",
        },
    ]


@pytest.mark.parametrize("revoked", [False, True])
def test_legacy_saved_approval_read_preserves_partial_results_only_for_live_session(
    client_factory, monkeypatch, revoked,
):
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    monkeypatch.setattr(reimbursement_drafts, "_LEGACY_APPROVAL_READ_TIMEOUT_SECONDS", 0.03)

    class InterruptedApprovals(GeneralWorkflow):
        async def get_process_instance_summary(self, instance_id):
            if instance_id == "synthetic-pending":
                if revoked:
                    with client.app.state.database_session_factory() as database:
                        database.query(UserSession).delete()
                        database.commit()
                    raise ApiError("DINGTALK_REQUEST_TIMEOUT", "等待钉钉响应超时", 503)
                await asyncio.Event().wait()
            return await super().get_process_instance_summary(instance_id)

    asyncio.run(configure_profiles(client.app, InterruptedApprovals()))
    draft = _seed_legacy_general_approval_ids(
        client, headers, [PURCHASE_INSTANCE, "synthetic-pending"],
    )
    response = client.get(
        f"/api/reimbursements/drafts/{draft['id']}/general-approvals",
        headers={"X-Request-ID": "synthetic-partial-details"},
    )
    result = response.json()
    assert result["requestId"] == "synthetic-partial-details"
    if revoked:
        assert response.status_code == 401
        assert result["error"]["code"] == "UNAUTHORIZED"
        assert "data" not in result
    else:
        assert response.status_code == 200, response.text
        assert result["data"][0]["processInstanceId"] == PURCHASE_INSTANCE
        assert result["failures"][0]["code"] == "GENERAL_APPROVAL_DETAIL_READ_DEFERRED"


def test_general_template_rejects_a_restricted_relation_policy(client_factory):
    client = client_factory(auth_mock_enabled=True)
    workflow = GeneralWorkflow()
    restricted = _schema(
        GENERAL_CODE,
        tuple(
            replace(
                component,
                related_template_policy=RelatedTemplatePolicy("RESTRICTED", (PURCHASE_CODE,)),
            )
            if component.component_id == "related"
            else component
            for component in workflow.general.components
        ),
    )
    with client.app.state.database_session_factory() as database:
        with pytest.raises(ApiError, match="关联审批单.*所有审批模板"):
            confirm_general_catalog(
                database, schema=restricted, expected_version=0, administrator="mock-user"
            )


def test_general_approval_search_returns_all_owned_statuses(client_factory):
    states = {
        "synthetic-approved": ("COMPLETED", "agree", "mock-user"),
        "synthetic-running": ("RUNNING", "agree", "mock-user"),
        "synthetic-terminated": ("TERMINATED", "agree", "mock-user"),
        "synthetic-refused": ("COMPLETED", "refuse", "mock-user"),
        "synthetic-unknown-result": ("COMPLETED", None, "mock-user"),
        "synthetic-other-owner": ("COMPLETED", "agree", "synthetic-other-user"),
    }

    class MixedWorkflow(GeneralWorkflow):
        requested_statuses = []

        async def list_visible_templates(self, user_id):
            return (WorkflowVisibleTemplate(PURCHASE_CODE, "采购申请"),), True

        async def list_process_instance_ids(self, **query):
            self.requested_statuses.append(query["statuses"])
            return WorkflowInstanceIdPage(tuple(states), None)

        async def get_process_instance(self, instance_id):
            source = await super().get_process_instance(PURCHASE_INSTANCE)
            status, result, owner = states[instance_id]
            return replace(
                source,
                instance_id=instance_id,
                status=status,
                result=result,
                originator_user_id=owner,
            )

    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    workflow = MixedWorkflow()
    client.app.state.dingtalk_workflow = workflow
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()
    response = client.get("/api/oa/general-approvals", params={
        "processCode": PURCHASE_CODE, "from": today, "to": today,
    })
    assert response.status_code == 200, response.text
    page = response.json()["data"]
    assert {item["processInstanceId"] for item in page["items"]} == set(states) - {
        "synthetic-other-owner"
    }
    assert {item["processCode"] for item in page["items"]} == {PURCHASE_CODE}
    assert page["complete"] is True
    assert workflow.requested_statuses == [("COMPLETED", "RUNNING", "TERMINATED")]


def test_general_selection_rechecks_login_after_remote_verification(client_factory):
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}

    class LogoutDuringLookup(GeneralWorkflow):
        async def get_process_instance_summary(self, instance_id):
            result = await super().get_process_instance_summary(instance_id)
            logout = await asyncio.to_thread(client.post, "/api/auth/logout", headers=headers)
            assert logout.status_code == 200
            return result

    asyncio.run(configure_profiles(client.app, LogoutDuringLookup()))
    draft = client.post(
        "/api/reimbursements/drafts", headers=headers,
        json={"kind": "general", "expectedRevision": 0, "input": {"items": []}},
    ).json()["data"]
    path = f"/api/reimbursements/drafts/{draft['id']}"
    response = client.put(
        path + "/general-approvals", headers=headers,
        json={"expectedRevision": draft["revision"], "instanceIds": [PURCHASE_INSTANCE]},
    )
    assert response.status_code == 401
    assert "data" not in response.json()
    mock_login(client)
    saved = client.get(path).json()["data"]
    assert saved["revision"] == draft["revision"]
    assert saved["input"] == draft["input"]


@pytest.mark.parametrize(
    "status,result",
    [("RUNNING", None), ("TERMINATED", "agree"), ("COMPLETED", "refuse"), ("COMPLETED", None)],
)
def test_general_approval_selection_accepts_all_owned_states(client_factory, status, result):
    class UnapprovedWorkflow(GeneralWorkflow):
        async def get_process_instance(self, instance_id):
            source = await super().get_process_instance(instance_id)
            return (
                replace(source, status=status, result=result)
                if instance_id == PURCHASE_INSTANCE
                else source
            )

    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    workflow = UnapprovedWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    created = client.post(
        "/api/reimbursements/drafts",
        headers=headers,
        json={"kind": "general", "expectedRevision": 0, "input": {"items": []}},
    )
    assert created.status_code == 201, created.text
    draft = created.json()["data"]
    response = client.put(
        f"/api/reimbursements/drafts/{draft['id']}/general-approvals",
        headers=headers,
        json={"expectedRevision": draft["revision"], "instanceIds": [PURCHASE_INSTANCE]},
    )
    assert response.status_code == 200, response.text
    current = client.get(f"/api/reimbursements/drafts/{draft['id']}").json()["data"]
    assert current["revision"] == draft["revision"] + 1
    assert current["input"]["generalApprovalIds"] == [PURCHASE_INSTANCE]
    assert current["input"]["generalApprovalSummaries"][0]["status"] == status


@pytest.mark.parametrize(
    "status,result",
    [("RUNNING", None), ("TERMINATED", "agree"), ("COMPLETED", "refuse"), ("COMPLETED", None)],
)
def test_general_rechecks_association_ownership_before_preview_and_submit(
    client_factory, monkeypatch, status, result
):
    class ChangedWorkflow(GeneralWorkflow):
        revoked = False
        hold_details = False
        hold_schema = False
        timeout_details = False
        preview_schema_reads = 0
        preview_details = 0

        async def get_form_schema(self, process_code):
            self.preview_schema_reads += 1
            if self.hold_schema:
                await asyncio.Event().wait()
            return await super().get_form_schema(process_code)

        async def get_process_instance_summary(self, instance_id):
            self.preview_details += 1
            if self.hold_details:
                await asyncio.Event().wait()
            if self.timeout_details:
                raise DingTalkOpenAPIError(http_status=None, failure_kind="timeout")
            return await super().get_process_instance_summary(instance_id)

        async def get_process_instance(self, instance_id):
            source = await super().get_process_instance(instance_id)
            if instance_id != PURCHASE_INSTANCE:
                return source
            if self.revoked:
                return replace(
                    source, status="TERMINATED", originator_user_id="synthetic-other-owner"
                )
            return replace(source, status=status, result=result)

    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    workflow = ChangedWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    client.app.state.settings.dingtalk_oa_worker_enabled = True
    created = client.post(
        "/api/reimbursements/drafts",
        headers=headers,
        json={"kind": "general", "expectedRevision": 0, "input": {"items": []}},
    )
    assert created.status_code == 201, created.text
    draft = created.json()["data"]
    uploaded = _upload(
        client,
        login["csrfToken"],
        draft["id"],
        revision=draft["revision"],
        name="synthetic-proof.png",
        role="ATTACHMENT_ONLY",
        attachment_kind="other",
    )
    assert uploaded.status_code == 201, uploaded.text
    path = f"/api/reimbursements/drafts/{draft['id']}"
    saved = client.put(
        path,
        headers=headers,
        json={
            "expectedRevision": uploaded.json()["data"]["revision"],
            "input": {
                "companyValue": "synthetic-company",
                "budgetCodeValue": "synthetic-budget",
                "items": [
                    {
                        "category": "office",
                        "subjectValue": "synthetic-subject-0",
                        "date": "2026-11-10",
                        "amount": "12.50",
                        "description": "合成费用",
                        "displayDate": "11月10日",
                    }
                ],
            },
        },
    )
    assert saved.status_code == 200, saved.text
    associated = client.put(
        f"{path}/general-approvals",
        headers=headers,
        json={
            "expectedRevision": saved.json()["data"]["revision"],
            "instanceIds": [PURCHASE_INSTANCE],
        },
    )
    assert associated.status_code == 200, associated.text
    draft = associated.json()["data"]
    revision = {"expectedRevision": draft["revision"]}
    initial_preview = client.post(f"{path}/excel-preview", headers=headers, json=revision)
    assert initial_preview.status_code == 200, initial_preview.text
    persist_review = reimbursement_drafts._persist_review_ready

    def persist_off_loop(*args, **kwargs):
        with pytest.raises(RuntimeError, match="no running event loop"):
            asyncio.get_running_loop()
        return persist_review(*args, **kwargs)

    monkeypatch.setattr(reimbursement_drafts, "_persist_review_ready", persist_off_loop)
    reviewed = client.post(f"{path}/review", headers=headers, json=revision)
    assert reviewed.status_code == 200, reviewed.text
    draft = reviewed.json()["data"]
    revision = {"expectedRevision": draft["revision"]}
    counts = workflow.preview_schema_reads, workflow.preview_details
    ticket = client.post(f"{path}/excel-preview-ticket", headers=headers, json=revision)
    assert ticket.status_code == 200
    download = ticket.json()["data"]
    assert (workflow.preview_schema_reads, workflow.preview_details) == counts
    download_headers = {"X-Reimbursement-Download-Token": download["downloadToken"]}
    native = client.get(download["downloadUrl"], headers=download_headers)
    assert native.status_code == 200
    assert (workflow.preview_schema_reads, workflow.preview_details) == (
        counts[0] + 1, counts[1] + 1,
    )
    submit_path = f"/api/oa/reimbursements/{draft['id']}/submit"
    submit_headers = {**headers, "Idempotency-Key": "44000000-0000-4000-8000-000000000000"}
    with monkeypatch.context() as stalled:
        stalled.setattr(workflow, "hold_details", True)
        stalled.setattr(general_approvals, "_SUBMISSION_APPROVAL_READ_TIMEOUT_SECONDS", 0.01)
        for endpoint, request_headers in (
            (f"{path}/review", headers),
            (submit_path, submit_headers),
        ):
            timed_out = client.post(endpoint, headers=request_headers, json=revision)
            assert timed_out.status_code == 504, timed_out.text
            assert timed_out.json()["error"]["code"] == "OA_GENERAL_APPROVAL_CHECK_TIMEOUT"
    with monkeypatch.context() as stalled:
        stalled.setattr(workflow, "hold_schema", True)
        for module in (reimbursement_drafts, reimbursement_submissions):
            stalled.setattr(module, "GENERAL_PREFLIGHT_TIMEOUT_SECONDS", 0.01)
        for endpoint, request_headers in (
            (f"{path}/review", headers),
            (submit_path, submit_headers),
        ):
            timed_out = client.post(endpoint, headers=request_headers, json=revision)
            assert timed_out.status_code == 504, timed_out.text
            assert timed_out.json()["error"]["code"] == "OA_GENERAL_APPROVAL_CHECK_TIMEOUT"
    with monkeypatch.context() as stalled:
        stalled.setattr(workflow, "timeout_details", True)
        for endpoint, request_headers in (
            (f"{path}/review", headers),
            (submit_path, submit_headers),
        ):
            timed_out = client.post(endpoint, headers=request_headers, json=revision)
            assert timed_out.status_code == 504, timed_out.text
            assert timed_out.json()["error"]["code"] == "OA_GENERAL_APPROVAL_CHECK_TIMEOUT"
    assert client.get(path).json()["data"]["revision"] == draft["revision"]
    with client.app.state.database_session_factory() as database:
        assert database.query(ReimbursementSubmission).count() == 0

    workflow.revoked = True
    before_review = workflow.preview_details
    stale_review = client.post(
        f"{path}/review", headers=headers, json={"expectedRevision": draft["revision"] - 1},
    )
    assert stale_review.status_code == 409, stale_review.text
    assert workflow.preview_details == before_review
    rejected_review = client.post(f"{path}/review", headers=headers, json=revision)
    assert rejected_review.status_code == 422, rejected_review.text
    assert rejected_review.json()["error"]["code"] == "OA_GENERAL_APPROVAL_NOT_OWNED"
    assert client.get(path).json()["data"]["revision"] == draft["revision"]
    counts = workflow.preview_schema_reads, workflow.preview_details
    stale = client.post(
        submit_path,
        headers=submit_headers,
        json={"expectedRevision": draft["revision"] - 1},
    )
    assert stale.status_code == 409, stale.text
    assert stale.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_REVISION_CONFLICT"
    assert (workflow.preview_schema_reads, workflow.preview_details) == counts
    amount_changed = client.post(
        submit_path,
        headers=submit_headers,
        json={**revision, "expectedTotalAmount": "12.49"},
    )
    assert amount_changed.status_code == 409, amount_changed.text
    assert amount_changed.json()["error"]["code"] == "REIMBURSEMENT_TOTAL_CHANGED"
    assert (workflow.preview_schema_reads, workflow.preview_details) == (counts[0] + 1, counts[1])
    ticket = client.post(f"{path}/excel-preview-ticket", headers=headers, json=revision)
    assert ticket.status_code == 200
    download = ticket.json()["data"]
    download_headers = {"X-Reimbursement-Download-Token": download["downloadToken"]}
    failure_path = f"{path}/excel-preview/native-failure"
    assert client.get(failure_path, headers=download_headers).json()["data"] is None
    native = client.get(download["downloadUrl"], headers=download_headers)
    for rejected in (
        client.post(f"{path}/excel-preview", headers=headers, json=revision),
        native,
    ):
        assert rejected.status_code == 422
        assert rejected.json()["error"]["code"] == "OA_GENERAL_APPROVAL_NOT_OWNED"
    counts = workflow.preview_schema_reads, workflow.preview_details
    failure = client.get(failure_path, headers=download_headers)
    assert failure.headers["cache-control"] == "no-store"
    assert failure.json()["data"] == {
        **native.json()["error"], "requestId": native.json()["requestId"],
    }
    assert client.get(failure_path).json()["data"] is None
    another_path = failure_path.replace(draft["id"], "other-draft")
    assert client.get(another_path, headers=download_headers).json()["data"] is None
    other_session = TestClient(client.app)
    try:
        assert other_session.get(failure_path, headers=download_headers).status_code == 401
        mock_login(other_session)
        assert other_session.get(failure_path, headers=download_headers).json()["data"] is None
    finally:
        other_session.close()
    assert (workflow.preview_schema_reads, workflow.preview_details) == counts
    rejected = client.post(submit_path, headers=submit_headers, json=revision)
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["error"]["code"] == "OA_GENERAL_APPROVAL_NOT_OWNED"
    current = client.get(path).json()["data"]
    assert current["revision"] == draft["revision"]
    assert current["status"] == "REVIEW_READY"
    require_active = SessionIdentity.require_active

    def revoke_after_initial_check(identity, database):
        require_active(identity, database)
        with client.app.state.database_session_factory() as other_database:
            record = other_database.get(UserSession, identity.session_id_hash)
            assert record is not None
            other_database.delete(record)
            other_database.commit()

    with TestClient(client.app) as review_client, monkeypatch.context() as during_review:
        other_login = mock_login(review_client)
        during_review.setattr(workflow, "revoked", False)
        during_review.setattr(SessionIdentity, "require_active", revoke_after_initial_check)
        rejected = review_client.post(
            f"{path}/review", headers={"X-CSRF-Token": other_login["csrfToken"]}, json=revision
        )
        assert rejected.status_code == 401, rejected.text
    assert client.get(path).json()["data"]["revision"] == draft["revision"]
    removed = client.put(
        f"{path}/general-approvals", headers=headers, json={**revision, "instanceIds": []}
    )
    assert removed.status_code == 200, removed.text
    assert removed.json()["data"]["input"].get("generalApprovalIds", []) == []
    assert client.get(f"{path}/files").json()["data"]["items"]


@pytest.mark.parametrize("failure", [None, "directory", "list", "detail"])
def test_general_approval_search_reports_incomplete_stage(client_factory, failure, capsys):
    class PartialWorkflow(GeneralWorkflow):
        async def list_visible_templates(self, user_id):
            return (WorkflowVisibleTemplate(PURCHASE_CODE, "采购申请"),), failure != "directory"

        async def list_process_instance_ids(self, **query):
            if failure == "list":
                raise DingTalkOpenAPIError(http_status=503)
            return WorkflowInstanceIdPage(
                (PURCHASE_INSTANCE, "synthetic-unavailable")
                if failure == "detail"
                else (PURCHASE_INSTANCE,),
                None,
            )

        async def get_process_instance(self, instance_id):
            if instance_id == "synthetic-unavailable":
                raise DingTalkOpenAPIError(http_status=503)
            source = await super().get_process_instance(instance_id)
            return replace(source, status="COMPLETED", result="agree")

    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    client.app.state.dingtalk_workflow = PartialWorkflow()
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()
    response = client.get("/api/oa/general-approvals", params={
        "processCode": PURCHASE_CODE, "from": today, "to": today,
    })
    assert response.status_code == 200, response.text
    page = response.json()["data"]
    assert page.get("incompleteReasons", []) == ([failure] if failure else [])
    assert page["complete"] is (failure is None)
    assert [row["processInstanceId"] for row in page["items"]] == (
        [] if failure == "list" else [PURCHASE_INSTANCE]
    )
    if failure == "detail":
        records = [
            json.loads(line)
            for line in capsys.readouterr().err.splitlines()
            if line.startswith("{")
            and json.loads(line).get("logger") == "app.services.general_approvals"
        ]
        assert len(records) == 1
        assert records[0]["errorCode"] == "DINGTALK_OPENAPI_FAILED"
        assert "synthetic-unavailable" not in json.dumps(records[0])
        assert PURCHASE_INSTANCE not in json.dumps(records[0])


@pytest.mark.parametrize("directory_partial", [False, True])
def test_general_approval_search_resumes_within_the_same_template_and_day(
    client_factory, directory_partial
):
    class BusyWorkflow(GeneralWorkflow):
        fail_directory_once = False
        directory_reads = 0

        async def list_visible_templates(self, user_id):
            if self.fail_directory_once:
                self.fail_directory_once = False
                raise DingTalkOpenAPIError(http_status=429)
            self.directory_reads += 1
            return (WorkflowVisibleTemplate(PURCHASE_CODE, "采购申请"),), not (
                directory_partial and self.directory_reads == 1
            )

        async def list_process_instance_ids(self, *, process_code, next_token, **_query):
            if process_code != PURCHASE_CODE:
                return WorkflowInstanceIdPage((), None)
            end = min(next_token + 20, 321)
            return WorkflowInstanceIdPage(
                tuple(f"synthetic-busy-{i}" for i in range(next_token, end)),
                end if end < 321 else None,
            )

        async def get_process_instance(self, instance_id):
            item = await super().get_process_instance(PURCHASE_INSTANCE)
            return replace(
                item,
                instance_id=instance_id,
                title="唯一目标" if instance_id.endswith("-320") else "其他审批",
            )

    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    workflow = BusyWorkflow()
    client.app.state.dingtalk_workflow = workflow
    cache_clock = [0.0]
    client.app.state.general_approval_browser = GeneralApprovalBrowser(clock=lambda: cache_clock[0])
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()
    url = "/api/oa/general-approvals"
    params = {"processCode": PURCHASE_CODE, "from": today, "to": today, "q": "唯一目标"}
    seen = set()
    for _ in range(10):
        response = client.get(url, params=params)
        assert response.status_code == 200, response.text
        page = response.json()["data"]
        if page["items"]:
            assert page["items"][0]["processInstanceId"] == "synthetic-busy-320"
            assert page["complete"] is not directory_partial
            assert page["incompleteReasons"] == (["directory"] if directory_partial else [])
            break
        cursor = page.get("nextCursor")
        assert cursor and cursor not in seen
        assert len(cursor) <= 256
        if not seen:
            changed_type = client.get(
                url, params={"from": today, "to": today, "q": "唯一目标", "cursor": cursor}
            )
            assert changed_type.status_code == 422
            assert changed_type.json()["error"]["code"] == "GENERAL_APPROVAL_SEARCH_CURSOR_INVALID"
            assert (
                client.get(url, params={**params, "q": "别的标题", "cursor": cursor}).status_code
                == 422
            )
            assert (
                client.get(url, params={**params, "cursor": cursor + "invalid"}).status_code == 422
            )
            workflow.fail_directory_once = True
            # Expire the pinned directory while the signed cursor is still valid.
            cache_clock[0] = 301.0
            retryable = client.get(url, params={**params, "cursor": cursor})
            assert retryable.status_code == 503, retryable.text
            assert (
                retryable.json()["error"]["code"] == "GENERAL_APPROVAL_SEARCH_DIRECTORY_UNAVAILABLE"
            )
        seen.add(cursor)
        params["cursor"] = cursor
    else:
        raise AssertionError("exact-match approval was never reached")


@pytest.mark.parametrize("failure", ["permission", "quota"])
def test_general_directory_permission_failure_explains_the_required_action_and_can_recover(
    client_factory, failure,
):
    class PermissionWorkflow(GeneralWorkflow):
        denied = True

        async def list_visible_templates(self, user_id):
            if self.denied:
                if failure == "quota":
                    raise DingTalkOpenAPIError._quota_exceeded(
                        http_status=403, upstream_code="Forbidden.AccessDenied.ApiCountLimitForOrg",
                    )
                raise DingTalkOpenAPIError._permission_denied(
                    http_status=403, upstream_code="Forbidden.AccessDenied.PermissionDenied",
                )
            return await super().list_visible_templates(user_id)

    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    workflow = PermissionWorkflow()
    client.app.state.dingtalk_workflow = workflow
    url = "/api/oa/general-approvals"
    response = client.get(url)
    assert response.status_code == 503, response.text
    assert response.json()["error"]["code"] == (
        "DINGTALK_API_QUOTA_EXCEEDED"
        if failure == "quota"
        else "GENERAL_APPROVAL_DIRECTORY_PERMISSION_MISSING"
    )
    assert ("额度" if failure == "quota" else "权限") in response.json()["error"]["message"]
    assert "管理员" in response.json()["error"]["message"]
    workflow.denied = False
    recovered = client.get(url)
    assert recovered.status_code == 200, recovered.text
    assert recovered.json()["data"]["complete"] is True
    assert recovered.json()["data"]["templates"]
    assert recovered.json()["data"]["items"] == []


@pytest.mark.parametrize(
    "subject,category,amount,extra,reviewable",
    [
        (0, "office", "500.01", {}, False),
        (13, "lodging", "50.00", {}, False),
        (1, "local_transport", "50.00", {"transportType": "ride_hailing"}, False),
        (1, "local_transport", "600.00", {"transportType": "taxi"}, False),
        (1, "local_transport", "600.00", {"transportType": "rail", "railType": "regular"}, True),
    ],
)
def test_general_preview_and_review_distinguish_required_proofs(
    client_factory, subject, category, amount, extra, reviewable
):
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    asyncio.run(configure_profiles(client.app, GeneralWorkflow()))
    root = "/api/reimbursements/drafts"
    created = client.post(
        root,
        headers=headers,
        json={"kind": "general", "expectedRevision": 0, "input": {"items": []}},
    )
    assert created.status_code == 201, created.text
    draft = created.json()["data"]
    uploaded = _upload(
        client,
        headers["X-CSRF-Token"],
        draft["id"],
        revision=draft["revision"],
        role="ATTACHMENT_ONLY",
    )
    assert uploaded.status_code == 201, uploaded.text
    path = f"{root}/{draft['id']}"
    saved = client.put(
        path,
        headers=headers,
        json={
            "expectedRevision": uploaded.json()["data"]["revision"],
            "input": {
                "companyValue": "synthetic-company",
                "budgetCodeValue": "synthetic-budget",
                "items": [
                    {
                        "category": category,
                        "subjectValue": f"synthetic-subject-{subject}",
                        "date": "2026-11-10",
                        "displayDate": "11月10日",
                        "description": "合成预览核对",
                        "amount": amount,
                        "receiptCount": 1,
                        **extra,
                    }
                ],
            },
        },
    )
    assert saved.status_code == 200, saved.text
    revision = {"expectedRevision": saved.json()["data"]["revision"]}
    for response in (
        client.post(path + "/excel-preview", headers=headers, json=revision),
        client.get(path + "/excel-preview", params=revision),
    ):
        assert response.status_code == 200, response.text[:250]
        workbook = load_workbook(io.BytesIO(response.content))
        assert "合成预览核对" in str([cell.value for row in workbook.active for cell in row])
    ticket = client.post(path + "/excel-preview-ticket", headers=headers, json=revision)
    assert ticket.status_code == 200, ticket.text
    native = client.get(
        ticket.json()["data"]["downloadUrl"],
        headers={"X-Reimbursement-Download-Token": ticket.json()["data"]["downloadToken"]},
    )
    assert native.status_code == 200, native.text[:250]
    review = client.post(path + "/review", headers=headers, json=revision)
    if reviewable:
        assert review.status_code == 200, review.text
        checked = review.json()["data"]
        assert checked["input"]["items"][0]["paymentProofFileIds"] == []
        client.app.state.settings.dingtalk_oa_worker_enabled = True
        submission = client.post(
            f"/api/oa/reimbursements/{draft['id']}/submit",
            headers={**headers, "Idempotency-Key": "42000000-0000-4000-8000-000000000024"},
            json={"expectedRevision": checked["revision"]},
        )
        assert submission.status_code == 202, submission.text
        return
    assert review.status_code == 409, review.text
    assert review.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"
    current = client.get(path).json()["data"]
    assert current["status"] == "DRAFT"
    assert current["revision"] == revision["expectedRevision"]
    with client.app.state.database_session_factory() as database:
        assert database.query(ReimbursementSubmission).count() == 0


def test_uploaded_waybill_requires_a_courier_expense_with_an_invoice(client_factory):
    client = client_factory(auth_mock_enabled=True)
    csrf = mock_login(client)["csrfToken"]
    headers = {"X-CSRF-Token": csrf}
    workflow = GeneralWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    client.app.state.settings.dingtalk_oa_worker_enabled = True

    def data(response, status=200):
        assert response.status_code == status, response.text
        return response.json()["data"]

    root = "/api/reimbursements/drafts"
    draft = data(client.post(root, headers=headers, json={
        "kind": "general", "expectedRevision": 0, "input": {"items": []},
    }), 201)
    draft_id = draft["id"]
    path = f"{root}/{draft_id}"
    submit_headers = {**headers, "Idempotency-Key": "42000000-0000-4000-8000-000000000021"}
    row = {
        "category": "express",
        "subjectValue": "synthetic-subject-2",
        "date": "2026-11-10",
        "displayDate": "11月10日",
        "description": "合成快递",
        "amount": "30.00",
    }

    def save(revision, item):
        return data(client.put(path, headers=headers, json={
            "expectedRevision": revision,
            "input": {
                "companyValue": "synthetic-company", "budgetCodeValue": "synthetic-budget",
                "items": [item],
            },
        }))["revision"]

    invoice = data(_upload(
        client, csrf, draft_id, revision=draft["revision"], name="synthetic-courier-invoice.png",
        role="ATTACHMENT_ONLY",
    ), 201)
    row_with_invoice = {**row, "receiptAttachmentFileIds": [invoice["file"]["id"]]}
    revision = save(invoice["revision"], row_with_invoice)
    data(client.post(path + "/review", headers=headers, json={"expectedRevision": revision}))
    revision = data(client.get(path))["revision"]

    waybill = data(_upload(
        client, csrf, draft_id, revision=revision, name="synthetic-waybill.png",
        role="ATTACHMENT_ONLY", attachment_kind="waybill",
    ), 201)
    waybill_id = waybill["file"]["id"]
    revision = waybill["revision"]
    for item in (row_with_invoice, {**row, "waybillFileIds": [waybill_id]}):
        revision = save(revision, item)
        body = {"expectedRevision": revision}
        for rejected in (
            client.post(path + "/excel-preview", headers=headers, json=body),
            client.get(path + "/excel-preview", params=body),
            client.post(path + "/excel-preview-ticket", headers=headers, json=body),
            client.post(path + "/review", headers=headers, json=body),
        ):
            assert rejected.status_code == 409, rejected.text
            assert rejected.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"
            assert "运单明细" in rejected.json()["error"]["message"]
        # A draft reviewed under the previous rules must also pass the lock-time check.
        with client.app.state.database_session_factory() as database:
            stored = database.get(ReimbursementDraft, draft_id)
            stored.status = "REVIEW_READY"
            database.commit()
        rejected = client.post(
            f"/api/oa/reimbursements/{draft_id}/submit", headers=submit_headers, json=body,
        )
        assert rejected.status_code == 409, rejected.text
        assert rejected.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"
        assert "运单明细" in rejected.json()["error"]["message"]
    assert data(client.get(path))["revision"] == revision
    assert workflow.create_calls == 0

    revision = save(revision, {**row_with_invoice, "waybillFileIds": [waybill_id]})
    body = {"expectedRevision": revision}
    preview = client.post(path + "/excel-preview", headers=headers, json=body)
    assert preview.status_code == 200, preview.text[:250]
    ticket = data(client.post(path + "/excel-preview-ticket", headers=headers, json=body))
    assert client.get(
        ticket["downloadUrl"], headers={"X-Reimbursement-Download-Token": ticket["downloadToken"]},
    ).status_code == 200
    reviewed = data(client.post(path + "/review", headers=headers, json=body))
    data(client.post(
        f"/api/oa/reimbursements/{draft_id}/submit", headers=submit_headers,
        json={"expectedRevision": reviewed["revision"]},
    ), 202)


@pytest.mark.parametrize(
    "scenario",
    [
        "normal",
        "running-related-approval",
        "refused-related-approval",
        "terminated-related-approval",
        "template-rebound",
        "budget-stopped",
        "subject-reclassified-at-lock",
        "subject-reclassified-in-queue",
        "subject-reclassified-after-upload",
        "related-approval-revoked-after-upload",
        "no-related-approval",
        "empty-related-field",
        "unexpected-approval",
    ],
)
def test_general_reimbursement_separates_workspaces_and_submits_exact_frozen_subjects(
    client_factory,
    monkeypatch,
    scenario,
):
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    workflow = GeneralWorkflow()
    related_state = {
        "running-related-approval": ("RUNNING", None),
        "refused-related-approval": ("COMPLETED", "refuse"),
        "terminated-related-approval": ("TERMINATED", "agree"),
    }.get(scenario)
    if related_state:
        original_get = workflow.get_process_instance

        async def get_with_status(instance_id):
            instance = await original_get(instance_id)
            if instance_id == PURCHASE_INSTANCE:
                return replace(instance, status=related_state[0], result=related_state[1])
            return instance

        monkeypatch.setattr(workflow, "get_process_instance", get_with_status)
    asyncio.run(configure_profiles(client.app, workflow))
    client.app.state.settings.dingtalk_oa_worker_enabled = True

    def data(response, status=200):
        assert response.status_code == status, response.text
        return response.json()["data"]

    root = "/api/reimbursements/drafts"
    initial = {"expectedRevision": 0, "input": {"items": []}}
    travel = data(client.post(root, headers=headers, json=initial), 201)
    general = data(
        client.post(
            root,
            headers=headers,
            json={
                **initial,
                "kind": "general",
            },
        ),
        201,
    )
    assert general["id"] != travel["id"]
    assert general["kind"] == "general" and travel.get("kind", "travel") == "travel"
    draft = f"{root}/{general['id']}"
    options = data(client.get("/api/oa/reimbursements/options?kind=general"))
    assert len(options["companyOptions"]) == 4
    assert len(options["budgetCodeOptions"]) == 6

    approvals = data(client.get("/api/oa/general-approvals", params={"processCode": PURCHASE_CODE}))
    assert approvals["complete"]
    assert PURCHASE_INSTANCE in {item["processInstanceId"] for item in approvals["items"]}
    assert "synthetic-other-user" not in {item["processInstanceId"] for item in approvals["items"]}
    old_travel_date = (
        workflow.approval_time.astimezone(ZoneInfo("Asia/Shanghai")).date() - timedelta(days=140)
    ).isoformat()
    assert data(client.get("/api/oa/travel-approvals"))["items"] == []
    travel_approvals = data(client.get("/api/oa/travel-approvals", params={
        "from": old_travel_date, "to": old_travel_date,
    }))
    assert [item["processInstanceId"] for item in travel_approvals["items"]] == [TRAVEL_INSTANCE_ID]
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    yesterday = (today - timedelta(days=1)).isoformat()
    explicit = data(
        client.get(
            "/api/oa/general-approvals",
            params={
                "from": today.isoformat(),
                "to": today.isoformat(),
                "q": "合成采购",
                "processCode": PURCHASE_CODE,
            },
        )
    )
    assert [item["processInstanceId"] for item in explicit["items"]] == [PURCHASE_INSTANCE]
    older = data(
        client.get(
            "/api/oa/general-approvals",
            params={
                "from": yesterday,
                "to": yesterday,
                "q": "合成采购",
                "processCode": PURCHASE_CODE,
            },
        )
    )
    assert older["items"] == []
    assert client.get("/api/oa/general-approvals", params={"from": yesterday}).status_code == 422
    assert (
        client.put(
            f"{draft}/general-approvals",
            headers=headers,
            json={
                "expectedRevision": general["revision"],
                "instanceIds": ["synthetic-other-user"],
            },
        ).status_code
        == 422
    )
    general = data(
        client.put(
            f"{draft}/general-approvals",
            headers=headers,
            json={
                "expectedRevision": general["revision"],
                "instanceIds": [PURCHASE_INSTANCE],
            },
        )
    )
    saved_approvals = general["input"]["generalApprovalSummaries"]
    assert saved_approvals[0]["title"] == "合成采购审批"
    if related_state:
        assert saved_approvals[0]["status"] == related_state[0]
        assert saved_approvals[0]["result"] == related_state[1]
    assert data(client.get(f"{draft}/general-approvals")) == saved_approvals
    uploaded = data(
        _upload(
            client,
            login["csrfToken"],
            general["id"],
            revision=general["revision"],
            name="synthetic-waybill.png",
            role="ATTACHMENT_ONLY",
            attachment_kind="waybill",
        ),
        201,
    )
    waybill_id = uploaded["file"]["id"]
    uploaded = data(_upload(
        client, login["csrfToken"], general["id"], revision=uploaded["revision"],
        name="synthetic-courier-invoice.png", role="ATTACHMENT_ONLY",
    ), 201)
    invoice_id = uploaded["file"]["id"]
    assert data(client.get(f"{root}/{travel['id']}/files"))["items"] == []

    def item(subject, description, amount, **fields):
        return {
            "category": {0: "office", 1: "local_transport", 2: "express", 13: "lodging"}[subject],
            "subjectValue": f"synthetic-subject-{subject}",
            "date": "2026-11-10",
            "displayDate": "11月10日",
            "description": description,
            "amount": amount,
            **fields,
        }

    payload = {
        "companyValue": "synthetic-company-east",
        "budgetCodeValue": "synthetic-budget-project",
        "items": [
            item(
                2, "寄送资料", "30",
                waybillFileIds=[waybill_id], receiptAttachmentFileIds=[invoice_id],
            ),
            item(0, "纸张", "45"),
            item(0, "文具", "18"),
        ],
    }
    saved = data(
        client.put(
            draft,
            headers=headers,
            json={
                "expectedRevision": uploaded["revision"],
                "input": payload,
            },
        )
    )
    assert saved["input"]["generalApprovalIds"] == [PURCHASE_INSTANCE]
    assert saved["input"]["generalApprovalSummaries"] == saved_approvals
    assert [row["category"] for row in saved["input"]["items"]] == ["express", "office", "office"]

    for line, message in (
        (item(13, "示例住宿", "50"), "住宿明细"),
        (item(0, "示例设备", "500.01"), "付款凭证"),
        (item(1, "示例网约车", "50", transportType="ride_hailing"), "行程单"),
    ):
        incomplete = data(
            client.put(
                draft,
                headers=headers,
                json={
                    "expectedRevision": saved["revision"],
                    "input": {**payload, "items": [line]},
                },
            )
        )
        rejected = client.post(
            f"{draft}/review",
            headers=headers,
            json={
                "expectedRevision": incomplete["revision"],
            },
        )
        assert rejected.status_code == 409 and message in rejected.json()["error"]["message"]
        saved = data(
            client.put(
                draft,
                headers=headers,
                json={
                    "expectedRevision": incomplete["revision"],
                    "input": payload,
                },
            )
        )

    preview = client.post(
        f"{draft}/excel-preview",
        headers=headers,
        json={
            "expectedRevision": saved["revision"],
        },
    )
    assert preview.status_code == 200, preview.text
    workbook = load_workbook(io.BytesIO(preview.content))
    validation = workbook.worksheets[0].data_validations.dataValidation[0]
    assert validation.formula1 == '"' + ",".join(SUBJECTS) + '"'
    assert "快递费" in {cell for row in workbook.worksheets[0].values for cell in row}

    without_approval = scenario in {
        "no-related-approval",
        "empty-related-field",
        "unexpected-approval",
    }
    if without_approval:
        saved = data(
            client.put(
                f"{draft}/general-approvals",
                headers=headers,
                json={"expectedRevision": saved["revision"], "instanceIds": []},
            )
        )
    reviewed = data(
        client.post(
            f"{draft}/review",
            headers=headers,
            json={
                "expectedRevision": saved["revision"],
            },
        )
    )
    labels = {"办公费": "住宿费", "住宿费": "办公费"}
    reclassified = _schema(
        GENERAL_CODE,
        tuple(
            replace(
                component,
                options=tuple(
                    replace(option, label=labels.get(option.label, option.label))
                    for option in component.options
                ),
            )
            if component.component_id == "subjects"
            else component
            for component in workflow.general.components
        ),
    )
    lock_failures = {
        "template-rebound": (409, "REIMBURSEMENT_DRAFT_TEMPLATE_CHANGED"),
        "budget-stopped": (422, "REIMBURSEMENT_BUDGET_OPTION_INVALID"),
        "subject-reclassified-at-lock": (409, "REIMBURSEMENT_SUBJECT_CATEGORY_CHANGED"),
    }
    if scenario in lock_failures:
        if scenario == "template-rebound":
            new_schema = _schema(
                "PROC-SYNTHETIC-REBOUND-DURING-SUBMIT", workflow.general.components
            )
            expected_version = 2
        elif scenario == "budget-stopped":
            new_schema = _schema(
                GENERAL_CODE,
                tuple(
                    replace(
                        component,
                        options=tuple(
                            option
                            for option in component.options
                            if option.value != "synthetic-budget-project"
                        ),
                    )
                    if component.component_id == "budget"
                    else component
                    for component in workflow.general.components
                ),
            )
            expected_version = 1
        else:
            new_schema = reclassified
            expected_version = 1
        read_approval = workflow.get_process_instance

        async def rebind_and_read(instance_id):
            workflow.schemas[new_schema.process_code] = new_schema
            with client.app.state.database_session_factory() as database:
                confirmed = confirm_general_catalog(
                    database, schema=new_schema, expected_version=1, administrator="mock-user"
                )
                assert confirmed.config_version == expected_version
            return await read_approval(instance_id)

        monkeypatch.setattr(workflow, "get_process_instance", rebind_and_read)
    result = client.post(
        f"/api/oa/reimbursements/{general['id']}/submit",
        headers={**headers, "Idempotency-Key": "42000000-0000-4000-8000-000000000000"},
        json={"expectedRevision": reviewed["revision"]},
    )
    if scenario in lock_failures:
        status, code = lock_failures[scenario]
        assert result.status_code == status, result.text
        assert result.json()["error"]["code"] == code
        stored = data(client.get(draft))
        assert stored["revision"] == reviewed["revision"]
        assert stored["status"] == "REVIEW_READY"
        with client.app.state.database_session_factory() as database:
            assert database.query(ReimbursementSubmission).count() == 0
        if scenario == "subject-reclassified-at-lock":
            retry = client.post(
                f"{draft}/review", headers=headers, json={"expectedRevision": stored["revision"]}
            )
            assert retry.status_code == 409
            assert retry.json()["error"]["code"] == "REIMBURSEMENT_SUBJECT_CATEGORY_CHANGED"
            confirmed_input = stored["input"]
            for line in confirmed_input["items"]:
                if line["subjectValue"] == "synthetic-subject-0":
                    line["category"] = "lodging"
            reconfirmed = data(client.put(
                draft, headers=headers,
                json={"expectedRevision": stored["revision"], "input": confirmed_input},
            ))
            lacking_proof = client.post(
                f"{draft}/review", headers=headers,
                json={"expectedRevision": reconfirmed["revision"]},
            )
            assert lacking_proof.status_code == 409
            assert "住宿明细" in lacking_proof.json()["error"]["message"]
        assert workflow.create_calls == 0
        return
    submitted = data(result, 202)
    if scenario in {"empty-related-field", "unexpected-approval"}:
        read_instance = workflow.get_process_instance

        async def read_with_optional_relation(instance_id):
            instance = await read_instance(instance_id)
            if instance_id != OA_INSTANCE_ID:
                return instance
            return replace(
                instance,
                form_values=(
                    *instance.form_values,
                    WorkflowFormValue(
                        component_id="related",
                        name="关联审批单",
                        component_type="RelateField",
                        value="[]",
                        ext_value='{"list":[{"procInstId":"unexpected-approval"}]}'
                        if scenario == "unexpected-approval"
                        else '{"list":[]}',
                        biz_alias=None,
                    ),
                ),
            )

        monkeypatch.setattr(workflow, "get_process_instance", read_with_optional_relation)
    storage = LocalStorageBoundary()
    if scenario == "subject-reclassified-in-queue":
        workflow.schemas[GENERAL_CODE] = reclassified
    elif scenario == "subject-reclassified-after-upload":
        commit_upload = storage.commit_prepared_upload

        async def commit_and_reclassify(*, prepared):
            attachment = await commit_upload(prepared=prepared)
            workflow.schemas[GENERAL_CODE] = reclassified
            return attachment

        monkeypatch.setattr(storage, "commit_prepared_upload", commit_and_reclassify)
    elif scenario == "related-approval-revoked-after-upload":
        commit_upload = storage.commit_prepared_upload
        get_instance = workflow.get_process_instance

        async def read_with_revoked_owner(instance_id):
            instance = await get_instance(instance_id)
            if instance_id == PURCHASE_INSTANCE:
                return replace(instance, originator_user_id="synthetic-other-owner")
            return instance

        async def commit_and_revoke(*, prepared):
            attachment = await commit_upload(prepared=prepared)
            monkeypatch.setattr(workflow, "get_process_instance", read_with_revoked_owner)
            return attachment

        monkeypatch.setattr(storage, "commit_prepared_upload", commit_and_revoke)
    assert asyncio.run(_worker(client, workflow, storage).run_once())
    polled = data(client.get(f"/api/oa/reimbursements/submissions/{submitted['submissionId']}"))
    if scenario == "related-approval-revoked-after-upload":
        assert polled["status"] == "FAILED_FINAL", polled
        assert polled["error"]["code"] == "OA_GENERAL_APPROVAL_NOT_OWNED"
        assert workflow.create_calls == 0
        assert len(storage.recycled) == len(storage.committed) == 2
        return
    if scenario in {"subject-reclassified-in-queue", "subject-reclassified-after-upload"}:
        assert polled["status"] == "FAILED_FINAL", polled
        assert polled["error"]["code"] == "REIMBURSEMENT_SUBJECT_CATEGORY_CHANGED"
        assert workflow.create_calls == 0
        if scenario == "subject-reclassified-after-upload":
            assert len(storage.recycled) == len(storage.committed) == 2
        else:
            assert not storage.committed
        return
    if scenario == "unexpected-approval":
        assert polled["status"] == "MANUAL_REVIEW", polled
        assert polled["error"]["code"] == "OA_READBACK_MISMATCH"
        assert workflow.create_calls == 1
        return
    assert polled["status"] == "SUBMITTED", polled
    assert workflow.create_calls == 1
    command = workflow.created_command
    assert command.process_code == GENERAL_CODE
    values = {field.component_id: field.value for field in command.form_values}
    assert values["company"] == "synthetic-company-east"
    assert values["budget"] == "synthetic-budget-project"
    assert json.loads(values["subjects"]) == ["synthetic-subject-0", "synthetic-subject-2"]
    if without_approval:
        assert "related" not in values
    else:
        assert json.loads(values["related"]) == [PURCHASE_INSTANCE]
    assert values["description"].splitlines() == [
        "2026-11-10 办公费 纸张：45.00",
        "2026-11-10 办公费 文具：18.00",
        "2026-11-10 快递费 寄送资料：30.00",
    ]
    with client.app.state.database_session_factory() as database:
        frozen = database.get(ReimbursementSubmission, submitted["submissionId"])
        snapshot = parse_snapshot(frozen.form_snapshot_json, expected_sha256=frozen.snapshot_sha256)
    assert "generalReason" not in json.loads(frozen.form_snapshot_json)["input"]
    legacy_reason = "合成历史说明"
    legacy = snapshot.model_copy(
        update={
            "input": snapshot.input.model_copy(update={"general_reason": legacy_reason}),
            "form_values": tuple(
                field.model_copy(update={"value": f"{legacy_reason}\n{field.value}"})
                if field.logical_key == "description"
                else field
                for field in snapshot.form_values
            ),
        }
    )
    assert parse_snapshot(serialize_snapshot(legacy)) == legacy
    assert [entry.file_type for entry in storage.committed] == ["pdf", "xlsx"]
    assert data(client.get(f"{root}/{travel['id']}"))["revision"] == travel["revision"]


def test_travel_page_initial_query_reuses_the_verified_option_schema(client_factory):
    class CountingWorkflow(GeneralWorkflow):
        def __init__(self):
            super().__init__()
            self.schema_reads = []

        async def get_form_schema(self, process_code):
            self.schema_reads.append(process_code)
            return await super().get_form_schema(process_code)

    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    workflow = CountingWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    workflow.schema_reads.clear()
    options = client.get("/api/oa/reimbursements/options")
    assert options.status_code == 200
    assert len(workflow.schema_reads) == 2
    initial = client.get("/api/oa/travel-approvals", params={"reuseRecentOptions": True})
    assert initial.status_code == 200
    assert initial.json()["data"]["reimbursementOptions"]["travelProfiles"] == (
        options.json()["data"]["travelProfiles"]
    )
    assert len(workflow.schema_reads) == 2
    assert client.get("/api/oa/travel-approvals").status_code == 200
    assert len(workflow.schema_reads) == 4


@pytest.mark.parametrize("mutation", ["logout", "expire", "identity"])
def test_travel_approval_response_rejects_a_session_changed_during_read(
    client_factory, monkeypatch, mutation,
):
    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    asyncio.run(configure_profiles(client.app, GeneralWorkflow()))
    list_approvals = oa_reimbursements.list_current_user_travel_approvals

    async def change_session_after_read(*args, **kwargs):
        results = await list_approvals(*args, **kwargs)
        assert results
        with client.app.state.database_session_factory() as database:
            session = database.scalar(select(UserSession))
            if mutation == "logout":
                database.delete(session)
            elif mutation == "expire":
                session.expires_at = datetime.now(UTC) - timedelta(seconds=1)
            else:
                session.dingtalk_union_id = "synthetic-changed-union"
            database.commit()
        return results

    monkeypatch.setattr(
        oa_reimbursements, "list_current_user_travel_approvals", change_session_after_read,
    )
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    response = client.get("/api/oa/travel-approvals", params={
        "from": (today - timedelta(days=145)).isoformat(),
        "to": (today - timedelta(days=116)).isoformat(),
        "reuseRecentOptions": True,
    })
    assert response.status_code == 401, response.text
    assert response.json()["error"]["code"] == "UNAUTHORIZED"
    assert "data" not in response.json()


@pytest.mark.parametrize("last_page", ["complete", "has_more", "permission"])
def test_general_approval_page_limit_carries_across_signed_continuations(
    client_factory, monkeypatch, last_page,
):
    monkeypatch.setattr(general_approvals, "_LIST_PAGES_PER_WINDOW", 3)
    monkeypatch.setattr(general_approvals, "_LIST_BATCH_PAGE_LIMIT", 2)

    class RepeatingWorkflow(GeneralWorkflow):
        def __init__(self):
            super().__init__()
            self.pages = []

        async def list_process_instance_ids(self, *, process_code, next_token, **kwargs):
            assert process_code == PURCHASE_CODE
            self.pages.append(next_token)
            if next_token == 2 and last_page == "permission":
                raise ApiError("DINGTALK_PERMISSION_MISSING", "合成权限错误", 502)
            following = next_token + 1 if next_token < 2 or last_page == "has_more" else None
            return WorkflowInstanceIdPage((PURCHASE_INSTANCE,), following)

    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    workflow = RepeatingWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    params = {"processCode": PURCHASE_CODE}
    endpoint = "/api/oa/general-approvals"
    first = client.get(endpoint, params=params)
    assert first.status_code == 200, first.text
    page = first.json()["data"]
    assert [row["processInstanceId"] for row in page["items"]] == [PURCHASE_INSTANCE]
    assert page["incompleteReasons"] == []
    response = client.get(endpoint, params={**params, "cursor": page["nextCursor"]})
    assert response.status_code == 200, response.text
    result = response.json()["data"]
    assert workflow.pages == [0, 1, 2]
    expected_ids = [] if last_page == "permission" else [PURCHASE_INSTANCE]
    assert [row["processInstanceId"] for row in result["items"]] == expected_ids
    assert "nextCursor" not in result
    assert result["complete"] is (last_page == "complete")
    expected_reasons = {
        "complete": [], "has_more": ["limit"], "permission": ["limit", "list", "permission"],
    }
    assert result["incompleteReasons"] == expected_reasons[last_page]
    assert result["batchIncompleteReasons"] == result["incompleteReasons"]
    if last_page != "complete":
        assert result["requestId"] == response.headers["X-Request-ID"]
    diagnostics = client.post(
        "/api/admin/diagnostics/request-logs/search", headers=csrf,
        json={"requestId": response.headers["X-Request-ID"]},
    )
    assert diagnostics.status_code == 200, diagnostics.text
    latest = diagnostics.json()["data"]["latest"]
    assert latest["kind"] == "http" and latest["status"] == 200
    if last_page == "complete":
        assert "incompleteReasons" not in latest
    else:
        assert latest["incompleteReasons"] == expected_reasons[last_page]


def test_general_approval_template_filter_uses_directory_codes_and_preserves_search(client_factory):
    class RecordingWorkflow(GeneralWorkflow):
        queried_codes = []

        async def list_process_instance_ids(self, **query):
            self.queried_codes.append(query["process_code"])
            return await super().list_process_instance_ids(**query)

    client = client_factory(auth_mock_enabled=True)
    workflow = RecordingWorkflow()
    mock_login(client)
    asyncio.run(configure_profiles(client.app, workflow))
    endpoint = "/api/oa/general-approvals"
    result = client.get(endpoint, params={"processCode": PURCHASE_CODE, "q": "合成采购"})
    assert result.status_code == 200, result.text
    page = result.json()["data"]
    assert {item["processCode"]: item["name"] for item in page["templates"]}[
        PURCHASE_CODE
    ] == "采购申请"
    assert [item["processInstanceId"] for item in page["items"]] == [PURCHASE_INSTANCE]
    assert set(workflow.queried_codes) == {PURCHASE_CODE}
    workflow.queried_codes.clear()
    rejected = client.get(endpoint, params={"processCode": "synthetic-unavailable"})
    assert rejected.status_code == 422
    assert not workflow.queried_codes
    travel = client.get(endpoint, params={"processCode": TRAVEL_PROCESS_CODE})
    assert travel.status_code == 200, travel.text
    assert PURCHASE_INSTANCE not in {
        item["processInstanceId"] for item in travel.json()["data"]["items"]
    }
    assert set(workflow.queried_codes) == {TRAVEL_PROCESS_CODE}
    workflow.queried_codes.clear()
    all_templates = client.get(endpoint)
    assert all_templates.status_code == 200
    assert all_templates.json()["data"]["items"] == []
    assert {PURCHASE_CODE, TRAVEL_PROCESS_CODE} <= {
        item["processCode"] for item in all_templates.json()["data"]["templates"]
    }
    assert not workflow.queried_codes


def test_general_cannot_browse_an_old_template_after_employee_loses_visibility(client_factory):
    class HistoricalWorkflow(GeneralWorkflow):
        async def list_visible_templates(self, user_id):
            return (WorkflowVisibleTemplate(PURCHASE_CODE, "采购申请"),), True

        async def list_enterprise_templates(self):
            return (
                WorkflowVisibleTemplate(PURCHASE_CODE, "采购申请"),
                WorkflowVisibleTemplate(TRAVEL_PROCESS_CODE, "合成历史出差"),
                WorkflowVisibleTemplate(GENERAL_CODE, "合成无记录类型"),
            ), True

    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    workflow = HistoricalWorkflow()
    client.app.state.dingtalk_workflow = workflow
    response = client.get("/api/oa/general-approvals")
    assert response.status_code == 200, response.text
    recent = response.json()["data"]
    assert {entry["processCode"] for entry in recent["templates"]} == {PURCHASE_CODE}
    assert TRAVEL_INSTANCE_ID not in {entry["processInstanceId"] for entry in recent["items"]}
    assert recent["complete"] is True
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    response = client.get("/api/oa/general-approvals", params={
        "from": (today - timedelta(days=145)).isoformat(),
        "to": (today - timedelta(days=116)).isoformat(),
        "processCode": TRAVEL_PROCESS_CODE,
    })
    assert response.status_code == 422, response.text
    assert response.json()["error"]["code"] == "GENERAL_APPROVAL_TEMPLATE_UNAVAILABLE"


def test_general_types_come_from_employee_visible_directory_without_scanning_instances(
    client_factory,
):
    def data(response):
        assert response.status_code == 200, response.text
        return response.json()["data"]

    empty_code = "PROC-SYNTHETIC-EMPTY"
    other_code = "PROC-SYNTHETIC-OTHER-OWNER"
    running_code = "PROC-SYNTHETIC-RUNNING"

    class OwnedTypesWorkflow(GeneralWorkflow):
        def __init__(self):
            super().__init__()
            self.queried_codes = []

        async def list_visible_templates(self, user_id):
            return tuple(WorkflowVisibleTemplate(code, name) for code, name in (
                (PURCHASE_CODE, "合成采购"), (running_code, "合成申请中"),
                (empty_code, "合成空模板"), (other_code, "合成他人模板"),
            )), True

        async def list_process_instance_ids(self, *, process_code, **query):
            self.queried_codes.append(process_code)
            assert query["user_ids"] == ("mock-user",)
            return WorkflowInstanceIdPage({
                PURCHASE_CODE: (PURCHASE_INSTANCE,), running_code: ("synthetic-running",),
                empty_code: (), other_code: ("synthetic-other-owner",),
            }[process_code], None)

        async def get_process_instance(self, instance_id):
            source = await super().get_process_instance(PURCHASE_INSTANCE)
            owner = (
                "synthetic-other-user" if instance_id == "synthetic-other-owner" else "mock-user"
            )
            return replace(source, instance_id=instance_id, originator_user_id=owner,
                status="RUNNING" if instance_id == "synthetic-running" else "COMPLETED",
                result=None if instance_id == "synthetic-running" else "refuse")

    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    workflow = OwnedTypesWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    endpoint = "/api/oa/general-approvals"
    page = data(client.get(endpoint))
    assert page["complete"] is True
    assert {entry["processCode"] for entry in page["templates"]} == {
        PURCHASE_CODE, running_code, empty_code, other_code,
    }
    assert page["items"] == [] and not workflow.queried_codes
    foreign = data(client.get(endpoint, params={"processCode": other_code}))
    assert foreign["items"] == []
    searched = data(client.get(
        endpoint, params={"processCode": running_code, "q": "synthetic-no-match"},
    ))
    assert workflow.queried_codes == [other_code, running_code]
    assert searched["items"] == []
    assert searched["templates"] == page["templates"]
    # A configured reimbursement/travel template is never injected into discovery.
    assert client.get(endpoint, params={"processCode": TRAVEL_PROCESS_CODE}).status_code == 422


@pytest.mark.parametrize(("source_department", "competing_draft"), [
    ("100", ""),
    ("former-department", ""),
    ("100", "during"),
    ("100", "before:same"),
    ("100", "before:different"),
])
def test_first_travel_approval_can_open_and_initialize_one_current_draft(
    client_factory, monkeypatch, source_department, competing_draft,
):
    class CountingWorkflow(GeneralWorkflow):
        async def get_process_instance(self, instance_id):
            instance = await super().get_process_instance(instance_id)
            return replace(instance, originator_department_id=source_department)

    client = client_factory(
        auth_mock_enabled=True, auth_mock_departments="100:合成一部,200:合成二部",
    )
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    workflow = CountingWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    created_date = (
        workflow.approval_time.astimezone(ZoneInfo("Asia/Shanghai")).date() - timedelta(days=140)
    ).isoformat()
    body = {
        "processInstanceId": TRAVEL_INSTANCE_ID,
        "profileKey": "domestic",
        "queryWindow": {"from": created_date, "to": created_date},
        "openFirstDraft": True,
    }
    route = "/api/me/department/from-travel-approval"
    assert client.post(route, json=body).status_code == 403
    competitor = None
    if competing_draft.startswith("before"):
        department_id, name = (
            ("100", "合成一部") if competing_draft == "before:same" else ("200", "合成二部")
        )
        other = client.post("/api/reimbursements/drafts", headers=headers, json={
            "expectedRevision": 0, "input": {"items": []},
            "expectedDepartmentId": department_id, "expectedDepartmentName": name,
        })
        assert other.status_code == 201, other.text
        competitor = other.json()["data"]
    elif competing_draft == "during":
        from app.api import auth

        create = auth.create_reimbursement_draft

        def create_after_another_tab(database, **options):
            nonlocal competitor
            with client.app.state.database_session_factory() as other:
                competitor = create(
                    other,
                    actor=replace(
                        options["actor"], department_id="200", department_name="合成二部",
                    ),
                    draft_input=options["draft_input"],
                    ttl_days=options["ttl_days"],
                    max_items=options["max_items"],
                )
            return create(database, **options)

        monkeypatch.setattr(auth, "create_reimbursement_draft", create_after_another_tab)
    result = client.post(route, json=body, headers=headers)
    workspace = client.get("/api/reimbursements/workspace").json()["data"]
    if competing_draft:
        assert result.status_code == 409
        assert result.json()["error"]["code"] == "REIMBURSEMENT_CURRENT_EXISTS"
        assert len(workspace["items"]) == 1 and competitor is not None
        [saved] = workspace["items"]
        assert saved["id"] == competitor["id"] and saved["revision"] == 1
        assert saved["relatedApprovalCount"] == 0
        if competing_draft.startswith("before"):
            assert workflow.query_calls == workflow.travel_detail_calls == 0
        assert client.get("/api/me").json()["data"]["selectedDepartment"] is None
        return
    assert result.status_code == 200, result.text
    resolved = result.json()["data"]
    if source_department != "100":
        assert resolved["selectionRequired"] is True
        assert resolved["selectedDepartment"] is None
        assert "reservedDraftId" not in resolved
        assert workspace["items"] == []
        result = client.post(route, json={**body, "selectedDepartmentId": "200"}, headers=headers)
        assert result.status_code == 200, result.text
        resolved = result.json()["data"]
        workspace = client.get("/api/reimbursements/workspace").json()["data"]
        assert workflow.query_calls == 2
        assert workflow.travel_detail_calls == 4
    else:
        assert workflow.query_calls == 1
        assert workflow.travel_detail_calls == 2

    # The fixture's ID list consults each instance's creation date. This makes
    # one internal detail observation in the fixture plus one actual detail read.
    assert len(workspace["items"]) == 1
    draft_id = resolved["reservedDraftId"]
    assert workspace["items"][0]["id"] == draft_id
    draft = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    assert draft["revision"] == 1
    expected_department = "100" if source_department == "100" else "200"
    assert draft["department"]["id"] == expected_department
    assert draft["input"]["accountingSourceVerified"] is True
    assert draft["input"]["companyValue"] == "北京"
    assert draft["input"]["budgetCodeValue"] == "DEMO-001 项目"
    assert [row["processInstanceId"] for row in draft["relatedApprovals"]] == [TRAVEL_INSTANCE_ID]
    # A retry after a lost response keeps the same current draft and its revision.
    calls = workflow.query_calls
    retry = client.post(route, json=body, headers=headers)
    assert retry.status_code == 409, retry.text
    assert retry.json()["error"]["code"] == "REIMBURSEMENT_CURRENT_EXISTS"
    assert workflow.query_calls == calls
    assert client.get("/api/reimbursements/workspace").json()["data"]["items"] == workspace["items"]
    assert client.get("/api/me").json()["data"]["selectedDepartment"]["id"] == expected_department
