from __future__ import annotations

import asyncio
import io
import json
import logging
import threading
from dataclasses import replace
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import event

from app.core.errors import ApiError
from app.core.logging import JsonFormatter
from app.integrations.dingtalk.client import DingTalkOpenAPIClient
from app.integrations.dingtalk.workflow import DingTalkWorkflowClient
from app.models.oa_template_profile import OaTemplateProfile, utc_now
from app.models.reimbursement import ReimbursementKind
from app.services.oa.oa_template_profiles import load_fresh_submission_catalog
from app.services.reimbursement import reimbursement_options_reader
from app.services.reimbursement.general_reimbursement import refresh_general_catalog
from tests.conftest import mock_login
from tests.helpers.general_oa import (
    GeneralWorkflow,
    configure_profiles,
)
from tests.helpers.oa import TRAVEL_PROCESS_CODE


@pytest.mark.parametrize("kind", ["travel", "general"])
async def test_options_reject_logout_during_remote_refresh(client_factory, monkeypatch, kind):
    client = client_factory(auth_mock_enabled=True)
    session = mock_login(client)
    workflow = GeneralWorkflow()
    await configure_profiles(client.app, workflow)
    get_schema = workflow.get_form_schema
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=client.app), base_url="http://testserver",
        cookies=dict(client.cookies),
    ) as employee:
        async def logout(code):
            if code != TRAVEL_PROCESS_CODE:
                response = await employee.post(
                    "/api/auth/logout", headers={"X-CSRF-Token": session["csrfToken"]},
                )
                assert response.status_code == 200
            return await get_schema(code)

        monkeypatch.setattr(workflow, "get_form_schema", logout)
        response = await employee.get("/api/oa/reimbursements/options", params={"kind": kind})
    assert response.status_code == 401, response.text
    assert response.json()["error"]["code"] == "UNAUTHORIZED"


async def test_travel_options_refresh_and_cached_reads_keep_sql_off_event_loop(client_factory):
    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    app = client.app
    await configure_profiles(app, GeneralWorkflow())
    sql_threads = []

    def record_thread(_conn, _cursor, statement, *_args):
        if OaTemplateProfile.__tablename__ in statement:
            sql_threads.append(threading.get_ident())

    event.listen(app.state.database_engine, "before_cursor_execute", record_thread)
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver",
            cookies=dict(client.cookies),
        ) as employee:
            for params in ({}, {"background": True}):
                sql_threads.clear()
                response = await employee.get("/api/oa/reimbursements/options", params=params)
                assert response.status_code == 200, response.text
                assert sql_threads and threading.get_ident() not in sql_threads
    finally:
        event.remove(app.state.database_engine, "before_cursor_execute", record_thread)


@pytest.mark.parametrize("kind", ["travel", "general"])
async def test_concurrent_options_do_not_exhaust_the_pool_while_waiting_for_schema(
    client_factory, monkeypatch, kind,
):
    client = client_factory(auth_mock_enabled=True)
    app = client.app
    workflow = GeneralWorkflow()
    await configure_profiles(app, workflow)
    # Keep the normal 5 + 10 pool. Bound the failure time if all connections
    # are held by readers waiting on the same remote refresh.
    monkeypatch.setattr(app.state.database_engine.pool, "_timeout", 2)
    sessions = []
    for index in range(15):
        client.cookies.clear()
        app.state.settings.auth_mock_user_id = f"employee-{index}"
        mock_login(client)
        sessions.append(dict(client.cookies))

    entered, release = asyncio.Event(), asyncio.Event()
    get_schema = workflow.get_form_schema

    async def gated(code):
        entered.set()
        await release.wait()
        return await get_schema(code)

    monkeypatch.setattr(workflow, "get_form_schema", gated)
    reader = app.state.reimbursement_options_reader

    async def read(cookies):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver", cookies=cookies,
        ) as employee:
            return await employee.get("/api/oa/reimbursements/options", params={"kind": kind})

    tasks = [asyncio.create_task(read(sessions[0]))]
    try:
        await asyncio.wait_for(entered.wait(), 5)
        tasks.extend(asyncio.create_task(read(session)) for session in sessions[1:])
        async with asyncio.timeout(5):
            while not any(r.readers == len(tasks) for r in reader._reads.values()):
                await asyncio.sleep(0.001)
    finally:
        release.set()
        responses = await asyncio.gather(*tasks)
    assert [response.status_code for response in responses] == [200] * len(sessions)
    assert all(response.json()["data"]["companyOptions"] for response in responses)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", [ReimbursementKind.TRAVEL, ReimbursementKind.GENERAL])
