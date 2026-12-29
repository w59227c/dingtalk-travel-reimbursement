from __future__ import annotations

import asyncio
from dataclasses import replace
from threading import Event

import pytest
from sqlalchemy import event

from app.core.errors import ApiError
from app.integrations.dingtalk.workflow import (
    TEMPLATE_DIRECTORY_LIMIT_ERROR,
    WorkflowInstanceIdPage,
    WorkflowTemplateDirectoryInterrupted,
    WorkflowVisibleTemplate,
    template_directory_limit_error,
)
from app.models.setting import Setting
from app.services.application_settings import _admin_department_key
from app.services.dingtalk import DepartmentIdentity, DingTalkIdentity
from app.services.oa.general_approval_browser import GeneralApprovalBrowser
from app.services.oa.general_approval_query_policy import (
    _key,
    get_general_approval_query_policy,
)
from app.services.oa.general_approvals import verify_general_approvals
from tests.conftest import mock_login
from tests.oa.test_general_approval_browser import BudgetWorkflow, scan
from tests.oa.test_general_approvals import search_options


@pytest.fixture
def admin(client_factory):
    client = client_factory(
        auth_mock_enabled=True, auth_mock_user_id="synthetic-employee",
        admin_user_ids="synthetic-employee",
    )
    login = mock_login(client)
    client.headers["X-CSRF-Token"] = login["csrfToken"]
    client.app.state.dingtalk_workflow = BudgetWorkflow()
    return client


def read_policy(client):
    response = client.get("/api/admin/general-approval-query-policy")
    assert response.status_code == 200, response.text
    return response.json()["data"]


def save_policy(client, codes, revision=None):
    return client.put("/api/admin/general-approval-query-policy", json={
        "excludedProcessCodes": codes,
        "expectedRevision": revision or read_policy(client)["revision"],
    })


def test_admin_reads_entire_directory_without_employee_instance_scans(admin):
    policy = read_policy(admin)
    assert policy["valid"] is True
    assert policy["excludedTemplates"] == []
    workflow = admin.app.state.dingtalk_workflow
    assert workflow.directory_reads == 0
    path = "/api/admin/general-approval-query-templates"
    invalid = admin.post(path, headers={"X-CSRF-Token": "synthetic-invalid"})
    assert invalid.status_code == 403
    assert workflow.directory_reads == 0
    response = admin.post(path)
    assert response.status_code == 200
    assert len(response.json()["data"]["items"]) == 47
    assert response.json()["data"]["complete"] is True
    assert workflow.directory_reads == 1
    assert workflow.list_queries == []
    assert workflow.detail_reads == 0


def test_admin_reopens_cached_directory_and_refreshes_without_weakening_save_validation(admin):
    path = "/api/admin/general-approval-query-templates"
    workflow = admin.app.state.dingtalk_workflow
    first = admin.post(path)
    assert first.status_code == 200
    assert first.headers["cache-control"] == "no-store"
    original = first.json()["data"]
    assert workflow.directory_reads == 1

    templates = workflow.templates
    workflow.templates = (*templates[1:], WorkflowVisibleTemplate("PROC-NEW", "合成新模板"))
    admin.headers["X-CSRF-Token"] = mock_login(admin)["csrfToken"]
    assert admin.post(path).json()["data"] == original
    assert workflow.directory_reads == 1

    admin.headers["X-CSRF-Token"] = mock_login(admin)["csrfToken"]
    rejected = save_policy(admin, ["PROC-00"])
    assert rejected.status_code == 422
    assert rejected.json()["error"]["code"] == "GENERAL_APPROVAL_QUERY_TEMPLATE_UNAVAILABLE"
    assert workflow.directory_reads == 2
    assert admin.post(path).json()["data"] == original

    refreshed = admin.post(path, params={"refresh": "true"}).json()["data"]
    assert refreshed["complete"] is True
    assert refreshed["items"][-1] == {"processCode": "PROC-NEW", "name": "合成新模板"}
    assert workflow.directory_reads == 3

    async def partial():
        return templates[:1], False

    workflow.list_enterprise_templates = partial
    failure = admin.post(path, params={"refresh": "true"}).json()["data"]
    assert failure["complete"] is False
    logs = admin.post("/api/admin/diagnostics/request-logs/list", json={
        "category": "settings", "outcome": "abnormal",
    }).json()["data"]["items"]
    record, = [entry for entry in logs if entry["requestId"] == failure["requestId"]]
    assert record["status"] == 200
    assert record["outcome"] == "warning"
    assert record["incompleteReasons"] == ["directory"]
    assert admin.post(path).json()["data"] == refreshed


