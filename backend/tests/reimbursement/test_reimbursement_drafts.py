from __future__ import annotations

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import date, timedelta
from threading import Barrier
from types import SimpleNamespace

import pytest
from sqlalchemy import event
from sqlalchemy.orm import ORMExecuteState, Session

from app.api import reimbursement_files as file_routes
from app.core.errors import ApiError
from app.integrations.dingtalk.workflow import (
    FormOption,
    WorkflowFormValue,
    WorkflowInstanceIdPage,
    WorkflowProcessInstance,
)
from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementDraftFile,
    ReimbursementDraftFileRole,
    ReimbursementDraftFileStatus,
    ReimbursementDraftRelatedApproval,
    ReimbursementDraftStatus,
    ReimbursementOcrStatus,
    ReimbursementSubmission,
    ReimbursementSubmissionStatus,
    ReimbursementUpload,
    utc_now,
)
from app.models.session import UserSession
from app.models.setting import Setting
from app.schemas.reimbursements import ReimbursementDraftInput, RelatedApprovalSelectionInput
from app.services.materials.reimbursement_evidence import validate_draft_file_references
from app.services.materials.reimbursement_files import (
    list_draft_files,
    require_previewable_draft_file,
)
from app.services.materials.reimbursement_staging import StagingArea
from app.services.oa import travel_approvals
from app.services.reimbursement import reimbursement_drafts, reimbursement_preview
from app.services.sessions import SessionIdentity
from app.services.submission.reimbursement_recovery import workspace_reimbursements
from app.services.submission.reimbursement_submissions import find_owned_submission_for_draft
from tests.conftest import mock_login
from tests.helpers.attendance import install_calendar
from tests.helpers.receipts import pdf_bytes


def _catalog():
    return SimpleNamespace(
        is_general=False,
        config_version=12,
        reimbursement=SimpleNamespace(
            process_code="PROC-REIMBURSEMENT",
            mappings={"company": "company-id", "budgetCode": "budget-id"},
            schema=SimpleNamespace(
                fingerprint="a" * 64,
                components=(
                    SimpleNamespace(
                        component_id="company-id",
                        options=(
                            FormOption(
                                value="北京",
                                label="北京公司",
                                key="company-beijing",
                            ),
                        ),
                    ),
                    SimpleNamespace(
                        component_id="budget-id",
                        options=(
                            FormOption(
                                value="DEMO-001",
                                label="示例项目",
                                key="budget-DEMO-001",
                            ),
                        ),
                    ),
                ),
            ),
        ),
        travel_profiles=(),
    )


def _catalog_with_travel(*, travel_type: str = "境内商务出差"):
    catalog = _catalog()
    catalog.travel_profiles = (
        SimpleNamespace(
            profile_key="domestic",
            display_name="境内出差",
            process_code="PROC-DOMESTIC",
            schema=SimpleNamespace(fingerprint="d" * 64),
            start_date_component_id="travel-start",
            end_date_component_id="travel-end",
            company_component_id="source-company",
            budget_code_component_id="source-budget",
            travel_type_option=FormOption(
                value=travel_type,
                label=travel_type,
                key="travel-domestic",
            ),
        ),
    )
    return catalog


def _input() -> dict[str, object]:
    return {
        "ocrDispositionVersion": 1,
        "companyValue": "北京",
        "budgetCodeValue": "DEMO-001",
        "project": {"mode": "manual", "text": "示例项目"},
        "trip": {
            "tripType": "business",
            "startDate": "2026-09-01",
            "startTime": "09:00",
            "endDate": "2026-09-02",
            "endTime": "18:00",
        },
        "items": [
            {
                "category": "other",
                "date": "2026-09-01",
                "displayDate": "2026-09-01",
                "description": "打车费",
                "amount": "44.89",
                "receiptCount": 1,
                "itineraryFileIds": [],
                "itineraryAutoMatchDisabled": False,
                "paymentProofFileIds": [],
                "hotelBillFileIds": [],
                "railType": "unknown",
                "requiresItinerary": False,
                "cnyAmountConfirmed": False,
                "requiresCnyConfirmation": False,
            }
        ],
        "dismissedOcrFileIds": [],
    }


def _without_accounting(value):
    return {
        **value,
        "companyValue": "",
        "budgetCodeValue": "",
        "project": None,
        "accountingSourceVerified": False,
    }


def _install_catalog(monkeypatch, catalog=None) -> None:
    async def fresh_catalog(_factory, _workflow):
        return catalog or _catalog()

    monkeypatch.setattr(reimbursement_drafts, "load_fresh_submission_catalog", fresh_catalog)
    monkeypatch.setattr(
        reimbursement_drafts, "require_submission_ready_catalog", lambda _: catalog or _catalog(),
    )


def _assert_unresolved_provenance(client, draft_id: str) -> None:
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        with pytest.raises(ApiError, match="请确认每张已识别票据"):
            validate_draft_file_references(
                database,
                draft_id=draft_id,
                draft_input=ReimbursementDraftInput.model_validate_json(draft.input_json),
                require_terminal_disposition=True,
            )


def _replacement_input(client):
    current = client.get("/api/reimbursements/workspace").json()["data"]["items"]
    return (
        {"replacesDraftId": current[0]["id"], "replacesDraftRevision": current[0]["revision"]}
        if current
        else {}
    )


def _create(client, headers: dict[str, str], body: dict[str, object] | None = None):
    return client.post(
        "/api/reimbursements/drafts",
        json={
            "expectedRevision": 0,
            "input": body or _input(),
            **_replacement_input(client),
        },
        headers=headers,
    )


def _selection(instance_id: str = "travel-1") -> dict[str, object]:
    return {
        "processInstanceId": instance_id,
        "profileKey": "domestic",
        "queryWindow": {"from": "2026-07-30", "to": "2026-08-28"},
    }


def _save_trip_after_linking(client, headers, linked, trip):
    draft = linked.json()["data"]
    saved = client.put(
        f"/api/reimbursements/drafts/{draft['id']}",
        headers=headers,
        json={"expectedRevision": draft["revision"], "input": {**draft["input"], "trip": trip}},
    )
    assert saved.status_code == 200, saved.text
    return saved.json()["data"]["revision"]


def _travel_instance(
    instance_id: str = "travel-1",
    *,
    start_date: str = "2026-09-01",
    end_date: str = "2026-09-02",
    department_id: str = "100",
) -> WorkflowProcessInstance:
    return WorkflowProcessInstance(
        instance_id=instance_id,
        title="当前员工提交的境内出差申请",
        business_id=f"BIZ-{instance_id}",
        originator_user_id="mock-user",
        originator_department_id=department_id,
        status="COMPLETED",
        result="agree",
        created_at="2026-08-01T08:00:00+08:00",
        finished_at="2026-08-02T08:00:00+08:00",
        form_values=(
            WorkflowFormValue(
                "source-company", "所属公司", "DDSelectField", "北京公司", None, None
            ),
            WorkflowFormValue("source-budget", "预算代码", "DDSelectField", "示例项目", None, None),
            WorkflowFormValue(
                component_id="travel-start",
                name="开始日期",
                component_type="DDDateField",
                value=start_date,
                ext_value=None,
                biz_alias=None,
            ),
            WorkflowFormValue(
                component_id="travel-end",
                name="结束日期",
                component_type="DDDateField",
                value=end_date,
                ext_value=None,
                biz_alias=None,
            ),
        ),
    )


class FakeTravelWorkflow:
    def __init__(
        self,
        instance_ids: tuple[str, ...] = ("travel-1",),
        *,
        start_date: str = "2026-09-01",
        end_date: str = "2026-09-02",
        department_id: str = "100",
    ) -> None:
        self.instance_ids = instance_ids
        self.start_date = start_date
        self.end_date = end_date
        self.department_id = department_id
        self.list_calls: list[dict[str, object]] = []
        self.detail_calls: list[str] = []

    async def list_process_instance_ids(self, **kwargs):
        self.list_calls.append(kwargs)
        return WorkflowInstanceIdPage(self.instance_ids, None)

    async def get_process_instance(self, instance_id: str):
        self.detail_calls.append(instance_id)
        return _travel_instance(
            instance_id,
            start_date=self.start_date,
            end_date=self.end_date,
            department_id=self.department_id,
        )


def _add_active_file(
    client,
    draft_id: str,
    *,
    ocr_status: str = "COMPLETE",
    processing_role: str = ReimbursementDraftFileRole.EXPENSE_SOURCE.value,
    record_disposition: bool = True,
) -> str:
    with client.app.state.database_session_factory() as database:
        sort_order = (
            database.query(ReimbursementDraftFile)
            .filter(ReimbursementDraftFile.draft_id == draft_id)
            .count()
        )
        staging = client.app.state.reimbursement_staging
        content = pdf_bytes(f"Invoice {sort_order}")
        reservation = staging.new_reservation(
            StagingArea.DRAFTS, draft_id, "pdf", reserved_bytes=len(content),
        )
        staged = staging.write_bytes(reservation, content)
        file = ReimbursementDraftFile(
            draft_id=draft_id,
            sort_order=sort_order,
            processing_role=processing_role,
            file_status=ReimbursementDraftFileStatus.ACTIVE.value,
            storage_key=staged.storage_key,
            part_storage_key=None,
            reserved_bytes=staged.size_bytes,
            reservation_expires_at=None,
            original_name="发票.pdf",
            extension=".pdf",
            media_type="application/pdf",
            size_bytes=staged.size_bytes,
            sha256=staged.sha256,
            ocr_status=ocr_status,
            ocr_result_json=None,
        )
        database.add(file)
        database.flush()
        if ocr_status == ReimbursementOcrStatus.COMPLETE.value:
            file.ocr_result_json = json.dumps(
                {
                    "fileId": file.id,
                    "type": "taxi",
                    "categoryId": "other",
                    "categoryName": "其他",
                    "date": "2026-09-01",
                    "description": "打车费",
                    "amount": "44.89",
                    "receiptCount": 1,
                    "source": "ocr",
                    "confidence": "0.95",
                    "warnings": [],
                    "status": "recognized",
                    "error": None,
                },
                ensure_ascii=False,
                separators=(",", ":"),
                sort_keys=True,
            )
        elif ocr_status == ReimbursementOcrStatus.FAILED.value:
            file.ocr_result_json = json.dumps(
                {
                    "fileId": file.id,
                    "type": "other",
                    "categoryId": "other",
                    "categoryName": "其他",
                    "date": None,
                    "description": None,
                    "amount": None,
                    "receiptCount": 1,
                    "source": "ocr",
                    "confidence": "0.00",
                    "warnings": ["MANUAL_REVIEW_REQUIRED"],
                    "status": "failed",
                    "error": {"code": "OCR_FAILED", "message": "识别失败"},
                },
                ensure_ascii=False,
                separators=(",", ":"),
                sort_keys=True,
            )
        if record_disposition and ocr_status in {
            ReimbursementOcrStatus.COMPLETE.value,
            ReimbursementOcrStatus.FAILED.value,
        }:
            draft = database.get(ReimbursementDraft, draft_id)
            assert draft is not None
            input_data = json.loads(draft.input_json)
            input_data["items"][0]["sourceFileId"] = file.id
            draft.input_json = json.dumps(
                input_data,
                ensure_ascii=False,
                separators=(",", ":"),
                sort_keys=True,
            )
        database.commit()
        return file.id


