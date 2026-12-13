from __future__ import annotations

import asyncio
import json
from time import monotonic, sleep

import httpx
import pytest

from app.models.setting import Setting
from app.services.department_directory import _key
from app.services.dingtalk import DepartmentIdentity
from tests.conftest import mock_login

DIRECTORY = "/api/admin/directory/departments"
LOGS = "/api/admin/diagnostics/request-logs"


def _get(client):
    response = client.get(DIRECTORY)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    return response.json()["data"]


def _done(client):
    deadline = monotonic() + 3
    while (status := _get(client))["syncing"] and monotonic() < deadline:
        sleep(0.01)
    assert not status["syncing"]
    return status


def test_directory_sync_is_shared_and_keeps_last_complete_tree(client_factory):
    hierarchy = {1: [(11, "合成人事部"), (12, "合成采购部")], 11: [(111, "合成行政组")]}
    calls: list[int] = []
    block = asyncio.Event()
    rejected_parent: int | None = None

    async def upstream(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/token"):
            return httpx.Response(200, json={"access_token": "synthetic-token", "expires_in": 7200})
        assert request.url.path == "/topapi/v2/department/listsub"
        parent = json.loads(request.content)["dept_id"]
        calls.append(parent)
        if parent == 1:
            await block.wait()
        if parent == rejected_parent:
            return httpx.Response(200, json={"errcode": 60003})
        return httpx.Response(
            200,
            json={
                "errcode": 0,
                "result": [
                    {"dept_id": dept_id, "name": name}
                    for dept_id, name in hierarchy.get(parent, [])
                ],
            },
        )

    def sync(client, session, *, automatic=False):
        response = client.post(
            f"{DIRECTORY}/sync",
            json={"onlyIfMissing": automatic},
            headers={
                "X-CSRF-Token": session["csrfToken"],
                "X-Request-ID": "synthetic-department-directory",
            },
        )
        result = response.json()["data"]
        assert response.status_code == (202 if result["syncing"] else 200), response.text
        return result

    service = httpx.MockTransport(upstream)
    admin = client_factory(transport=service, auth_mock_enabled=True, admin_user_ids="mock-user")
    another = client_factory(transport=service, auth_mock_enabled=True, admin_user_ids="mock-user")
    other_company = client_factory(
        transport=service,
        auth_mock_enabled=True,
        admin_user_ids="mock-user",
        dingtalk_corp_id="synthetic-other-company",
    )
    session = mock_login(admin)
    same_company_session = mock_login(another)
    mock_login(other_company)
    assert _get(admin)["items"] is None
    assert calls == []
    assert admin.post(f"{DIRECTORY}/sync", json={}).status_code == 403
    assert sync(admin, session, automatic=True)["syncing"]
    assert _get(another)["syncing"]
    assert sync(another, same_company_session)["syncing"]
    assert _get(other_company)["items"] is None
    assert not _get(other_company)["syncing"]
    admin.portal.call(block.set)
    before = _done(another)
    assert before["items"] == [
        {"id": "11", "name": "合成人事部", "parentId": "1"},
        {"id": "12", "name": "合成采购部", "parentId": "1"},
        {"id": "111", "name": "合成行政组", "parentId": "11"},
    ]
    assert sorted(calls) == [1, 11, 12, 111]
    assert sync(another, same_company_session, automatic=True) == before
    labels = admin.get("/api/admin/directory/labels", params={"kind": "department", "ids": "111"})
    assert labels.json()["data"]["items"] == [{"id": "111", "name": "合成行政组"}]
    assert sorted(calls) == [1, 11, 12, 111]

    hierarchy[1] = [(11, "合成人事部新名"), (13, "合成财务部")]
    rejected_parent = 13
    assert sync(admin, session)["items"] == before["items"]
    failed = _done(another)
    assert failed["items"] == before["items"]
    assert failed["version"] == before["version"]
    assert failed["error"] and failed["requestId"] == "synthetic-department-directory"

    rejected_parent = None
    assert sync(admin, session)["syncing"]
    after = _done(another)
    assert after["version"] != before["version"]
    assert after["items"][0]["name"] == "合成人事部新名"
    assert {row["id"] for row in after["items"]} == {"11", "13", "111"}
    assert after["error"] is None


def test_non_admin_cannot_read_or_start_directory_sync(client_factory):
    client = client_factory(auth_mock_enabled=True)
    assert client.get(DIRECTORY).status_code == 401
    assert client.post(f"{DIRECTORY}/sync", json={}).status_code == 401
    session = mock_login(client)
    assert client.get(DIRECTORY).status_code == 403
    assert (
        client.post(
            f"{DIRECTORY}/sync",
            json={},
            headers={"X-CSRF-Token": session["csrfToken"]},
        ).status_code
        == 403
    )


@pytest.mark.parametrize("invalid", [
    "unreadable-json",
    '{"items":[{"id":"11"}],"version":"old","sync":null,"error":null,"requestId":null}',
])
def test_invalid_department_snapshot_can_be_replaced(client_factory, monkeypatch, invalid):
    admin = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    session = mock_login(admin)
    state = admin.app.state
    with state.database_session_factory() as database:
        database.add(Setting(key=_key(state.settings.dingtalk_corp_id), value=invalid))
        database.commit()

    async def children(parent_id):
        return (DepartmentIdentity("11", "合成部门"),) if parent_id == 1 else ()

    monkeypatch.setattr(state.dingtalk_service, "list_child_departments", children)
    assert _get(admin)["items"] is None
    assert admin.get("/api/admin/directory/labels", params={
        "kind": "department", "ids": "11",
    }).json()["data"]["items"] == []
    response = admin.post(
        f"{DIRECTORY}/sync", json={"onlyIfMissing": True},
        headers={"X-CSRF-Token": session["csrfToken"]},
    )
    assert response.status_code == 202, response.text
    assert _done(admin)["items"] == [{"id": "11", "name": "合成部门", "parentId": "1"}]


def test_local_directory_failure_is_queryable_under_sync_request_id(client_factory, monkeypatch):
    admin = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    admin.headers["X-CSRF-Token"] = mock_login(admin)["csrfToken"]
    request_id = "synthetic-directory-repeated-child"

    async def children(_parent_id):
        return (DepartmentIdentity("11", "合成部门"),)

    monkeypatch.setattr(admin.app.state.dingtalk_service, "list_child_departments", children)
    response = admin.post(f"{DIRECTORY}/sync", json={}, headers={"X-Request-ID": request_id})
    assert response.status_code == 202
    assert _done(admin)["requestId"] == request_id

    listed = admin.post(f"{LOGS}/list", json={
        "category": "settings", "outcome": "abnormal", "employeeId": "mock-user",
    }).json()["data"]["items"]
    summary, = [item for item in listed if item["requestId"] == request_id]
    assert summary["outcome"] == "failure"
    assert summary["errorCode"] == "DIRECTORY_TREE_INVALID"

    trace = admin.post(f"{LOGS}/search", json={"requestId": request_id}).json()["data"]
    assert trace["latest"]["errorCode"] == "DIRECTORY_TREE_INVALID"
    assert trace["latest"]["kind"] == "directory"
    assert any(event.get("status") == 202 for event in trace["events"])