@pytest.mark.parametrize("method,path", [
    ("GET", "/api/admin/general-approval-query-policy"),
    ("POST", "/api/admin/general-approval-query-templates"),
])
def test_settings_require_admin_and_authenticated_session(client_factory, method, path):
    client = client_factory(auth_mock_enabled=True)
    assert client.request(method, path).status_code == 401
    login = mock_login(client)
    client.headers["X-CSRF-Token"] = login["csrfToken"]
    assert client.request(method, path).status_code == 403
    response = client.put("/api/admin/general-approval-query-policy", json={
        "excludedProcessCodes": [], "expectedRevision": "a" * 64,
    }, headers={"X-CSRF-Token": login["csrfToken"]})
    assert response.status_code == 403


def test_save_requires_csrf_and_validates_codes_from_real_directory(admin):
    revision = read_policy(admin)["revision"]
    del admin.headers["X-CSRF-Token"]
    assert save_policy(admin, ["PROC-00"], revision).status_code == 403
    admin.headers["X-CSRF-Token"] = mock_login(admin)["csrfToken"]
    for codes in (["PROC-unknown"], ["PROC-00", "PROC-00"], ["../unsafe"]):
        response = save_policy(admin, codes, revision)
        assert response.status_code == 422
    assert read_policy(admin)["excludedTemplates"] == []


def test_exclusions_survive_new_sessions_and_do_not_become_a_fixed_allowlist(admin):
    workflow = admin.app.state.dingtalk_workflow
    assert save_policy(admin, ["PROC-00"]).status_code == 200
    admin.headers["X-CSRF-Token"] = mock_login(admin)["csrfToken"]
    workflow.templates = (
        replace(workflow.templates[0], name="合成新名称"), *workflow.templates[1:],
        WorkflowVisibleTemplate("PROC-47", "后来新增的模板"),
    )
    page = admin.get("/api/oa/general-approvals").json()["data"]
    visible = {item["processCode"] for item in page["templates"]}
    assert "PROC-00" not in visible
    assert "PROC-47" in visible
    assert len(visible) == 47
    assert page["queryPolicy"]["restricted"] is True
    assert not workflow.list_queries
    response = admin.get("/api/oa/general-approvals", params={"processCode": "PROC-47"})
    assert response.status_code == 200, response.text
    assert {query["process_code"] for query in workflow.list_queries} == {"PROC-47"}
    assert read_policy(admin)["excludedTemplates"][0]["processCode"] == "PROC-00"
    rejected = admin.get("/api/oa/general-approvals", params={"processCode": "PROC-00"})
    assert rejected.status_code == 422
    assert rejected.json()["error"]["code"] == "GENERAL_APPROVAL_TEMPLATE_EXCLUDED"


@pytest.mark.parametrize("days", [1, 30])
def test_skip_calls_before_upstream_and_all_excluded_is_a_scoped_empty_result(admin, days):
    class EmptyWorkflow(BudgetWorkflow):
        async def list_process_instance_ids(self, **query):
            self.list_queries.append(query)
            return WorkflowInstanceIdPage((), None)

    workflow = EmptyWorkflow()
    admin.app.state.dingtalk_workflow = workflow
    excluded = [item.process_code for item in workflow.templates[10:]]
    assert save_policy(admin, excluded).status_code == 200
    cursor = None
    while True:
        response = admin.get("/api/oa/general-approvals", params={
            "days": days, "processCode": "PROC-00", **({"cursor": cursor} if cursor else {}),
        })
        assert response.status_code == 200, response.text
        page = response.json()["data"]
        cursor = page.get("nextCursor")
        if not cursor:
            assert page["complete"] is True
            break
    assert len(workflow.list_queries) == 1
    assert workflow.detail_reads == 0
    assert save_policy(admin, [item.process_code for item in workflow.templates]).status_code == 200
    workflow.list_queries.clear()
    page = admin.get("/api/oa/general-approvals").json()["data"]
    assert page["complete"] is True
    assert page["items"] == page["templates"] == []
    assert page["queryPolicy"]["restricted"] is True
    assert page["queryPolicy"]["excludedTemplateCount"] == 47
    assert workflow.list_queries == []