@pytest.mark.parametrize("with_subsidy", [False, True])
def test_incomplete_amount_counts_toward_limit_but_not_saved_totals(
    client_factory, monkeypatch, with_subsidy
):
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    body = _input()
    if not with_subsidy:
        body["trip"] = None
    body["items"][0]["amount"] = "999999999799.98" if with_subsidy else "999999999999.98"
    body["items"].append({"category": "other", "description": "未填日期", "amount": "0.01"})
    created = _create(client, headers, body)
    assert created.status_code == 201, created.text
    draft = created.json()["data"]
    assert draft["totals"]["totalAmount"] == "999999999999.98"
    assert draft["totals"]["receiptCount"] == 1
    path = f"/api/reimbursements/drafts/{draft['id']}"
    body["items"][1]["amount"] = "0.02"
    update = {"expectedRevision": draft["revision"], "input": body}
    rejected = client.put(path, headers=headers, json=update)
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["error"]["code"] == "REIMBURSEMENT_TOTAL_EXCEEDED"
    assert client.get(path).json()["data"]["input"] == draft["input"]

    # A previous version could already have saved the incomplete row over the cap.
    with client.app.state.database_session_factory.begin() as database:
        stored = database.get(ReimbursementDraft, draft["id"])
        previous = json.loads(stored.input_json)
        previous["items"][1]["amount"] = "0.02"
        stored.input_json = json.dumps(previous)
    reopened = client.get(path).json()["data"]
    assert reopened["totals"]["totalExceeded"] is True
    assert reopened["totals"]["totalAmount"] is None
    assert reopened["input"]["items"][1]["amount"] == "0.02"
    body["items"][1].update(amount="0.01", date="2026-09-02", displayDate="2026-09-02")
    saved = client.put(path, headers=headers, json=update)
    assert saved.status_code == 200, saved.text
    assert saved.json()["data"]["totals"]["totalAmount"] == "999999999999.99"


