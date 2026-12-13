from __future__ import annotations

import asyncio
import threading

import httpx
import pytest
from sqlalchemy import event

from app.integrations.dingtalk.workflow import WorkflowInstanceIdPage
from tests.conftest import mock_login
from tests.helpers.general_oa import (
    PURCHASE_INSTANCE,
    GeneralWorkflow,
    configure_profiles,
    seed_legacy_general_approval_ids,
)
from tests.reimbursement.test_reimbursement_drafts import _input, _install_catalog


def _employee_sessions(client, count):
    sessions = []
    for index in range(count):
        client.cookies.clear()
        client.app.state.settings.auth_mock_user_id = f"employee-{index}"
        mock_login(client)
        sessions.append(dict(client.cookies))
    return sessions


async def _read(app, path, cookies):
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
        base_url="http://testserver", cookies=cookies,
    ) as employee:
        response = await employee.get(path)
        return response.status_code


async def test_general_approvals_discard_results_after_logout(client_factory, monkeypatch):
    client = client_factory(auth_mock_enabled=True)
    session = mock_login(client)
    workflow = GeneralWorkflow()
    await configure_profiles(client.app, workflow)
    list_visible = workflow.list_visible_templates

    async def logout(user_id):
        templates = await list_visible(user_id)
        response = await asyncio.to_thread(
            client.post, "/api/auth/logout", headers={"X-CSRF-Token": session["csrfToken"]}
        )
        assert response.status_code == 200
        return templates

    monkeypatch.setattr(workflow, "list_visible_templates", logout)
    assert await _read(client.app, "/api/oa/general-approvals", dict(client.cookies)) == 401


@pytest.mark.parametrize("kind", ["travel", "general", "legacy"])
async def test_approval_results_revalidate_off_event_loop_when_pool_is_full(
    client_factory, monkeypatch, kind,
):
    client = client_factory(auth_mock_enabled=True)
    app = client.app
    # More simultaneous responses than the default 5 + 10 connections.
    responses = asyncio.Barrier(16)

    class Workflow(GeneralWorkflow):
        async def list_visible_templates(self, user_id):
            await responses.wait()
            return (), True

        async def list_process_instance_ids(self, **kwargs):
            await responses.wait()
            return WorkflowInstanceIdPage((), None)

        async def get_process_instance_summary(self, instance_id):
            result = await super().get_process_instance_summary(instance_id)
            await responses.wait()
            return result

    await configure_profiles(app, Workflow())
    if kind == "legacy":
        headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
        draft = seed_legacy_general_approval_ids(client, headers, [PURCHASE_INSTANCE])
        path = f"/api/reimbursements/drafts/{draft['id']}/general-approvals"
        sessions = [dict(client.cookies)] * responses.parties
    else:
        sessions = _employee_sessions(client, responses.parties)
        path = f"/api/oa/{kind}-approvals"
    engine = app.state.database_engine
    monkeypatch.setattr(engine.pool, "_timeout", 1)
    checkout_threads = set()

    def record_thread(*_args):
        checkout_threads.add(threading.get_ident())

    event.listen(engine, "checkout", record_thread)
    try:
        async with asyncio.timeout(10):
            statuses = await asyncio.gather(*(_read(app, path, session) for session in sessions))
    finally:
        event.remove(engine, "checkout", record_thread)
    assert statuses == [200] * len(sessions)
    assert checkout_threads and threading.get_ident() not in checkout_threads


@pytest.mark.parametrize("route", ["workspace", "submission-history"])
async def test_simultaneous_reads_release_connections_between_auth_and_handler(
    client_factory, monkeypatch, route,
):
    client = client_factory(auth_mock_enabled=True)
    app = client.app
    # 15 pool slots and 40 worker threads. A dependency holding a slot until
    # its handler can run will leave all 40 workers waiting for the same slots.
    sessions = _employee_sessions(client, 55)
    monkeypatch.setattr(app.state.database_engine.pool, "_timeout", 1)
    statuses = await asyncio.gather(*(
        _read(app, f"/api/reimbursements/{route}", session) for session in sessions
    ))
    assert statuses == [200] * len(sessions)


@pytest.mark.parametrize("operation", ["save", "totals"])
async def test_synchronous_expense_requests_do_not_hold_login_connections_while_queued(
    client_factory, monkeypatch, operation,
):
    client = client_factory(auth_mock_enabled=True)
    _install_catalog(monkeypatch)
    sessions = []
    for index in range(55):
        client.cookies.clear()
        client.app.state.settings.auth_mock_user_id = f"employee-{index}"
        headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
        path = "/api/calculate/totals"
        if operation == "save":
            created = client.post(
                "/api/reimbursements/drafts", headers=headers,
                json={"expectedRevision": 0, "input": _input()},
            )
            assert created.status_code == 201
            path = f"/api/reimbursements/drafts/{created.json()['data']['id']}"
        sessions.append((dict(client.cookies), headers, path))

    async def send(cookies, headers, path):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=client.app, raise_app_exceptions=False),
            base_url="http://testserver", cookies=cookies, headers=headers,
        ) as employee:
            if operation == "save":
                response = await employee.put(path, json={"expectedRevision": 1, "input": _input()})
            else:
                response = await employee.post(path, json={"items": [], "trip": _input()["trip"]})
            return response.status_code

    monkeypatch.setattr(client.app.state.database_engine.pool, "_timeout", 1)
    statuses = await asyncio.gather(*(send(*session) for session in sessions))
    assert statuses == [200] * len(sessions)