async def test_concurrent_failure_is_shared_and_a_later_request_retries(
    client_factory,
    monkeypatch,
    kind,
):
    client = client_factory(auth_mock_enabled=True)
    workflow = GeneralWorkflow()
    await configure_profiles(client.app, workflow)
    factory = client.app.state.database_session_factory
    reader = client.app.state.reimbursement_options_reader
    entered = asyncio.Event()
    release = asyncio.Event()
    reads = []
    get_schema = workflow.get_form_schema

    async def fail_once(code):
        reads.append(code)
        if len(reads) == 1:
            entered.set()
            await release.wait()
            raise ApiError("SYNTHETIC_UPSTREAM_FAILURE", "合成远端读取失败", 503)
        return await get_schema(code)

    monkeypatch.setattr(workflow, "get_form_schema", fail_once)
    first = asyncio.create_task(reader.load(factory, workflow, kind=kind))
    await asyncio.wait_for(entered.wait(), 2)
    second = asyncio.create_task(reader.load(factory, workflow, kind=kind))
    await asyncio.sleep(0)
    release.set()
    outcomes = await asyncio.gather(first, second, return_exceptions=True)
    assert all(isinstance(item, ApiError) for item in outcomes)
    assert [item.code for item in outcomes] == ["SYNTHETIC_UPSTREAM_FAILURE"] * 2
    assert len(reads) == 1  # Waiting readers must not serially replay the failed refresh.

    recovered = await reader.load(factory, workflow, kind=kind)
    assert recovered.is_general == (kind == ReimbursementKind.GENERAL)
    assert len(reads) == 1 + (1 if kind == ReimbursementKind.GENERAL else 2)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", [ReimbursementKind.TRAVEL, ReimbursementKind.GENERAL])
@pytest.mark.parametrize("cancel_all", [False, True])
async def test_canceling_a_shared_reader_only_stops_upstream_when_no_readers_remain(
    client_factory,
    monkeypatch,
    kind,
    cancel_all,
):
    client = client_factory(auth_mock_enabled=True)
    workflow = GeneralWorkflow()
    await configure_profiles(client.app, workflow)
    factory = client.app.state.database_session_factory
    reader = client.app.state.reimbursement_options_reader
    entered = asyncio.Event()
    release = asyncio.Event()
    canceled = asyncio.Event()
    reads = []
    get_schema = workflow.get_form_schema

    async def gated(code):
        reads.append(code)
        try:
            entered.set()
            await release.wait()
        except asyncio.CancelledError:
            canceled.set()
            raise
        return await get_schema(code)

    monkeypatch.setattr(workflow, "get_form_schema", gated)
    first = asyncio.create_task(reader.load(factory, workflow, kind=kind))
    await asyncio.wait_for(entered.wait(), 2)
    second = asyncio.create_task(reader.load(factory, workflow, kind=kind))
    await asyncio.sleep(0)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    if cancel_all:
        second.cancel()
        with pytest.raises(asyncio.CancelledError):
            await second
        assert canceled.is_set()
        release.set()
        result = await reader.load(factory, workflow, kind=kind)
        assert len(reads) == 1 + (1 if kind == ReimbursementKind.GENERAL else 2)
    else:
        assert not canceled.is_set()
        assert not second.done()
        release.set()
        result = await second
        assert len(reads) == (1 if kind == ReimbursementKind.GENERAL else 2)
    assert result.is_general == (kind == ReimbursementKind.GENERAL)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", [ReimbursementKind.TRAVEL, ReimbursementKind.GENERAL])