def test_create_list_read_and_update_draft_are_persistent_and_canonical(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}

    created = client.post(
        "/api/reimbursements/drafts",
        json={"expectedRevision": 0, "input": _input()},
        headers=headers,
    )

    assert created.status_code == 201, created.text
    draft = created.json()["data"]
    assert draft["revision"] == 1
    assert draft["status"] == "DRAFT"
    assert draft["department"] == {"id": "100", "name": "测试部门"}
    assert draft["template"] == {
        "processCode": "PROC-REIMBURSEMENT",
        "configVersion": 12,
        "schemaFingerprint": "a" * 64,
    }
    assert draft["input"] == _without_accounting(_input())
    assert draft["totals"] == {
        "expenseTotal": "44.89",
        "subsidyTotal": "200.00",
        "totalAmount": "244.89",
        "receiptCount": 1,
        "uppercaseAmount": "贰佰肆拾肆元捌角玖分",
        "subsidy": {
            "tripType": "business",
            "calendarDays": 2,
            "effectiveDays": "2.0",
            "dailyRate": "100.00",
            "total": "200.00",
        },
        "subsidies": [
            {
                "tripType": "business",
                "calendarDays": 2,
                "effectiveDays": "2.0",
                "dailyRate": "100.00",
                "total": "200.00",
            }
        ],
    }
    draft_id = draft["id"]

    listed = client.get("/api/reimbursements/drafts")
    detail = client.get(f"/api/reimbursements/drafts/{draft_id}")
    assert listed.status_code == 200
    assert [item["id"] for item in listed.json()["data"]["items"]] == [draft_id]
    assert detail.status_code == 200
    assert detail.json()["data"]["input"] == _without_accounting(_input())

    changed = _input()
    changed["items"][0]["amount"] = "50.00"
    updated = client.put(
        f"/api/reimbursements/drafts/{draft_id}",
        json={"expectedRevision": 1, "input": changed},
        headers=headers,
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["data"]["revision"] == 2
    assert updated.json()["data"]["totals"]["totalAmount"] == "250.00"

    with client.app.state.database_session_factory() as database:
        stored = database.get(reimbursement_drafts.ReimbursementDraft, draft_id)
        assert stored is not None
        assert stored.revision == 2
        assert stored.input_json == json.dumps(
            _without_accounting(changed),
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        )


def test_open_editable_draft_is_atomic_and_preserves_saved_content(
    client_factory, monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    blank = {
        "expectedRevision": 0,
        "reuseExisting": True,
        "input": {**_input(), "items": [], "trip": None},
    }
    barrier = Barrier(2)

    def open_draft():
        barrier.wait(timeout=5)
        return client.post(
            "/api/reimbursements/drafts",
            json=blank,
            headers=headers,
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        requests = [pool.submit(open_draft) for _ in range(2)]
        first, second = [request.result(timeout=10) for request in requests]
    assert first.status_code == second.status_code == 201, (first.text, second.text)
    draft = first.json()["data"]
    assert second.json()["data"] == draft
    assert client.get("/api/reimbursements/drafts").json()["data"]["total"] == 1

    changed = _input()
    changed["items"][0]["amount"] = "50.00"
    updated = client.put(
        f"/api/reimbursements/drafts/{draft['id']}",
        json={"expectedRevision": 1, "input": changed},
        headers=headers,
    )
    assert updated.status_code == 200, updated.text
    resumed = client.post(
        "/api/reimbursements/drafts",
        json=blank,
        headers=headers,
    )
    assert resumed.status_code == 201, resumed.text
    assert resumed.json()["data"] == updated.json()["data"]


def test_open_current_draft_skips_records_outside_current_scope(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    url = "/api/reimbursements/drafts"
    payload = {"expectedRevision": 0, "input": _input()}
    excluded_records = [
        {"corp_id": "different-corp"},
        {"owner_user_id": "different-employee"},
    ]
    for overrides in excluded_records:
        created = client.post(url, json=payload, headers=headers)
        assert created.status_code == 201, created.text
        with client.app.state.database_session_factory() as database:
            record = database.get(ReimbursementDraft, created.json()["data"]["id"])
            assert record is not None
            for field, value in overrides.items():
                setattr(record, field, value)
            database.commit()

    opened = client.post(url, json={**payload, "reuseExisting": True}, headers=headers)
    assert opened.status_code == 201, opened.text
    assert opened.json()["data"]["status"] == "DRAFT"
    assert opened.json()["data"]["templateConfigVersion"] == 12
    assert opened.json()["data"]["template"]["processCode"] == "PROC-REIMBURSEMENT"
    assert client.get(url).json()["data"]["total"] == 1


def _add_history_submission(
    database, draft, *, status="QUEUED", resume_status=None, template_hash=None
):
    from app.models.reimbursement import new_uuid

    draft.id = draft.id or new_uuid()
    frozen = None
    if status == "SUBMITTED":
        from app.services.oa.oa_reimbursement_payload import build_snapshot
        from tests.helpers.snapshots import snapshot_source

        source = snapshot_source()
        if template_hash:
            source = replace(source, excel_template_sha256=template_hash)
        catalog = replace(source.catalog, config_version=draft.template_config_version)
        frozen = build_snapshot(
            replace(
                source,
                draft_id=draft.id,
                catalog=catalog,
                identity=source.identity.model_copy(
                    update={
                        "corp_id": draft.corp_id,
                        "user_id": draft.owner_user_id,
                        "department_id": draft.department_id,
                        "department_name": draft.department_name,
                    }
                ),
                related_approvals=tuple(
                    replace(row, catalog_config_version=catalog.config_version)
                    for row in source.related_approvals
                ),
            )
        )
        draft.revision = frozen.draft_revision + 1
        draft.template_process_code = frozen.template.process_code
    database.add(draft)
    database.flush()
    completed = status == "SUBMITTED"
    known_instance = completed or status == "VERIFYING" or resume_status == "VERIFYING"
    checkpoint = known_instance or status in {"OA_CREATING", "RECONCILING", "MANUAL_REVIEW"}
    observed_at = draft.locked_at or utc_now()
    submission = ReimbursementSubmission(
        draft_id=draft.id,
        corp_id=draft.corp_id,
        originator_user_id=draft.owner_user_id,
        operator_user_id=draft.operator_user_id,
        originator_union_id="synthetic-union",
        originator_name="测试员工",
        department_id=draft.department_id,
        department_name=draft.department_name,
        template_process_code=draft.template_process_code,
        template_config_version=draft.template_config_version,
        schema_fingerprint=draft.schema_fingerprint,
        form_snapshot_json=json.dumps(
            {
                "snapshotVersion": 11,
                "attachmentMode": "bundle_and_excel",
                "originalFiles": [{"draftFileId": "synthetic-original"}],
            }
        ),
        related_instance_ids_json="[]",
        snapshot_sha256="a" * 64,
        idempotency_key_hash="b" * 64,
        status="VERIFYING" if completed else status,
        resume_status=resume_status,
        oa_create_started_at=observed_at if checkpoint else None,
        oa_request_hash="c" * 64 if checkpoint else None,
        process_instance_id=f"synthetic-instance-{draft.id}" if known_instance else None,
        reconciliation_deadline_at=(
            observed_at + timedelta(minutes=5) if status == "RECONCILING" else None
        ),
        orphan_confirmed_at=observed_at if status == "ORPHAN_CLEANUP" else None,
        orphan_confirmation_code="synthetic-not-created" if status == "ORPHAN_CLEANUP" else None,
    )
    if frozen is not None:
        from app.services.oa.oa_reimbursement_payload import serialize_snapshot, snapshot_sha256
        submission.snapshot_version = frozen.snapshot_version
        submission.form_snapshot_json = serialize_snapshot(frozen)
        submission.snapshot_sha256 = snapshot_sha256(frozen)
    database.add(submission)
    database.flush()
    if completed:
        # A successful record must satisfy the real linked-attachment DB guards.
        for index, role, extension, media_type in (
            (0, "GENERATED_PDF", "pdf", "application/pdf"),
            (
                1,
                "GENERATED_EXCEL",
                "xlsx",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ),
        ):
            database.add(
                ReimbursementUpload(
                    submission_id=submission.id,
                    draft_id=draft.id,
                    role=role,
                    sort_order=index,
                    local_storage_key=f"generated/{submission.id}/synthetic.{extension}",
                    local_status="READY",
                    reserved_bytes=1,
                    file_name=f"synthetic.{extension}",
                    file_type=extension,
                    media_type=media_type,
                    size_bytes=1,
                    sha256="d" * 64,
                    upload_status="LINKED",
                    space_id="synthetic-space",
                    file_id=f"synthetic-file-{submission.id}-{index}",
                    linked_at=observed_at,
                )
            )
        database.flush()
        submission.status = "SUBMITTED"
        submission.submitted_at = observed_at
        submission.business_id = f"synthetic-business-{draft.id}"
        submission.approval_url = "https://example.invalid/approval"
        database.flush()


def test_delegation_workspaces_and_materials_are_isolated(client_factory, monkeypatch):
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    beneficiary = reimbursement_drafts.DraftActor(
        client.app.state.settings.dingtalk_corp_id, "employee", "100", "示例部门",
    )
    delegate = replace(beneficiary, operator_user_id="hr-one")
    another_delegate = replace(beneficiary, operator_user_id="hr-two")
    with client.app.state.database_session_factory() as database:
        def open_workspace(actor, **options):
            database.rollback()
            return reimbursement_drafts.create_reimbursement_draft(
                database,
                actor=actor,
                draft_input=ReimbursementDraftInput.model_validate(_input()),
                ttl_days=30,
                max_items=50,
                **options,
            )

        personal = open_workspace(beneficiary)
        delegated = open_workspace(delegate)
        other = open_workspace(another_delegate)
        assert len({personal["id"], delegated["id"], other["id"]}) == 3
        for actor, draft in (
            (beneficiary, personal), (delegate, delegated), (another_delegate, other),
        ):
            assert [
                record["id"] for record in workspace_reimbursements(database, actor=actor)["items"]
            ] == [draft["id"]]

        file = ReimbursementDraftFile(
            draft_id=delegated["id"],
            processing_role=ReimbursementDraftFileRole.EXPENSE_SOURCE.value,
            file_status=ReimbursementDraftFileStatus.ACTIVE.value,
            sort_order=0,
            storage_key="drafts/synthetic/test.pdf",
            reserved_bytes=100,
            original_name="synthetic.pdf",
            extension="pdf",
            media_type="application/pdf",
            size_bytes=100,
            sha256="d" * 64,
        )
        database.add(file)
        database.commit()
        reopened = open_workspace(delegate, reuse_existing=True)
        assert reopened["id"] == delegated["id"]
        _, files, _ = list_draft_files(database, draft_id=delegated["id"], actor=delegate)
        assert [item.id for item in files] == [file.id]
        for actor in (beneficiary, another_delegate):
            with pytest.raises(ApiError) as exc:
                list_draft_files(database, draft_id=delegated["id"], actor=actor)
            assert exc.value.status_code == 404
            with pytest.raises(ApiError) as exc:
                open_workspace(
                    actor, replaces_draft_id=delegated["id"],
                    replaces_draft_revision=delegated["revision"],
                )
            assert exc.value.status_code == 404

        replacement = open_workspace(
            delegate, replaces_draft_id=delegated["id"],
            replaces_draft_revision=delegated["revision"],
        )
        assert replacement["id"] != delegated["id"]
        assert database.get(ReimbursementDraft, delegated["id"]).workspace_retired
        assert not database.get(ReimbursementDraft, personal["id"]).workspace_retired
        assert not database.get(ReimbursementDraft, other["id"]).workspace_retired


def test_beneficiary_may_read_completed_delegation_but_not_pending_or_originals(client_factory):
    client = client_factory(auth_mock_enabled=True)
    beneficiary = reimbursement_drafts.DraftActor(
        client.app.state.settings.dingtalk_corp_id, "employee", "100", "示例部门",
    )
    delegate = replace(beneficiary, operator_user_id="hr-one")
    other_delegate = replace(beneficiary, operator_user_id="hr-two")
    with client.app.state.database_session_factory() as database:
        now = utc_now()
        records = {}
        for status in ("QUEUED", "SUBMITTED"):
            draft = ReimbursementDraft(
                corp_id=beneficiary.corp_id,
                owner_user_id=beneficiary.user_id,
                operator_user_id=delegate.operator_user_id,
                department_id=beneficiary.department_id,
                department_name=beneficiary.department_name,
                template_process_code="PROC-REIMBURSEMENT",
                template_config_version=1,
                schema_fingerprint="a" * 64,
                input_json=json.dumps(_input()),
                expires_at=now + timedelta(days=1),
                status="LOCKED",
                locked_at=now,
            )
            _add_history_submission(database, draft, status=status)
            records[status] = draft.id
        database.commit()
        assert [
            record["id"]
            for record in reimbursement_drafts.list_reimbursement_submission_history(
                database, corp_id=beneficiary.corp_id, user_id=beneficiary.user_id
            )
        ] == [records["SUBMITTED"]]
        for actor in (delegate, other_delegate):
            assert reimbursement_drafts.list_reimbursement_submission_history(
                database, corp_id=actor.corp_id, user_id=actor.operator_user_id
            ) == []
        assert find_owned_submission_for_draft(
            database, draft_id=records["QUEUED"], actor=beneficiary,
            allow_submitted_beneficiary=True,
        ) is None
        assert find_owned_submission_for_draft(
            database, draft_id=records["SUBMITTED"], actor=beneficiary,
        ) is None
        assert find_owned_submission_for_draft(
            database, draft_id=records["SUBMITTED"], actor=beneficiary,
            allow_submitted_beneficiary=True,
        ).status == "SUBMITTED"
        assert (
            reimbursement_drafts.get_reimbursement_draft(
                database,
                draft_id=records["SUBMITTED"],
                actor=beneficiary,
            )["id"]
            == records["SUBMITTED"]
        )
        with pytest.raises(ApiError) as exc:
            require_previewable_draft_file(
                database,
                draft_id=records["SUBMITTED"],
                file_id="synthetic-original",
                actor=beneficiary,
            )
        assert exc.value.status_code == 404


def test_submission_history_caps_personal_successes_across_departments(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    url = "/api/reimbursements/submission-history"
    assert client.get(url).status_code == 401
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    assert client.get(url).json()["data"] == []
    created = client.post(
        "/api/reimbursements/drafts",
        json={"expectedRevision": 0, "input": _input()},
        headers=headers,
    )
    assert created.status_code == 201, created.text

    from app.services.oa.oa_reimbursement_payload import hash_excel_template

    template_hash = hash_excel_template(client.app.state.settings.excel_template_path)
    now = utc_now()
    with client.app.state.database_session_factory() as database:
        source = database.get(ReimbursementDraft, created.json()["data"]["id"])
        assert source is not None
        scope = {
            "corp_id": source.corp_id,
            "owner_user_id": source.owner_user_id,
            "department_id": source.department_id,
            "department_name": source.department_name,
            "template_process_code": source.template_process_code,
            "template_config_version": source.template_config_version,
            "schema_fingerprint": source.schema_fingerprint,
            "expires_at": source.expires_at,
            "input_json": source.input_json,
        }
        for index in range(12):
            record = ReimbursementDraft(
                **scope,
                id=f"synthetic-submission-{index:02d}",
                status="LOCKED",
                locked_at=now - timedelta(days=20 - index // 2),
                updated_at=now - timedelta(days=index),
            )
            _add_history_submission(
                database, record, status="SUBMITTED", template_hash=template_hash
            )
        for index in range(55):
            database.add(ReimbursementDraft(**scope, id=f"synthetic-draft-{index:02d}"))
        # Newer unfinished and failed tasks must not crowd out successful records.
        for index in range(12):
            record = ReimbursementDraft(
                **scope,
                id=f"synthetic-failure-{index:02d}",
                status="LOCKED",
                locked_at=now,
            )
            _add_history_submission(
                database,
                record,
                status="QUEUED" if index % 2 else "FAILED_FINAL",
            )
        for index, (field, value) in enumerate(
            (
                ("corp_id", "another-corp"),
                ("owner_user_id", "another-employee"),
                ("department_id", "200"),
                ("department_name", "其他测试部门"),
            )
        ):
            record = ReimbursementDraft(
                **{**scope, field: value},
                id=f"synthetic-history-scope-{index}",
                status="LOCKED",
                locked_at=now,
            )
            _add_history_submission(
                database, record, status="SUBMITTED", template_hash=template_hash
            )
        database.commit()

    deferred_reads = []

    def track_deferred_reads(state: ORMExecuteState) -> None:
        if state.is_column_load and state.bind_mapper.class_ is ReimbursementDraft:
            deferred_reads.append(state.statement)

    event.listen(Session, "do_orm_execute", track_deferred_reads)
    try:
        response = client.get(url)
        assert response.status_code == 200, response.text
        records = response.json()["data"]
        drafts = client.get("/api/reimbursements/drafts")
        assert drafts.status_code == 200, drafts.text
        assert len(drafts.json()["data"]["items"]) > 1
    finally:
        event.remove(Session, "do_orm_execute", track_deferred_reads)
    assert not deferred_reads
    assert [record["id"] for record in records] == [
        "synthetic-history-scope-3",
        "synthetic-history-scope-2",
        *(f"synthetic-submission-{index:02d}" for index in range(11, 3, -1)),
    ]
    assert client.get(url, params={"offset": 10, "limit": 50}).json()["data"] == records
    assert all(
        set(record)
        == {
            "id",
            "kind",
            "department",
            "lockedAt",
            "relatedApprovalCount",
            "totalAmount",
            "budgetLabel",
        }
        for record in records
    )
    assert all(record["budgetLabel"] == "DEMO-001 项目" for record in records)
    assert all(record["totalAmount"] != "0.00" for record in records)
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementDraft, "synthetic-submission-00") is not None

    for scope in ({"expectedDepartmentId": "200"}, {"expectedDepartmentName": "另一部门"}):
        stale = client.get("/api/reimbursements/drafts", params=scope)
        assert stale.status_code == 200, stale.text
        assert stale.json()["data"]["total"] > 0
    stale_create = client.post(
        "/api/reimbursements/drafts",
        json={
            "expectedRevision": 0,
            "reuseExisting": True,
            "expectedDepartmentId": "200",
            "input": _input(),
        },
        headers=headers,
    )
    assert stale_create.status_code == 409, stale_create.text
    assert stale_create.json()["error"]["code"] == "REIMBURSEMENT_WORKSPACE_SELECTION_REQUIRED"

    with client.app.state.database_session_factory() as database:

        current = database.query(UserSession).one()
        current.current_department_id = None
        current.current_department_name = None
        database.commit()
    assert client.get(url).json()["data"] == records
    cross_department = "/api/reimbursements/drafts/synthetic-history-scope-2"
    assert client.get(cross_department).status_code == 200
    historical = client.get(cross_department, params={"history": True})
    assert historical.status_code == 200, historical.text
    assert historical.json()["data"]["department"]["id"] == "200"
    assert client.get(f"{cross_department}/files", params={"history": True}).status_code == 200
    assert (
        client.get(
            "/api/oa/reimbursements/drafts/synthetic-history-scope-2/submission",
            params={"history": True},
        ).status_code
        == 200
    )
    for denied in (
        "synthetic-history-scope-0",
        "synthetic-history-scope-1",
        "synthetic-failure-00",
    ):
        assert (
            client.get(f"/api/reimbursements/drafts/{denied}", params={"history": True}).status_code
            == 404
        )
    revision = historical.json()["data"]["revision"]
    assert (
        client.post(
            f"{cross_department}/excel-preview-ticket?history=true",
            json={"expectedRevision": revision},
        ).status_code
        == 403
    )
    preview = client.post(
        f"{cross_department}/excel-preview?history=true",
        headers=headers,
        json={"expectedRevision": revision},
    )
    assert preview.status_code == 200 and preview.content.startswith(b"PK"), preview.text[:160]
    ticket = client.post(
        f"{cross_department}/excel-preview-ticket?history=true",
        headers=headers,
        json={"expectedRevision": revision},
    )
    assert ticket.status_code == 200, ticket.text
    native = ticket.json()["data"]
    download = client.get(
        native["downloadUrl"], headers={"X-Reimbursement-Download-Token": native["downloadToken"]}
    )
    assert download.status_code == 200 and download.content.startswith(b"PK"), download.text[:160]
    assert (
        client.put(
            cross_department,
            params={"history": True},
            headers=headers,
            json={"expectedRevision": historical.json()["data"]["revision"], "input": _input()},
        ).status_code
        == 409
    )


def test_submission_history_only_shows_success_and_preserves_other_tasks(
    client_factory,
    monkeypatch,
):
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    cases = [
        ("FAILED_FINAL", None, False),
        ("MANUAL_REVIEW", None, False),
        ("FAILED_RETRYABLE", "UPLOADING", False),
        ("FAILED_RETRYABLE", "VERIFYING", False),
        ("QUEUED", None, False),
        ("VALIDATING", None, False),
        ("GENERATING_EXCEL", None, False),
        ("UPLOADING", None, False),
        ("OA_CREATING", None, False),
        ("RECONCILING", None, False),
        ("VERIFYING", None, False),
        ("ORPHAN_CLEANUP", None, False),
        ("SUBMITTED", None, True),
    ]
    visible_ids = []
    for status, resume_status, visible in cases:
        created = client.post(
            "/api/reimbursements/drafts",
            json={"expectedRevision": 0, "input": _input(), **_replacement_input(client)},
            headers=headers,
        )
        assert created.status_code == 201, created.text
        draft_id = created.json()["data"]["id"]
        with client.app.state.database_session_factory() as database:
            draft = database.get(ReimbursementDraft, draft_id)
            draft.status = "LOCKED"
            draft.locked_at = utc_now()
            _add_history_submission(database, draft, status=status, resume_status=resume_status)
            database.commit()
        if visible:
            visible_ids.insert(0, draft_id)
    response = client.get("/api/reimbursements/submission-history")
    assert response.status_code == 200, response.text
    assert [item["id"] for item in response.json()["data"]] == visible_ids
    with client.app.state.database_session_factory() as database:
        assert database.query(ReimbursementSubmission).count() == len(cases)


@pytest.mark.parametrize(
    "status,resume_status,restore_pending",
    [
        ("QUEUED", None, True),
        ("UPLOADING", None, True),
        ("FAILED_RETRYABLE", "UPLOADING", True),
        ("FAILED_RETRYABLE", "VERIFYING", True),
        ("OA_CREATING", None, True),
        ("RECONCILING", None, True),
        ("VERIFYING", None, True),
        ("MANUAL_REVIEW", None, True),
        ("ORPHAN_CLEANUP", None, True),
        ("FAILED_FINAL", None, False),
        ("SUBMITTED", None, False),
    ],
)
def test_workspace_keeps_editable_draft_and_lists_unfinished_tasks(
    client_factory,
    monkeypatch,
    status,
    resume_status,
    restore_pending,
):
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    draft_ids = []
    for _ in range(2):
        created = client.post(
            "/api/reimbursements/drafts",
            json={"expectedRevision": 0, "input": _input(), **_replacement_input(client)},
            headers=headers,
        )
        assert created.status_code == 201, created.text
        draft_ids.append(created.json()["data"]["id"])
    pending_id, editing_id = draft_ids
    with client.app.state.database_session_factory() as database:
        pending = database.get(ReimbursementDraft, pending_id)
        pending.status = "LOCKED"
        pending.locked_at = utc_now() - timedelta(days=2)
        pending.updated_at = pending.locked_at
        _add_history_submission(database, pending, status=status, resume_status=resume_status)
        database.commit()

    response = client.get("/api/reimbursements/drafts", params={"limit": 1})
    assert response.status_code == 200, response.text
    assert response.json()["data"]["items"][0]["id"] == editing_id
    workspace = client.get("/api/reimbursements/workspace")
    assert workspace.status_code == 200, workspace.text
    assert [item["id"] for item in workspace.json()["data"]["items"]] == ([editing_id])


def test_employee_original_currency_edit_intent_is_persisted(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    value = _input()
    value["items"][0].update(
        originalCurrency="USD",
        originalAmount="123.45",
        originalDetailsEdited=True,
    )

    created = client.post(
        "/api/reimbursements/drafts",
        json={"expectedRevision": 0, "input": value},
        headers=headers,
    )

    assert created.status_code == 201, created.text
    draft = created.json()["data"]
    assert draft["input"]["items"][0]["originalDetailsEdited"] is True
    loaded = client.get(f"/api/reimbursements/drafts/{draft['id']}")
    assert loaded.status_code == 200, loaded.text
    assert loaded.json()["data"]["input"]["items"][0]["originalDetailsEdited"] is True


def test_explicit_review_field_edits_survive_save_and_reload(client_factory, monkeypatch):
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    value = _input()
    value["items"][0].update(dateEdited=True, descriptionEdited=True)
    created = client.post(
        "/api/reimbursements/drafts",
        json={"expectedRevision": 0, "input": value},
        headers=headers,
    )
    assert created.status_code == 201, created.text
    saved = created.json()["data"]
    loaded = client.get(f"/api/reimbursements/drafts/{saved['id']}")
    assert loaded.status_code == 200, loaded.text
    assert loaded.json()["data"]["input"] == saved["input"]
    assert loaded.json()["data"]["input"]["items"][0]["dateEdited"] is True
    assert loaded.json()["data"]["input"]["items"][0]["descriptionEdited"] is True
    assert loaded.json()["data"]["totals"] == saved["totals"]


@pytest.mark.parametrize("field", ["dateEdited", "descriptionEdited"])
def test_review_edit_markers_are_strict_optional_display_metadata(field):
    from pydantic import ValidationError

    raw = _input()
    original = reimbursement_drafts._canonical_input_data(
        ReimbursementDraftInput.model_validate(raw)
    )
    raw["items"][0][field] = False
    canonical_false = reimbursement_drafts._canonical_input_data(
        ReimbursementDraftInput.model_validate(raw)
    )
    assert canonical_false == original
    raw["items"][0][field] = "true"
    with pytest.raises(ValidationError):
        ReimbursementDraftInput.model_validate(raw)


def test_canonical_draft_input_preserves_multiple_subsidy_trips() -> None:
    raw = _input()
    raw["trip"] = None
    raw["trips"] = [
        {
            "tripType": "business",
            "relatedApprovalId": "approval-1",
            "startDate": "2026-09-01",
            "startTime": "09:00",
            "endDate": "2026-09-03",
            "endTime": "18:00",
        },
        {
            "tripType": "business",
            "relatedApprovalId": "approval-2",
            "startDate": "2026-09-08",
            "startTime": "18:00",
            "endDate": "2026-09-10",
            "endTime": "09:00",
        },
    ]

    canonical = reimbursement_drafts._canonical_input_data(
        ReimbursementDraftInput.model_validate(raw)
    )

    assert canonical["trip"] is None
    assert canonical["trips"] == raw["trips"]


def test_autosave_preserves_unresolved_ocr_but_review_requires_disposition(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers).json()["data"]["id"]
    _add_active_file(client, draft_id, record_disposition=False)

    saved = client.put(
        f"/api/reimbursements/drafts/{draft_id}",
        json={"expectedRevision": 1, "input": _input()},
        headers=headers,
    )

    assert saved.status_code == 200
    _assert_unresolved_provenance(client, draft_id)
    loaded = client.get(f"/api/reimbursements/drafts/{draft_id}")
    assert loaded.json()["data"]["revision"] == 2


def test_draft_rejects_duplicate_or_overlapping_ocr_file_dispositions(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}

    duplicate = _input()
    duplicate["items"] = [
        {**duplicate["items"][0], "sourceFileId": "file-1"},
        {
            **duplicate["items"][0],
            "description": "另一条费用",
            "sourceFileId": "file-1",
        },
    ]
    duplicate_response = _create(client, headers, duplicate)
    assert duplicate_response.status_code == 422

    overlapping = _input()
    overlapping["items"][0]["sourceFileId"] = "file-1"
    overlapping["dismissedOcrFileIds"] = ["file-1"]
    overlapping_response = _create(client, headers, overlapping)
    assert overlapping_response.status_code == 422


def test_update_validates_ocr_file_provenance_inside_the_owned_draft(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    source_draft_id = _create(client, headers).json()["data"]["id"]
    target_draft_id = _create(client, headers).json()["data"]["id"]
    foreign_file_id = _add_active_file(
        client,
        source_draft_id,
        record_disposition=False,
    )

    linked_to_other_draft = _input()
    linked_to_other_draft["items"][0]["sourceFileId"] = foreign_file_id
    rejected_link = client.put(
        f"/api/reimbursements/drafts/{target_draft_id}",
        json={"expectedRevision": 1, "input": linked_to_other_draft},
        headers=headers,
    )
    assert rejected_link.status_code == 422
    assert rejected_link.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_FILE_REFERENCE_INVALID"

    dismissed_from_other_draft = _input()
    dismissed_from_other_draft["dismissedOcrFileIds"] = [foreign_file_id]
    rejected_dismissal = client.put(
        f"/api/reimbursements/drafts/{target_draft_id}",
        json={"expectedRevision": 1, "input": dismissed_from_other_draft},
        headers=headers,
    )
    assert rejected_dismissal.status_code == 422
    assert (
        rejected_dismissal.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_FILE_REFERENCE_INVALID"
    )

    attachment_id = _add_active_file(
        client,
        target_draft_id,
        processing_role=ReimbursementDraftFileRole.ATTACHMENT_ONLY.value,
        record_disposition=False,
    )
    linked_to_attachment = _input()
    linked_to_attachment["items"][0]["sourceFileId"] = attachment_id
    rejected_role = client.put(
        f"/api/reimbursements/drafts/{target_draft_id}",
        json={"expectedRevision": 1, "input": linked_to_attachment},
        headers=headers,
    )
    assert rejected_role.status_code == 422
    assert rejected_role.json()["error"]["code"] == ("REIMBURSEMENT_DRAFT_FILE_REFERENCE_INVALID")

    own_file_id = _add_active_file(client, target_draft_id, record_disposition=False)
    valid = _input()
    valid["items"][0]["sourceFileId"] = own_file_id
    accepted = client.put(
        f"/api/reimbursements/drafts/{target_draft_id}",
        json={"expectedRevision": 1, "input": valid},
        headers=headers,
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["data"]["input"]["items"][0]["sourceFileId"] == own_file_id


def test_owner_can_delete_an_unlocked_draft_at_the_expected_revision(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers).json()["data"]["id"]

    deleted = client.delete(
        f"/api/reimbursements/drafts/{draft_id}",
        params={"expectedRevision": 1},
        headers=headers,
    )

    assert deleted.status_code == 200, deleted.text
    assert deleted.json()["data"] == {"deletedDraftId": draft_id}
    assert client.get(f"/api/reimbursements/drafts/{draft_id}").status_code == 404


def test_draft_with_a_submission_cannot_be_deleted(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers).json()["data"]["id"]
    with client.app.state.database_session_factory() as database:
        draft = database.get(ReimbursementDraft, draft_id)
        assert draft is not None
        database.add(
            ReimbursementSubmission(
                draft_id=draft.id,
                corp_id=draft.corp_id,
                originator_user_id=draft.owner_user_id,
                originator_union_id="union-1",
                originator_name="测试员工",
                department_id=draft.department_id,
                department_name=draft.department_name,
                template_process_code=draft.template_process_code,
                template_config_version=draft.template_config_version,
                schema_fingerprint=draft.schema_fingerprint,
                form_snapshot_json=draft.input_json,
                related_instance_ids_json=draft.related_instance_ids_json,
                snapshot_sha256="b" * 64,
                idempotency_key_hash="c" * 64,
                status=ReimbursementSubmissionStatus.QUEUED.value,
                status_version=1,
            )
        )
        database.commit()

    deleted = client.delete(
        f"/api/reimbursements/drafts/{draft_id}",
        params={"expectedRevision": 1},
        headers=headers,
    )

    assert deleted.status_code == 409
    assert deleted.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_IN_USE"
    assert client.get(f"/api/reimbursements/drafts/{draft_id}").status_code == 200


def test_draft_owner_is_not_enumerable(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    owner = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="owner-1",
        auth_mock_departments="100:财务部",
    )
    owner_login = mock_login(owner)
    owner_headers = {"X-CSRF-Token": owner_login["csrfToken"]}
    created = _create(owner, owner_headers)
    assert created.status_code == 201, created.text
    draft_id = created.json()["data"]["id"]

    stranger = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="stranger-1",
        auth_mock_departments="100:财务部",
    )
    stranger_login = mock_login(stranger)
    stranger_headers = {"X-CSRF-Token": stranger_login["csrfToken"]}
    assert stranger.get(f"/api/reimbursements/drafts/{draft_id}").status_code == 404
    assert (
        stranger.put(
            f"/api/reimbursements/drafts/{draft_id}",
            json={"expectedRevision": 1, "input": _input()},
            headers=stranger_headers,
        ).status_code
        == 404
    )
    assert (
        stranger.delete(
            f"/api/reimbursements/drafts/{draft_id}",
            params={"expectedRevision": 1},
            headers=stranger_headers,
        ).status_code
        == 404
    )

    other_corp = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="owner-1",
        auth_mock_departments="100:财务部",
        dingtalk_corp_id="corp-other",
    )
    other_corp_login = mock_login(other_corp)
    assert other_corp.get(f"/api/reimbursements/drafts/{draft_id}").status_code == 404
    assert (
        other_corp.delete(
            f"/api/reimbursements/drafts/{draft_id}",
            params={"expectedRevision": 1},
            headers={"X-CSRF-Token": other_corp_login["csrfToken"]},
        ).status_code
        == 404
    )


def test_stale_revision_and_invalid_oa_options_leave_the_draft_unchanged(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    created = _create(client, headers)
    assert created.status_code == 201
    draft_id = created.json()["data"]["id"]

    first = _input()
    first["items"][0]["amount"] = "50.00"
    assert (
        client.put(
            f"/api/reimbursements/drafts/{draft_id}",
            json={"expectedRevision": 1, "input": first},
            headers=headers,
        ).status_code
        == 200
    )

    stale = _input()
    stale["items"][0]["amount"] = "999.00"
    conflict = client.put(
        f"/api/reimbursements/drafts/{draft_id}",
        json={"expectedRevision": 1, "input": stale},
        headers=headers,
    )
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_REVISION_CONFLICT"
    delete_conflict = client.delete(
        f"/api/reimbursements/drafts/{draft_id}",
        params={"expectedRevision": 1},
        headers=headers,
    )
    assert delete_conflict.status_code == 409
    assert delete_conflict.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_REVISION_CONFLICT"

    invalid = dict(first)
    invalid["companyValue"] = "客户端伪造公司"
    invalid["accountingSourceVerified"] = True
    rejected = client.put(
        f"/api/reimbursements/drafts/{draft_id}",
        json={"expectedRevision": 2, "input": invalid},
        headers=headers,
    )
    assert rejected.status_code == 200
    assert rejected.json()["data"]["input"]["companyValue"] == ""
    assert rejected.json()["data"]["input"]["accountingSourceVerified"] is False

    unchanged = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    assert unchanged["revision"] == 3
    assert unchanged["input"] == _without_accounting(first)


def test_create_rejects_client_totals_identity_and_nonzero_initial_revision(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}

    for extra in (
        {"ownerUserId": "attacker"},
        {"corpId": "other-corp"},
        {"totals": {"totalAmount": "0.01"}},
    ):
        body = _input() | extra
        assert _create(client, headers, body).status_code == 422
    wrong_revision = client.post(
        "/api/reimbursements/drafts",
        json={"expectedRevision": 1, "input": _input()},
        headers=headers,
    )
    assert wrong_revision.status_code == 422
    boolean_revision = client.post(
        "/api/reimbursements/drafts",
        json={"expectedRevision": False, "input": _input()},
        headers=headers,
    )
    assert boolean_revision.status_code == 422

    with client.app.state.database_session_factory() as database:
        assert database.query(ReimbursementDraft).count() == 0


def test_expired_and_locked_drafts_are_visible_but_cannot_be_changed(
    client_factory,
    monkeypatch,
) -> None:
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    expired_id = _create(client, headers).json()["data"]["id"]
    locked_id = _create(client, headers).json()["data"]["id"]
    with client.app.state.database_session_factory() as database:
        expired = database.get(ReimbursementDraft, expired_id)
        locked = database.get(ReimbursementDraft, locked_id)
        assert expired is not None and locked is not None
        expired.expires_at = utc_now() - timedelta(seconds=1)
        locked.status = ReimbursementDraftStatus.LOCKED.value
        locked.locked_at = utc_now()
        locked.expires_at = utc_now() - timedelta(seconds=1)
        database.commit()

    listed = client.get("/api/reimbursements/drafts")
    assert listed.status_code == 200, listed.text
    listed_by_id = {item["id"]: item for item in listed.json()["data"]["items"]}
    assert listed_by_id[expired_id]["status"] == "EXPIRED"
    assert listed_by_id[locked_id]["status"] == "LOCKED"

    expired_detail = client.get(f"/api/reimbursements/drafts/{expired_id}")
    assert expired_detail.status_code == 200
    assert expired_detail.json()["data"]["status"] == "EXPIRED"
    expired_update = client.put(
        f"/api/reimbursements/drafts/{expired_id}",
        json={"expectedRevision": 1, "input": _input()},
        headers=headers,
    )
    locked_update = client.put(
        f"/api/reimbursements/drafts/{locked_id}",
        json={"expectedRevision": 1, "input": _input()},
        headers=headers,
    )
    assert expired_update.status_code == 409
    assert expired_update.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_REPLACED"
    assert locked_update.status_code == 409
    assert locked_update.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_LOCKED"
    locked_delete = client.delete(
        f"/api/reimbursements/drafts/{locked_id}",
        params={"expectedRevision": 1},
        headers=headers,
    )
    assert locked_delete.status_code == 409
    assert locked_delete.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_LOCKED"


def test_catalog_drift_blocks_mutation_without_hiding_or_changing_existing_draft(
    client_factory,
    monkeypatch,
) -> None:
    selected_catalog = {"value": _catalog()}
    monkeypatch.setattr(
        reimbursement_drafts,
        "require_submission_ready_catalog",
        lambda _database: selected_catalog["value"],
    )
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers).json()["data"]["id"]

    drifted = _catalog()
    drifted.config_version = 13
    drifted.reimbursement.schema.fingerprint = "b" * 64
    selected_catalog["value"] = drifted
    rejected = client.put(
        f"/api/reimbursements/drafts/{draft_id}",
        json={"expectedRevision": 1, "input": _input()},
        headers=headers,
    )
    assert rejected.status_code == 409
    assert rejected.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_TEMPLATE_CHANGED"

    readable = client.get(f"/api/reimbursements/drafts/{draft_id}")
    assert readable.status_code == 200
    assert readable.json()["data"]["revision"] == 1
    assert readable.json()["data"]["template"]["configVersion"] == 12


def test_removed_current_budget_option_is_rejected_without_invalidating_catalog() -> None:
    catalog = _catalog()
    catalog.reimbursement.schema.components = tuple(
        SimpleNamespace(component_id=item.component_id, options=())
        if item.component_id == "budget-id"
        else item
        for item in catalog.reimbursement.schema.components
    )

    with pytest.raises(ApiError) as caught:
        reimbursement_drafts._require_exact_option(catalog, "budgetCode", "DEMO-001")

    assert caught.value.code == "REIMBURSEMENT_BUDGET_OPTION_INVALID"
    assert caught.value.status_code == 422


def test_draft_can_be_read_after_application_restart(client_factory, monkeypatch) -> None:
    _install_catalog(monkeypatch)
    first = client_factory(auth_mock_enabled=True, auth_mock_user_id="restart-user")
    first_login = mock_login(first)
    created = _create(first, {"X-CSRF-Token": first_login["csrfToken"]})
    assert created.status_code == 201
    draft_id = created.json()["data"]["id"]

    restarted = client_factory(auth_mock_enabled=True, auth_mock_user_id="restart-user")
    mock_login(restarted)
    response = restarted.get(f"/api/reimbursements/drafts/{draft_id}")

    assert response.status_code == 200
    assert response.json()["data"]["input"] == _without_accounting(_input())
    assert response.json()["data"]["revision"] == 1


def test_travel_selection_rechecks_login_after_remote_verification(
    client_factory, monkeypatch,
) -> None:
    _install_catalog(monkeypatch, _catalog_with_travel())
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    draft_id = _create(client, headers).json()["data"]["id"]

    class LogoutDuringLookup(FakeTravelWorkflow):
        async def get_process_instance(self, instance_id):
            result = await super().get_process_instance(instance_id)
            logout = await asyncio.to_thread(client.post, "/api/auth/logout", headers=headers)
            assert logout.status_code == 200
            return result

    client.app.state.dingtalk_workflow = LogoutDuringLookup()
    path = f"/api/reimbursements/drafts/{draft_id}"
    response = client.put(
        path + "/related-approvals", headers=headers,
        json={"expectedRevision": 1, "selections": [_selection()]},
    )
    assert response.status_code == 401
    assert "data" not in response.json()
    mock_login(client)
    saved = client.get(path).json()["data"]
    assert saved["revision"] == 1
    assert saved["relatedApprovals"] == []


def test_related_approvals_are_reverified_and_atomically_replace_the_snapshot(
    client_factory,
    monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    monkeypatch.setattr(
        reimbursement_drafts,
        "require_submission_ready_catalog",
        lambda _database: catalog,
    )
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers).json()["data"]["id"]
    workflow = FakeTravelWorkflow()
    client.app.state.dingtalk_workflow = workflow

    response = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )

    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["revision"] == 2
    assert data["relatedApprovalSummary"] == {
        "count": 1,
        "startDate": "2026-09-01",
        "endDate": "2026-09-02",
    }
    assert data["relatedApprovals"][0] == {
        "processInstanceId": "travel-1",
            "profileKey": "domestic",
            "sourceProcessCode": "PROC-DOMESTIC",
            "originatorDepartmentId": "100",
        "title": "当前员工提交的境内出差申请",
        "businessId": "BIZ-travel-1",
        "startDate": "2026-09-01",
        "endDate": "2026-09-02",
        "queryWindow": {
            "startTimeMs": 1785340800000,
            "endTimeMs": 1787932799999,
        },
        "verifiedAt": data["relatedApprovals"][0]["verifiedAt"],
    }
    assert workflow.list_calls[0]["process_code"] == "PROC-DOMESTIC"
    assert workflow.list_calls[0]["user_ids"] == ("mock-user",)
    assert workflow.list_calls[0]["statuses"] == ("COMPLETED",)
    with client.app.state.database_session_factory() as database:
        stored = database.get(ReimbursementDraft, draft_id)
        rows = database.query(ReimbursementDraftRelatedApproval).all()
        assert stored is not None
        assert stored.related_instance_ids_json == '["travel-1"]'
        assert len(rows) == 1
        assert rows[0].travel_schema_fingerprint == "d" * 64


def test_draft_read_keeps_approval_snapshot_during_concurrent_association(
    client_factory, monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    monkeypatch.setattr(reimbursement_drafts, "require_submission_ready_catalog", lambda _: catalog)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    client.app.state.dingtalk_workflow = FakeTravelWorkflow()
    created = _create(client, headers)
    assert created.status_code == 201, created.text
    path = f"/api/reimbursements/drafts/{created.json()['data']['id']}"
    original = reimbursement_drafts.draft_data
    associated = None

    def read_after_association(database, draft, **kwargs):
        nonlocal associated
        if draft.revision == 1 and associated is None:
            associated = client.put(
                f"{path}/related-approvals", headers=headers,
                json={"expectedRevision": 1, "selections": [_selection()]},
            )
            assert associated.status_code == 200, associated.text
        return original(database, draft, **kwargs)

    monkeypatch.setattr(reimbursement_drafts, "draft_data", read_after_association)
    response = client.get(path)
    assert response.status_code == 200, response.text
    earlier = response.json()["data"]
    assert (earlier["revision"], earlier["relatedApprovals"]) == (1, [])
    assert associated is not None
    latest = client.get(path).json()["data"]
    assert latest["revision"] == 2
    assert latest["relatedApprovals"][0]["processInstanceId"] == "travel-1"
    assert latest["input"]["editingState"]["legacySubsidyReviewRequired"] is True
    assert latest["totals"]["subsidyTotal"] == "0.00"
    assert earlier["totals"]["subsidyTotal"] == "200.00"
    with client.app.state.database_session_factory() as database:
        assert database.get(Setting, "subsidy_business_per_day") is None


def test_related_accounting_cannot_be_overridden_and_clear_preserves_work(
    client_factory,
    monkeypatch,
) -> None:
    monkeypatch.setattr(
        reimbursement_drafts,
        "require_submission_ready_catalog",
        lambda _database: _catalog_with_travel(),
    )
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    initial = _create(client, headers, {**_input(), "accountingSourceVerified": True}).json()[
        "data"
    ]
    assert initial["input"]["companyValue"] == ""
    assert initial["input"]["accountingSourceVerified"] is False
    draft_id = initial["id"]
    file_id = _add_active_file(client, draft_id)
    client.app.state.dingtalk_workflow = FakeTravelWorkflow()
    related = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )
    assert related.status_code == 200, related.text
    derived = related.json()["data"]["input"]
    assert (derived["companyValue"], derived["budgetCodeValue"]) == ("北京", "DEMO-001")
    assert derived["project"] == {"mode": "manual", "text": "示例项目"}
    assert derived["accountingSourceVerified"] is True
    spoofed = {**derived, "companyValue": "fake", "budgetCodeValue": "fake", "project": None}
    saved = client.put(
        f"/api/reimbursements/drafts/{draft_id}",
        json={"expectedRevision": 2, "input": spoofed},
        headers=headers,
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["data"]["input"] == derived
    path = f"/api/reimbursements/drafts/{draft_id}"
    stale = client.put(
        f"{path}/related-approvals",
        json={"expectedRevision": 2, "selections": []},
        headers=headers,
    )
    assert stale.status_code == 409, stale.text
    assert client.get(path).json()["data"]["input"]["trip"] == derived["trip"]
    cleared = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 3, "selections": []},
        headers=headers,
    )
    assert cleared.status_code == 200, cleared.text
    data = cleared.json()["data"]
    assert data["input"]["trip"] is None
    assert not data["input"].get("trips")
    assert data["input"]["editingState"]["includeSubsidy"] is False
    assert data["input"]["editingState"]["trip"]["startDate"] == derived["trip"]["startDate"]
    assert data["input"]["items"] == derived["items"]
    assert (data["input"]["companyValue"], data["input"]["budgetCodeValue"]) == ("", "")
    assert data["totals"]["subsidyTotal"] == "0.00"
    assert data["totals"]["totalAmount"] == data["totals"]["expenseTotal"]
    assert client.get(path).json()["data"]["input"] == data["input"]
    stale_subsidy = {
        **derived,
        "editingState": {**data["input"]["editingState"], "includeSubsidy": True},
        "items": [{**derived["items"][0], "description": "取消审批后补充的费用说明"}],
    }
    updated = client.put(
        path, json={"expectedRevision": data["revision"], "input": stale_subsidy}, headers=headers,
    )
    assert updated.status_code == 200, updated.text
    updated_data = updated.json()["data"]
    assert updated_data["input"] == {**data["input"], "items": stale_subsidy["items"]}
    assert updated_data["totals"] == data["totals"]
    assert client.get(path).json()["data"]["input"] == updated_data["input"]
    relinked = client.put(
        f"{path}/related-approvals",
        json={"expectedRevision": updated_data["revision"], "selections": [_selection()]},
        headers=headers,
    )
    assert relinked.status_code == 200, relinked.text
    assert relinked.json()["data"]["input"]["editingState"]["includeSubsidy"] is False
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementDraftFile, file_id) is not None


def test_related_request_rejects_duplicate_or_claimed_source_fields_before_network(
    client_factory,
    monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    monkeypatch.setattr(
        reimbursement_drafts,
        "require_submission_ready_catalog",
        lambda _database: catalog,
    )
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers).json()["data"]["id"]
    workflow = FakeTravelWorkflow()
    client.app.state.dingtalk_workflow = workflow

    duplicate = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection(), _selection()]},
        headers=headers,
    )
    claimed = _selection()
    claimed["processCode"] = "PROC-EVIL"
    malicious = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [claimed]},
        headers=headers,
    )
    assert duplicate.status_code == 422
    assert malicious.status_code == 422
    assert workflow.list_calls == []