def test_removing_exclusions_works_when_directory_is_incomplete_and_retains_missing_codes(admin):
    workflow = admin.app.state.dingtalk_workflow
    saved = save_policy(admin, ["PROC-00", "PROC-01"]).json()["data"]
    workflow.templates = workflow.templates[2:]
    response = admin.post("/api/admin/general-approval-query-templates")
    assert response.status_code == 200
    assert len(read_policy(admin)["excludedTemplates"]) == 2
    before = workflow.directory_reads
    workflow.list_enterprise_templates = lambda: pytest.fail("removing exclusions must be local")
    result = save_policy(admin, ["PROC-00"], saved["revision"])
    assert result.status_code == 200
    assert result.json()["data"]["excludedTemplates"][0]["processCode"] == "PROC-00"
    assert save_policy(admin, []).status_code == 200
    assert workflow.directory_reads == before


def test_directory_cache_and_policy_writes_allow_event_loop_progress(admin):
    loop = admin.portal.call(asyncio.get_running_loop)
    progress = []

    def before_write(_conn, _cursor, statement, *_args):
        if statement.startswith("INSERT INTO settings "):
            completed = Event()
            loop.call_soon_threadsafe(completed.set)
            progress.append(completed.wait(timeout=2))

    engine = admin.app.state.database_engine
    event.listen(engine, "before_cursor_execute", before_write)
    try:
        assert admin.post("/api/admin/general-approval-query-templates").status_code == 200
        assert save_policy(admin, ["PROC-00"]).status_code == 200
    finally:
        event.remove(engine, "before_cursor_execute", before_write)
    assert progress == [True, True]


def test_setting_revision_prevents_overwriting_and_repeated_save_is_idempotent(admin):
    original = read_policy(admin)
    first = save_policy(admin, ["PROC-00"], original["revision"])
    assert first.status_code == 200
    assert save_policy(admin, ["PROC-01"], original["revision"]).status_code == 409
    assert save_policy(admin, ["PROC-00"], original["revision"]).json() == first.json()


def test_scope_is_enterprise_and_application_and_setting_can_be_restored_if_corrupt(admin):
    assert save_policy(admin, ["PROC-00"]).status_code == 200
    factory = admin.app.state.database_session_factory
    with factory() as database:
        other_corp = get_general_approval_query_policy(database, "other-corp", "client-id")
        other_app = get_general_approval_query_policy(database, "corp-fixed", "other-app")
        assert other_corp.excluded_codes == other_app.excluded_codes == ()
        row = database.get(Setting, _key("corp-fixed", "client-id"))
        row.value = "invalid json"
        database.commit()
    broken = read_policy(admin)
    assert broken["valid"] is False
    assert admin.get("/api/oa/general-approvals").status_code == 503
    assert save_policy(admin, [], broken["revision"]).status_code == 200
    assert read_policy(admin)["valid"] is True


@pytest.mark.asyncio
async def test_running_scan_pins_its_policy_and_next_scan_uses_new_exclusions():
    workflow = BudgetWorkflow()
    browser = GeneralApprovalBrowser()
    options = {**search_options(), "process_code": "PROC-00"}
    first = await browser.find(workflow, **options, policy_revision="first")
    assert "nextCursor" in first
    second = await browser.find(
        workflow, **options, cursor=first["nextCursor"],
        excluded_codes=("PROC-00",), policy_revision="second",
    )
    assert second["complete"] is True
    assert second["queryPolicy"]["revision"] == "first"
    assert {row["processCode"] for row in second["items"]} == {"PROC-00"}
    workflow.list_queries.clear()
    current = await scan(
        browser, workflow, {
            **options, "process_code": "PROC-01",
            "excluded_codes": ("PROC-00",), "policy_revision": "second",
        },
    )
    assert all(page["queryPolicy"]["revision"] == "second" for page in current)
    assert {q["process_code"] for q in workflow.list_queries} == {"PROC-01"}
    # A new search rejects the newly excluded code before calling upstream lists.
    with pytest.raises(ApiError) as error:
        await browser.find(
            workflow, **options, excluded_codes=("PROC-00",), policy_revision="second",
        )
    assert error.value.code == "GENERAL_APPROVAL_TEMPLATE_EXCLUDED"
    assert {q["process_code"] for q in workflow.list_queries} == {"PROC-01"}
    # Excluding discovery never blocks the normal live association verifier.
    before = workflow.detail_reads
    await verify_general_approvals(
        workflow, user_id=options["user_id"], instance_ids=["synthetic-0"],
    )
    assert workflow.detail_reads == before + 1