@pytest.mark.parametrize("isolation", ["workflow", "database", "kind"])
async def test_shared_options_reads_do_not_cross_dependencies_or_reimbursement_types(
    client_factory,
    monkeypatch,
    tmp_path,
    kind,
    isolation,
):
    client = client_factory(auth_mock_enabled=True)
    workflow = GeneralWorkflow()
    await configure_profiles(client.app, workflow)
    factory = client.app.state.database_session_factory
    reader = client.app.state.reimbursement_options_reader
    other_workflow, other_factory, other_kind = workflow, factory, kind
    if isolation == "workflow":
        other_workflow = GeneralWorkflow()
    elif isolation == "database":
        other = client_factory(
            auth_mock_enabled=True,
            database_url=f"sqlite:///{tmp_path / 'other-options.db'}",
        )
        await configure_profiles(other.app, workflow)
        other_factory = other.app.state.database_session_factory
    else:
        other_kind = (
            ReimbursementKind.GENERAL
            if kind == ReimbursementKind.TRAVEL
            else ReimbursementKind.TRAVEL
        )
    release = asyncio.Event()
    both_entered = asyncio.Event()
    reads = []
    get_schema = workflow.get_form_schema

    async def gated(code):
        reads.append(code)
        if len(reads) == 2:
            both_entered.set()
        await release.wait()
        return await get_schema(code)

    monkeypatch.setattr(workflow, "get_form_schema", gated)
    if other_workflow is not workflow:
        monkeypatch.setattr(other_workflow, "get_form_schema", gated)
    first = asyncio.create_task(reader.load(factory, workflow, kind=kind))
    second = asyncio.create_task(reader.load(other_factory, other_workflow, kind=other_kind))
    try:
        await asyncio.wait_for(both_entered.wait(), 2)
    finally:
        release.set()
    results = await asyncio.gather(first, second)
    assert [item.is_general for item in results] == [
        kind == ReimbursementKind.GENERAL,
        other_kind == ReimbursementKind.GENERAL,
    ]
    assert len(reads) == (
        3 if isolation == "kind" else (2 if kind == ReimbursementKind.GENERAL else 4)
    )


@pytest.mark.parametrize("kind", ["travel", "general"])
def test_background_options_reuse_recent_verified_catalog_but_explicit_reads_stay_fresh(
    client_factory,
    monkeypatch,
    kind,
):
    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    workflow = GeneralWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    reads = []
    read_schema = workflow.get_form_schema

    async def recorded(code):
        reads.append(code)
        return await read_schema(code)

    monkeypatch.setattr(workflow, "get_form_schema", recorded)
    url = f"/api/oa/reimbursements/options?kind={kind}"
    first = client.get(url)
    assert first.status_code == 200, first.text
    expected = 1 if kind == "general" else 2
    assert len(reads) == expected
    assert client.get(url + "&reuseRecent=true").json() == first.json()
    assert len(reads) == expected
    assert client.get(url).status_code == 200
    assert len(reads) == 2 * expected

    verified_at = utc_now()
    monkeypatch.setattr(
        reimbursement_options_reader, "utc_now", lambda: verified_at + timedelta(seconds=61),
    )
    assert client.get(url + "&storedOnly=true").json() == first.json()
    assert client.get(url + "&background=true").json() == first.json()
    assert len(reads) == 2 * expected
    assert client.get(url + "&reuseRecent=true").status_code == 200
    assert len(reads) == 3 * expected

    verified_at = utc_now()
    monkeypatch.setattr(
        reimbursement_options_reader, "utc_now", lambda: verified_at + timedelta(minutes=4),
    )
    assert client.get(url + "&background=true").json() == first.json()
    assert len(reads) == 3 * expected
    monkeypatch.setattr(
        reimbursement_options_reader, "utc_now", lambda: verified_at + timedelta(minutes=5),
    )
    assert client.get(url + "&background=true").status_code == 200
    assert len(reads) == 4 * expected

    assert client.get(url).status_code == 200
    assert len(reads) == 5 * expected


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", [ReimbursementKind.TRAVEL, ReimbursementKind.GENERAL])
async def test_concurrent_options_coalesce_and_critical_observations_refresh_shared_display_data(
    client_factory,
    monkeypatch,
    kind,
):
    client = client_factory(auth_mock_enabled=True)
    workflow = GeneralWorkflow()
    await configure_profiles(client.app, workflow)
    factory = client.app.state.database_session_factory
    reader = client.app.state.reimbursement_options_reader
    reads = []
    read_schema = workflow.get_form_schema

    async def recorded(code):
        reads.append(code)
        await asyncio.sleep(0)
        return await read_schema(code)

    monkeypatch.setattr(workflow, "get_form_schema", recorded)
    first, second = await asyncio.gather(
        reader.load(factory, workflow, kind=kind),
        reader.load(factory, workflow, kind=kind),
    )
    assert first == second
    expected = 1 if kind == ReimbursementKind.GENERAL else 2
    assert len(reads) == expected
    code = first.reimbursement.process_code
    original = workflow.schemas[code]
    workflow.schemas[code] = replace(original, template_name="合成更新模板名称")
    refresh = (
        refresh_general_catalog
        if kind == ReimbursementKind.GENERAL
        else load_fresh_submission_catalog
    )
    fresh = await refresh(factory, workflow)
    assert len(reads) == 2 * expected
    display = await reader.load(factory, workflow, kind=kind, reuse_recent=True)
    assert display.reimbursement.schema.template_name == fresh.reimbursement.schema.template_name
    assert len(reads) == 2 * expected