def test_catalog_change_during_related_reverification_rolls_back_without_revision_change(
    client_factory,
    monkeypatch,
) -> None:
    original = _catalog_with_travel()
    changed = _catalog_with_travel()
    changed.config_version = 13
    changed.reimbursement.schema.fingerprint = "b" * 64
    calls = {"count": 0}

    def catalog_at_boundary(_database):
        calls["count"] += 1
        return original if calls["count"] <= 2 else changed

    monkeypatch.setattr(
        reimbursement_drafts,
        "require_submission_ready_catalog",
        catalog_at_boundary,
    )
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers).json()["data"]["id"]
    workflow = FakeTravelWorkflow()
    client.app.state.dingtalk_workflow = workflow

    response = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_TEMPLATE_CHANGED"
    with client.app.state.database_session_factory() as database:
        stored = database.get(ReimbursementDraft, draft_id)
        assert stored is not None
        assert stored.revision == 1
        assert stored.related_instance_ids_json == "[]"
        assert database.query(ReimbursementDraftRelatedApproval).count() == 0


def test_draft_expiring_during_related_reverification_is_not_updated(
    client_factory,
    monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    monkeypatch.setattr(
        reimbursement_drafts,
        "require_submission_ready_catalog",
        lambda _database: catalog,
    )
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers).json()["data"]["id"]

    class ExpiringWorkflow(FakeTravelWorkflow):
        async def list_process_instance_ids(self, **kwargs):
            with client.app.state.database_session_factory() as database:
                draft = database.get(ReimbursementDraft, draft_id)
                assert draft is not None
                draft.expires_at = utc_now() + timedelta(milliseconds=5)
                database.commit()
            await asyncio.sleep(0.02)
            return await super().list_process_instance_ids(**kwargs)

    client.app.state.dingtalk_workflow = ExpiringWorkflow()
    response = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_EXPIRED"
    with client.app.state.database_session_factory() as database:
        stored = database.get(ReimbursementDraft, draft_id)
        assert stored is not None
        assert stored.revision == 1
        assert stored.related_instance_ids_json == "[]"
        assert database.query(ReimbursementDraftRelatedApproval).count() == 0