@pytest.mark.parametrize("write", [False, True])
def test_admin_access_is_rechecked_after_remote_directory_read(admin, write):
    workflow = admin.app.state.dingtalk_workflow
    revision = read_policy(admin)["revision"]

    async def revoke():
        admin.app.state.settings.admin_user_ids = ""
        return workflow.templates, True

    workflow.list_enterprise_templates = revoke
    response = save_policy(admin, ["PROC-00"], revision) if write else admin.post(
        "/api/admin/general-approval-query-templates",
    )
    assert response.status_code == 403


@pytest.mark.parametrize("write", [False, True])
def test_remote_directory_read_rechecks_fresh_department_admin_membership(
    client_factory, monkeypatch, write,
):
    client = client_factory(auth_mock_enabled=True, auth_mock_user_id="synthetic-employee")
    app = client.app
    client.headers["X-CSRF-Token"] = mock_login(client)["csrfToken"]
    with app.state.database_session_factory() as database:
        database.add(Setting(
            key=_admin_department_key(app.state.settings.dingtalk_corp_id), value='["2"]',
        ))
        database.commit()

    workflow = BudgetWorkflow()
    app.state.dingtalk_workflow = workflow
    department = "2"
    directory_reads = []

    async def read_user(user_id):
        directory_reads.append(department)
        return {"userid": user_id}

    async def employee_identity(user_id, _user):
        return DingTalkIdentity(
            user_id, f"mock-union-id:{user_id}", "合成用户",
            (DepartmentIdentity(department, "合成部门"),),
        )

    async def read_templates():
        nonlocal department
        department = "3"
        return workflow.templates, True

    service = app.state.dingtalk_service
    monkeypatch.setattr(service, "_get_user", read_user)
    monkeypatch.setattr(service, "_identity_from_user", employee_identity)
    monkeypatch.setattr(workflow, "list_enterprise_templates", read_templates)
    original = read_policy(client)
    directory_reads.clear()

    response = save_policy(client, ["PROC-00"], original["revision"]) if write else client.post(
        "/api/admin/general-approval-query-templates",
    )

    assert response.status_code == 403, response.text
    assert response.json()["error"]["code"] == "FORBIDDEN"
    assert "data" not in response.json()
    assert directory_reads == (["2", "3"] if write else ["3"])
    with app.state.database_session_factory() as database:
        assert get_general_approval_query_policy(
            database, app.state.settings.dingtalk_corp_id, app.state.settings.dingtalk_client_id,
        ).as_dict() == original


def test_partial_directory_prevents_adding_exclusions_without_overwriting_saved_policy(admin):
    workflow = admin.app.state.dingtalk_workflow

    async def partial():
        return workflow.templates[:1], False

    workflow.list_enterprise_templates = partial
    response = save_policy(admin, ["PROC-00"])
    assert response.status_code == 503
    assert read_policy(admin)["excludedTemplates"] == []


def test_capped_admin_directory_reports_limit_and_allows_removing_existing_exclusions(admin):
    saved = save_policy(admin, ["PROC-00"])
    assert saved.status_code == 200
    workflow = admin.app.state.dingtalk_workflow

    async def capped():
        raise WorkflowTemplateDirectoryInterrupted(
            workflow.templates[:2], template_directory_limit_error(),
        )

    workflow.list_enterprise_templates = capped
    response = admin.post("/api/admin/general-approval-query-templates")
    assert response.status_code == 200
    data = response.json()["data"]
    assert data["limitReached"] is True
    assert data["complete"] is False
    assert data["requestId"] == response.headers["x-request-id"]
    assert [item["processCode"] for item in data["items"]] == ["PROC-00", "PROC-01"]
    rejected = save_policy(admin, ["PROC-00", "PROC-01"])
    assert rejected.status_code == 503
    assert rejected.json()["error"]["code"] == TEMPLATE_DIRECTORY_LIMIT_ERROR
    assert save_policy(admin, []).status_code == 200