@pytest.mark.parametrize("kind", ["travel", "general"])
@pytest.mark.parametrize("mode", ["reuseRecent", "background"])
def test_options_never_reuse_drifted_or_unconfigured_catalog(client_factory, kind, mode):
    client = client_factory(auth_mock_enabled=True)
    mock_login(client)
    workflow = GeneralWorkflow()
    asyncio.run(configure_profiles(client.app, workflow))
    key = "general_reimbursement" if kind == "general" else "reimbursement"
    with client.app.state.database_session_factory() as database:
        profile = database.get(OaTemplateProfile, key)
        profile.compatibility_status = "DRIFTED"
        database.commit()
    # Travel deliberately re-observes drift and can recover. General requires confirmation.
    url = f"/api/oa/reimbursements/options?kind={kind}&{mode}=true"
    response = client.get(url)
    assert response.status_code == (409 if kind == "general" else 200)
    with client.app.state.database_session_factory() as database:
        database.delete(database.get(OaTemplateProfile, key))
        database.commit()
    assert client.get(url).status_code == 409


@pytest.mark.asyncio
async def test_shared_options_follower_can_trace_normalized_schema_error(client_factory):
    sync_client = client_factory(auth_mock_enabled=True)
    mock_login(sync_client)
    app = sync_client.app
    await configure_profiles(app, GeneralWorkflow())
    upstream_started, release = asyncio.Event(), asyncio.Event()
    reads = 0

    async def upstream(request):
        nonlocal reads
        if request.url.path.endswith('/token'):
            return httpx.Response(200, json={'access_token': 'synthetic-token'})
        reads += 1
        upstream_started.set()
        await release.wait()
        return httpx.Response(400, json={'code': 'FormNotExist'})

    output = io.StringIO()
    capture = logging.StreamHandler(output)
    capture.setFormatter(JsonFormatter())
    logger = logging.getLogger('app')
    logger.addHandler(capture)
    dingtalk = DingTalkOpenAPIClient(app.state.settings, transport=httpx.MockTransport(upstream))
    app.state.dingtalk_workflow = DingTalkWorkflowClient(dingtalk)
    tasks = []
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url='http://testserver',
            cookies=dict(sync_client.cookies),
        ) as client:
            async def read(ref):
                return await client.get(
                    '/api/oa/reimbursements/options', params={'kind': 'general'},
                    headers={'X-Request-ID': f'synthetic-{ref}'}
                )
            lead = asyncio.create_task(read('leader'))
            tasks.append(lead)
            await asyncio.wait_for(upstream_started.wait(), 2)
            follow = asyncio.create_task(read('follower'))
            tasks.append(follow)
            async with asyncio.timeout(2):
                reader = app.state.reimbursement_options_reader
                while not any(record.readers == 2 for record in reader._reads.values()):
                    await asyncio.sleep(0)
            release.set()
            first, second = await asyncio.gather(lead, follow)
        assert reads == 1
        for response, ref in ((first, 'leader'), (second, 'follower')):
            assert response.status_code == 400, response.text
            assert response.json()['requestId'] == f'synthetic-{ref}'
            assert response.json()['error']['code'] == 'OA_TEMPLATE_PROCESS_CODE_INVALID'
        messages = [json.loads(line) for line in output.getvalue().splitlines()]
        assert any(message.get('requestId') == 'synthetic-leader'
                   and message.get('upstreamErrorCode') == 'FormNotExist' for message in messages)
        assert any(
            message.get("requestId") == "synthetic-follower"
            and message.get("sourceRequestId") == "synthetic-leader"
            for message in messages
        )
    finally:
        release.set()
        await asyncio.gather(*tasks, return_exceptions=True)
        logger.removeHandler(capture)
        await dingtalk.close()