@pytest.mark.asyncio
async def test_related_reverification_runs_without_an_open_database_transaction(
    client_factory,
    monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    monkeypatch.setattr(
        reimbursement_drafts,
        "require_submission_ready_catalog",
        lambda _database: catalog,
    )
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    draft_id = _create(client, {"X-CSRF-Token": login["csrfToken"]}).json()["data"]["id"]
    database = client.app.state.database_session_factory()
    actor = reimbursement_drafts.DraftActor(
        corp_id="corp-fixed",
        user_id="mock-user",
        department_id="100",
        department_name="测试部门",
    )

    class TransactionCheckingWorkflow(FakeTravelWorkflow):
        async def list_process_instance_ids(self, **kwargs):
            assert not database.in_transaction()
            return await super().list_process_instance_ids(**kwargs)

    try:
        result = await reimbursement_drafts.replace_related_approvals(
            database,
            TransactionCheckingWorkflow(),
            actor=actor,
            login=SessionIdentity.from_record(database.query(UserSession).one()),
            draft_id=draft_id,
            expected_revision=1,
            selections=[RelatedApprovalSelectionInput.model_validate(_selection())],
        )
    finally:
        database.close()

    assert result["revision"] == 2


@pytest.mark.asyncio
async def test_related_approval_accepts_another_department_without_changing_saved_attribute(
    client_factory,
    monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    monkeypatch.setattr(
        reimbursement_drafts,
        "require_submission_ready_catalog",
        lambda _database: catalog,
    )
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    draft_id = _create(
        client,
        {"X-CSRF-Token": login["csrfToken"]},
    ).json()["data"]["id"]
    database = client.app.state.database_session_factory()
    actor = reimbursement_drafts.DraftActor(
        corp_id="corp-fixed",
        user_id="mock-user",
        department_id="100",
        department_name="测试部门",
        available_department_ids=("100", "200"),
    )

    try:
        result = await reimbursement_drafts.replace_related_approvals(
                database,
                FakeTravelWorkflow(department_id="200"),
                actor=actor,
            login=SessionIdentity.from_record(database.query(UserSession).one()),
                draft_id=draft_id,
                expected_revision=1,
                selections=[RelatedApprovalSelectionInput.model_validate(_selection())],
            )
    finally:
        database.close()

    assert result["relatedApprovals"][0]["originatorDepartmentId"] == "200"
    assert result["department"]["id"] == "100"


@pytest.mark.asyncio
async def test_related_approval_allows_and_records_a_historical_department(
    client_factory,
    monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    monkeypatch.setattr(
        reimbursement_drafts,
        "require_submission_ready_catalog",
        lambda _database: catalog,
    )
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    draft_id = _create(
        client,
        {"X-CSRF-Token": login["csrfToken"]},
    ).json()["data"]["id"]
    database = client.app.state.database_session_factory()
    actor = reimbursement_drafts.DraftActor(
        corp_id="corp-fixed",
        user_id="mock-user",
        department_id="100",
        department_name="测试部门",
        available_department_ids=("100", "200"),
    )

    try:
        result = await reimbursement_drafts.replace_related_approvals(
            database,
            FakeTravelWorkflow(department_id="historical-department"),
            actor=actor,
            login=SessionIdentity.from_record(database.query(UserSession).one()),
            draft_id=draft_id,
            expected_revision=1,
            selections=[RelatedApprovalSelectionInput.model_validate(_selection())],
        )
    finally:
        database.close()

    assert result["relatedApprovals"][0]["originatorDepartmentId"] == (
        "historical-department"
    )


def test_review_requires_verified_approval_and_active_file_then_marks_ready(
    client_factory,
    monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers, {**_input(), "trip": None}).json()["data"]["id"]

    no_prerequisites = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": 1},
        headers=headers,
    )
    assert no_prerequisites.status_code == 409
    assert no_prerequisites.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"
    assert client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]["revision"] == 1

    client.app.state.dingtalk_workflow = FakeTravelWorkflow()
    related = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )
    assert related.status_code == 200, related.text

    still_missing_file = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": 2},
        headers=headers,
    )
    assert still_missing_file.status_code == 409
    assert still_missing_file.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"
    _add_active_file(client, draft_id)

    reviewed = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": 2},
        headers=headers,
    )
    assert reviewed.status_code == 200, reviewed.text
    assert reviewed.json()["data"]["status"] == "REVIEW_READY"
    assert reviewed.json()["data"]["revision"] == 3

    changed = reviewed.json()["data"]["input"]
    changed["items"][0]["amount"] = "50.00"
    edited = client.put(
        f"/api/reimbursements/drafts/{draft_id}",
        json={"expectedRevision": 3, "input": changed},
        headers=headers,
    )
    assert edited.status_code == 200, edited.text
    assert edited.json()["data"]["status"] == "DRAFT"
    assert edited.json()["data"]["revision"] == 4


@pytest.mark.parametrize(
    "terminal_status",
    [
        ReimbursementOcrStatus.COMPLETE.value,
        ReimbursementOcrStatus.FAILED.value,
    ],
)
def test_review_requires_an_exact_disposition_for_each_terminal_ocr_file(
    client_factory,
    monkeypatch,
    terminal_status: str,
) -> None:
    catalog = _catalog_with_travel()
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers, {**_input(), "trip": None}).json()["data"]["id"]
    client.app.state.dingtalk_workflow = FakeTravelWorkflow()
    related = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )
    assert related.status_code == 200, related.text
    file_id = _add_active_file(
        client,
        draft_id,
        ocr_status=terminal_status,
        record_disposition=False,
    )

    missing = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": 2},
        headers=headers,
    )
    assert missing.status_code == 409
    assert missing.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"

    dismissed = {**_input(), "trip": None}
    dismissed["dismissedOcrFileIds"] = [file_id]
    saved = client.put(
        f"/api/reimbursements/drafts/{draft_id}",
        json={"expectedRevision": 2, "input": dismissed},
        headers=headers,
    )
    assert saved.status_code == 200, saved.text

    reviewed = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": 3},
        headers=headers,
    )
    assert reviewed.status_code == 200, reviewed.text
    assert reviewed.json()["data"]["status"] == "REVIEW_READY"


def test_review_blocks_unrecognized_expense_source_but_not_plain_attachment(
    client_factory,
    monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers, {**_input(), "trip": None}).json()["data"]["id"]
    client.app.state.dingtalk_workflow = FakeTravelWorkflow()
    related = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )
    assert related.status_code == 200, related.text
    file_id = _add_active_file(
        client,
        draft_id,
        ocr_status=ReimbursementOcrStatus.NOT_REQUESTED.value,
        record_disposition=False,
    )

    unrecognized = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": 2},
        headers=headers,
    )
    assert unrecognized.status_code == 409
    assert unrecognized.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"

    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        assert file is not None
        file.processing_role = ReimbursementDraftFileRole.ATTACHMENT_ONLY.value
        database.commit()
    attachment_only = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": 2},
        headers=headers,
    )
    assert attachment_only.status_code == 200, attachment_only.text


def test_review_rejects_related_approval_with_disjoint_trip_dates(
    client_factory,
    monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_input = _input()
    trip = draft_input.pop("trip")
    draft_input["items"][0]["date"] = "2026-08-10"
    draft_input["items"][0]["displayDate"] = "2026-08-10"
    draft_id = _create(client, headers, draft_input).json()["data"]["id"]
    client.app.state.dingtalk_workflow = FakeTravelWorkflow(
        start_date="2026-08-10",
        end_date="2026-08-12",
    )
    related = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )
    assert related.status_code == 200, related.text
    revision = _save_trip_after_linking(client, headers, related, trip)
    _add_active_file(client, draft_id)

    reviewed = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": revision},
        headers=headers,
    )

    assert reviewed.status_code == 409
    assert reviewed.json()["error"]["code"] == "REIMBURSEMENT_TRAVEL_DATE_MISMATCH"


def test_review_requires_selected_approvals_to_cover_the_subsidy_period(
    client_factory,
    monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers, {**_input(), "trip": None}).json()["data"]["id"]
    client.app.state.dingtalk_workflow = FakeTravelWorkflow(
        start_date="2026-09-02",
        end_date="2026-09-03",
    )
    related = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )
    assert related.status_code == 200, related.text
    revision = _save_trip_after_linking(client, headers, related, _input()["trip"])
    _add_active_file(client, draft_id)

    reviewed = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": revision},
        headers=headers,
    )

    assert reviewed.status_code == 409
    assert reviewed.json()["error"]["code"] == "REIMBURSEMENT_TRAVEL_DATE_MISMATCH"
    assert "补助日期" in reviewed.json()["error"]["message"]


def test_related_approval_order_survives_grouped_window_lookup(client_factory, monkeypatch) -> None:
    catalog = _catalog_with_travel()
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    client.app.state.dingtalk_workflow = FakeTravelWorkflow(("A", "B", "C"))
    draft_id = _create(client, headers, _input()).json()["data"]["id"]
    base = f"/api/reimbursements/drafts/{draft_id}"
    second = dict(_selection("B"), queryWindow={"from": "2026-08-01", "to": "2026-08-22"})
    response = client.put(
        f"{base}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection("A"), second, _selection("C")]},
        headers=headers,
    )
    assert response.status_code == 200, response.text
    for result in (response, client.get(base)):
        rows = result.json()["data"]["relatedApprovals"]
        assert [row["processInstanceId"] for row in rows] == ["A", "B", "C"]


@pytest.mark.parametrize("failure", ["expired", "unmapped_company"])
def test_unverifiable_approvals_can_be_removed_individually(
    client_factory, monkeypatch, failure,
) -> None:
    catalog = _catalog_with_travel()
    _install_catalog(monkeypatch, catalog)
    today = date(2027, 7, 29)
    validate = travel_approvals.validate_live_query_window
    monkeypatch.setattr(
        travel_approvals, "validate_live_query_window", lambda w: validate(w, today=today)
    )
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    class Workflow(FakeTravelWorkflow):
        lose_mapping = False

        async def get_process_instance(self, instance_id):
            instance = await super().get_process_instance(instance_id)
            if not self.lose_mapping:
                return instance
            return replace(instance, form_values=tuple(
                replace(field, value="合成未映射公司")
                if field.component_id == "source-company" else field
                for field in instance.form_values
            ))

    workflow = Workflow(("A", "B"))
    client.app.state.dingtalk_workflow = workflow
    draft_id = _create(client, headers, {**_input(), "trip": None}).json()["data"]["id"]
    base = f"/api/reimbursements/drafts/{draft_id}"

    def save(revision, ids, *, modify_window=False):
        selections = [_selection(key) for key in ids]
        if modify_window:
            selections[0] = dict(
                selections[0], queryWindow={"from": "2026-07-28", "to": "2026-08-18"},
            )
        return client.put(
            f"{base}/related-approvals",
            json={"expectedRevision": revision, "selections": selections},
            headers=headers,
        )

    assert save(1, ["A", "B"]).status_code == 200
    if failure == "expired":
        today += timedelta(days=1)
    else:
        workflow.lose_mapping = True
    assert save(2, ["A", "B"]).status_code == 422
    assert save(2, ["B"], modify_window=True).status_code == 422
    assert save(2, ["C"]).status_code == (422 if failure == "expired" else 409)
    assert save(1, ["B"]).status_code == 409
    removed = save(2, ["B"])
    assert removed.status_code == 200, removed.text
    result = removed.json()["data"]
    assert [row["processInstanceId"] for row in result["relatedApprovals"]] == ["B"]
    assert result["input"]["accountingSourceVerified"] is False
    assert result["input"]["companyValue"]
    for action in ("excel-preview-ticket", "excel-preview", "review"):
        response = client.post(f"{base}/{action}", json={"expectedRevision": 3}, headers=headers)
        assert response.status_code == 409, action
        assert "重新确认关联出差审批" in response.json()["error"]["message"]
    cleared = save(3, [])
    assert cleared.status_code == 200
    assert cleared.json()["data"]["relatedApprovals"] == []
    assert client.get(base).json()["data"]["revision"] == 4


@pytest.mark.parametrize(("travel_type", "edits", "matched"), [
    ("境内市内项目出差（长/短期）", {
        "tripType": "same_city_project", "attendanceDates": ["2026-09-01"],
    }, True),
    ("境内商务出差", {"startTime": "13:00"}, True),
    ("境内商务出差", {"startTime": "13:00", "endDate": "2026-09-03"}, False),
])
def test_clearing_last_approval_preserves_legacy_subsidy_for_review(
    client_factory, monkeypatch, travel_type, edits, matched,
):
    catalog = _catalog_with_travel(travel_type=travel_type)
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    install_calendar(client)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    client.app.state.dingtalk_workflow = FakeTravelWorkflow(("A", "B"))
    data = _input()
    data["trip"].update(edits)
    draft_id = _create(client, headers, {**data, "trip": None}).json()["data"]["id"]
    base = f"/api/reimbursements/drafts/{draft_id}"

    def select(revision, *ids):
        response = client.put(f"{base}/related-approvals", headers=headers, json={
            "expectedRevision": revision, "selections": [_selection(key) for key in ids],
        })
        assert response.status_code == 200, response.text
        return response.json()["data"]

    linked = select(1, "A")
    saved = client.put(base, headers=headers, json={
        "expectedRevision": linked["revision"], "input": data,
    })
    assert saved.status_code == 200, saved.text
    cleared = select(saved.json()["data"]["revision"])
    state = cleared["input"]["editingState"]
    assert state["includeSubsidy"] is False
    assert state["legacySubsidyReviewRequired"] is True
    assert state["trip"].get("relatedApprovalId") == ("A" if matched else None)
    assert {key: state["trip"][key] for key in edits} == edits
    assert cleared["totals"]["subsidyTotal"] == "0.00"
    relinked = select(cleared["revision"], "B")
    assert relinked["input"]["editingState"] == state
    assert client.get(base).json()["data"]["input"]["editingState"] == state


@pytest.mark.parametrize("include_subsidy", [False, True])
def test_first_approval_marks_detached_legacy_subsidy_for_review(
    client_factory, monkeypatch, include_subsidy,
):
    _install_catalog(monkeypatch, _catalog_with_travel())
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    client.app.state.dingtalk_workflow = FakeTravelWorkflow(("B",))
    data = _input()
    trip = data["trip"]
    trip["startTime"] = "13:00"
    if not include_subsidy:
        data.pop("trip")
        data["editingState"] = {"includeSubsidy": False, "trip": trip}
    created = _create(client, headers, data)
    assert created.status_code == 201, created.text
    draft_id = created.json()["data"]["id"]
    result = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        headers=headers,
        json={"expectedRevision": 1, "selections": [_selection("B")]},
    )
    assert result.status_code == 200, result.text
    draft = result.json()["data"]
    state = draft["input"]["editingState"]
    assert state["legacySubsidyReviewRequired"] is True
    assert state["includeSubsidy"] is include_subsidy
    assert state["trip"].get("relatedApprovalId") is None
    assert state["trip"]["startTime"] == "13:00"
    assert draft["totals"]["subsidyTotal"] == "0.00"
    restored = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    assert restored["input"] == draft["input"]
    if include_subsidy:
        blocked = client.post(
            f"/api/reimbursements/drafts/{draft_id}/excel-preview-ticket",
            headers=headers, json={"expectedRevision": draft["revision"]},
        )
        assert blocked.status_code == 409, blocked.text
        assert "核对旧稿补助" in blocked.json()["error"]["message"]


def test_unlinked_city_attendance_cannot_be_previewed(client_factory, monkeypatch):
    catalog = _catalog_with_travel(travel_type="境内市内项目出差（长/短期）")
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    install_calendar(client)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    data = _input()
    data["items"] = []
    data["trip"].update(tripType="same_city_project", attendanceDates=["2026-09-01"])
    draft_id = _create(client, headers, data).json()["data"]["id"]
    base = f"/api/reimbursements/drafts/{draft_id}"
    for action in ("excel-preview-ticket", "excel-preview", "review"):
        response = client.post(f"{base}/{action}", json={"expectedRevision": 1}, headers=headers)
        assert response.status_code == 409, action
        assert response.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"


def test_ambiguous_legacy_city_attendance_requires_per_approval_review(client_factory, monkeypatch):
    catalog = _catalog_with_travel(travel_type="境内市内项目出差（长/短期）")
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    install_calendar(client)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    client.app.state.dingtalk_workflow = FakeTravelWorkflow(("A", "B"))
    data = _input()
    data["items"] = []
    data["trip"].update(tripType="same_city_project", attendanceDates=["2026-09-01"])
    draft_id = _create(client, headers, data).json()["data"]["id"]
    base = f"/api/reimbursements/drafts/{draft_id}"
    linked = client.put(
        f"{base}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection("A"), _selection("B")]},
        headers=headers,
    )
    assert linked.status_code == 200, linked.text
    original = linked.json()["data"]["input"]["editingState"]["trip"]
    assert original["attendanceDates"] == ["2026-09-01"]
    for action in ("excel-preview-ticket", "review"):
        response = client.post(f"{base}/{action}", json={"expectedRevision": 2}, headers=headers)
        assert response.status_code == 409, action
        assert response.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"
        assert "核对旧稿补助" in response.json()["error"]["message"]
    trip = data.pop("trip")
    data["trips"] = [
        dict(trip, relatedApprovalId="A"),
        dict(trip, relatedApprovalId="B", attendanceDates=[]),
    ]
    saved = client.put(base, headers=headers, json={"expectedRevision": 2, "input": data})
    assert saved.status_code == 200, saved.text
    reviewed = client.post(f"{base}/review", json={"expectedRevision": 3}, headers=headers)
    assert reviewed.status_code == 200, reviewed.text
    assert reviewed.json()["data"]["totals"]["subsidyTotal"] == "50.00"


def test_dynamic_approval_label_controls_subsidy_preview_and_review(client_factory, monkeypatch):
    catalog = _catalog_with_travel(travel_type="境内市外项目出差（长期）")
    profile = catalog.travel_profiles[0]
    source = FormOption("市外项目出差（短期）", "市外项目出差（长期）", "key")
    profile.travel_type_component_id = "source-type"
    profile.travel_type_mappings = {source.value: profile.travel_type_option}
    profile.schema.components = (
        SimpleNamespace(component_id="source-type", options=(source,)),
    )
    _install_catalog(monkeypatch, catalog)

    class Workflow(FakeTravelWorkflow):
        async def get_process_instance(self, instance_id):
            instance = await super().get_process_instance(instance_id)
            field = WorkflowFormValue(
                "source-type", "类别", "DDSelectField", source.label, None, None
            )
            return replace(instance, form_values=(*instance.form_values, field))

    async def fresh_catalog(*args, **kwargs):
        return catalog

    monkeypatch.setattr(file_routes, "load_fresh_submission_catalog", fresh_catalog)
    monkeypatch.setattr(
        reimbursement_preview, "require_submission_ready_catalog", lambda _: catalog
    )
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    client.app.state.dingtalk_workflow = Workflow()
    data = _input()
    data["trip"]["tripType"] = "short_term_project"
    data["items"] = []
    draft_id = _create(client, headers, {**data, "trip": None}).json()["data"]["id"]
    base = f"/api/reimbursements/drafts/{draft_id}"
    linked = client.put(
        f"{base}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )
    assert linked.status_code == 200, linked.text
    assert linked.json()["data"]["relatedApprovals"][0]["sourceTravelTypeValue"] == source.value
    revision = _save_trip_after_linking(client, headers, linked, data["trip"])
    for action in ("excel-preview", "review"):
        response = client.post(
            f"{base}/{action}", json={"expectedRevision": revision}, headers=headers,
        )
        assert response.status_code == 409
        assert response.json()["error"]["code"] == "REIMBURSEMENT_SUBSIDY_TRAVEL_TYPE_MISMATCH"
    data["trip"]["tripType"] = "long_term_project"
    saved = client.put(base, headers=headers, json={"expectedRevision": revision, "input": data})
    assert saved.status_code == 200, saved.text
    for action in ("excel-preview", "review"):
        response = client.post(
            f"{base}/{action}", json={"expectedRevision": revision + 1}, headers=headers,
        )
        assert response.status_code == 200, response.text
    assert response.json()["data"]["totals"]["subsidyTotal"] == "300.00"


def test_replaced_approval_blocks_stale_subsidy_in_preview_and_review(
    client_factory, monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    client.app.state.dingtalk_workflow = FakeTravelWorkflow(("travel-1", "travel-2"))

    async def fresh_catalog(*args, **kwargs):
        return catalog

    monkeypatch.setattr(file_routes, "load_fresh_submission_catalog", fresh_catalog)
    monkeypatch.setattr(
        reimbursement_preview, "require_submission_ready_catalog", lambda _: catalog,
    )
    data = _input()
    data["trips"] = [dict(data.pop("trip"), relatedApprovalId="travel-1")]
    data["items"] = []
    draft_id = _create(client, headers, data).json()["data"]["id"]
    base = f"/api/reimbursements/drafts/{draft_id}"
    for revision, approval in enumerate(("travel-1", "travel-2"), start=1):
        linked = client.put(
            f"{base}/related-approvals",
            json={"expectedRevision": revision, "selections": [_selection(approval)]},
            headers=headers,
        )
        assert linked.status_code == 200, linked.text
    for action in ("excel-preview", "excel-preview-ticket", "attachment-preview/bundle", "review"):
        response = client.post(f"{base}/{action}", json={"expectedRevision": 3}, headers=headers)
        assert response.status_code == 409, action
        assert response.json()["error"]["code"] == "REIMBURSEMENT_SUBSIDY_APPROVAL_MISMATCH"
    assert client.get(f"{base}/excel-preview?expectedRevision=3").status_code == 409
    assert client.get(base).json()["data"]["revision"] == 3
    data["trips"][0]["relatedApprovalId"] = "travel-2"
    saved = client.put(base, headers=headers, json={"expectedRevision": 3, "input": data})
    assert saved.status_code == 200, saved.text
    for action in ("excel-preview", "excel-preview-ticket", "review"):
        response = client.post(f"{base}/{action}", json={"expectedRevision": 4}, headers=headers)
        assert response.status_code == 200, action


def test_legacy_subsidy_cannot_bridge_an_unapproved_day(client_factory, monkeypatch) -> None:
    class SeparateDays(FakeTravelWorkflow):
        async def get_process_instance(self, instance_id: str):
            day = "2026-09-01" if instance_id == "travel-1" else "2026-09-03"
            return _travel_instance(instance_id, start_date=day, end_date=day)

    catalog = _catalog_with_travel()
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    data = _input()
    data["trip"]["endDate"] = "2026-09-03"
    draft_id = _create(client, headers, {**data, "trip": None}).json()["data"]["id"]
    client.app.state.dingtalk_workflow = SeparateDays(("travel-1", "travel-2"))
    base = f"/api/reimbursements/drafts/{draft_id}"
    linked = client.put(
        f"{base}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection(), _selection("travel-2")]},
        headers=headers,
    )
    assert linked.status_code == 200, linked.text
    revision = _save_trip_after_linking(client, headers, linked, data["trip"])
    _add_active_file(client, draft_id)
    for action in ("review", "excel-preview", "attachment-preview/bundle"):
        response = client.post(
            f"{base}/{action}", json={"expectedRevision": revision}, headers=headers,
        )
        assert response.status_code == 409, action
        assert response.json()["error"]["code"] == "REIMBURSEMENT_TRAVEL_DATE_MISMATCH"
    assert client.get(base).json()["data"]["status"] == "DRAFT"


@pytest.mark.parametrize(
    ("date", "error"),
    [
        ("2026-09-01", "REIMBURSEMENT_TRAVEL_DATE_MISMATCH"),
        (None, "REIMBURSEMENT_DRAFT_NOT_READY"),
    ],
)
def test_review_uses_expense_item_dates_when_the_draft_has_no_trip(
    client_factory,
    monkeypatch,
    date,
    error,
) -> None:
    catalog = _catalog_with_travel()
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_input = _input()
    draft_input["trip"] = None
    draft_input["items"][0].update(date=date, displayDate=date or "")
    draft_id = _create(client, headers, draft_input).json()["data"]["id"]
    client.app.state.dingtalk_workflow = FakeTravelWorkflow(
        start_date="2026-08-10",
        end_date="2026-08-12",
    )
    related = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )
    assert related.status_code == 200, related.text
    _add_active_file(client, draft_id)

    for action in ("excel-preview-ticket", "excel-preview", "attachment-preview/bundle", "review"):
        response = client.post(
            f"/api/reimbursements/drafts/{draft_id}/{action}",
            json={"expectedRevision": 2},
            headers=headers,
        )
        assert response.status_code == 409, action
        assert response.json()["error"]["code"] == error
    unchanged = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    assert unchanged["status"] == "DRAFT"
    assert unchanged["revision"] == 2


def test_review_recovers_stale_running_ocr_and_keeps_linked_material(
    client_factory,
    monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers, {**_input(), "trip": None}).json()["data"]["id"]
    client.app.state.dingtalk_workflow = FakeTravelWorkflow()
    related = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )
    assert related.status_code == 200, related.text
    file_id = _add_active_file(
        client,
        draft_id,
        ocr_status=ReimbursementOcrStatus.RUNNING.value,
        record_disposition=False,
    )
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        draft = database.get(ReimbursementDraft, draft_id)
        assert file is not None and draft is not None
        file.ocr_result_json = json.dumps({"operationId": "interrupted-operation"})
        file.updated_at = utc_now() - timedelta(
            seconds=client.app.state.settings.ocr_operation_timeout_seconds + 31
        )
        input_data = json.loads(draft.input_json)
        input_data["items"][0]["sourceFileId"] = file_id
        draft.input_json = json.dumps(
            input_data,
            ensure_ascii=False,
            separators=(",", ":"),
            sort_keys=True,
        )
        database.commit()

    reviewed = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": 2},
        headers=headers,
    )

    assert reviewed.status_code == 200, reviewed.text
    assert reviewed.json()["data"]["status"] == "REVIEW_READY"
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        assert file is not None
        assert file.ocr_status == ReimbursementOcrStatus.FAILED.value
        assert json.loads(file.ocr_result_json)["error"]["code"] == "OCR_INTERRUPTED"


def test_review_rejects_running_file_work_and_catalog_relation_drift_atomically(
    client_factory,
    monkeypatch,
) -> None:
    catalog = _catalog_with_travel()
    _install_catalog(monkeypatch, catalog)
    client = client_factory(auth_mock_enabled=True)
    login = mock_login(client)
    headers = {"X-CSRF-Token": login["csrfToken"]}
    draft_id = _create(client, headers, {**_input(), "trip": None}).json()["data"]["id"]
    client.app.state.dingtalk_workflow = FakeTravelWorkflow()
    related = client.put(
        f"/api/reimbursements/drafts/{draft_id}/related-approvals",
        json={"expectedRevision": 1, "selections": [_selection()]},
        headers=headers,
    )
    assert related.status_code == 200, related.text
    file_id = _add_active_file(
        client,
        draft_id,
        ocr_status=ReimbursementOcrStatus.RUNNING.value,
    )

    busy = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": 2},
        headers=headers,
    )
    assert busy.status_code == 409
    assert busy.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"

    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        relation = database.query(ReimbursementDraftRelatedApproval).one()
        assert file is not None
        file.ocr_status = ReimbursementOcrStatus.COMPLETE.value
        file.ocr_result_json = "{}"
        relation.catalog_config_version += 1
        database.commit()

    drifted = client.post(
        f"/api/reimbursements/drafts/{draft_id}/review",
        json={"expectedRevision": 2},
        headers=headers,
    )
    assert drifted.status_code == 409
    assert drifted.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_TEMPLATE_CHANGED"
    unchanged = client.get(f"/api/reimbursements/drafts/{draft_id}").json()["data"]
    assert unchanged["status"] == "DRAFT"
    assert unchanged["revision"] == 2


def test_new_current_requires_confirmation_and_revision_and_retires_old(
    client_factory, monkeypatch,
):
    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    first = _create(client, headers).json()["data"]
    blank = {"expectedRevision": 0, "input": {**_input(), "items": [], "trip": None}}
    assert client.post("/api/reimbursements/drafts", json=blank, headers=headers).status_code == 409
    stale = {
        **blank, "replacesDraftId": first["id"], "replacesDraftRevision": first["revision"] + 1,
    }
    assert client.post("/api/reimbursements/drafts", json=stale, headers=headers).status_code == 409
    replacement = client.post("/api/reimbursements/drafts", json={
        **stale, "replacesDraftRevision": first["revision"],
    }, headers=headers)
    assert replacement.status_code == 201, replacement.text
    current = replacement.json()["data"]
    assert current["id"] != first["id"] and current["input"]["items"] == []
    workspace = client.get("/api/reimbursements/workspace").json()["data"]
    assert workspace["items"][0]["id"] == current["id"]
    rejected = client.put(f"/api/reimbursements/drafts/{first['id']}", json={
        "expectedRevision": first["revision"], "input": _input(),
    }, headers=headers)
    assert rejected.status_code == 409
    assert rejected.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_REPLACED"
    repeated = client.post("/api/reimbursements/drafts", json={
        **stale, "replacesDraftRevision": first["revision"],
    }, headers=headers)
    assert repeated.status_code == 409
    assert client.get("/api/reimbursements/workspace").json()["data"]["total"] == 1
