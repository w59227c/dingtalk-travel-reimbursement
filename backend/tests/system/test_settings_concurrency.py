from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from threading import Barrier

import pytest
from sqlalchemy import event

from app.models.setting import Setting
from tests.conftest import mock_login


def writable(settings):
    return {
        key: deepcopy(settings[key])
        for key in (
            "subsidyRates",
            "calculationMode",
            "appTitle",
            "adminUserIds",
        )
    } | {"expectedRevision": settings.get("revision", "0" * 64)}


def test_simultaneous_first_settings_reads_preserve_existing_values(client_factory):
    client = client_factory(auth_mock_enabled=True, auth_mock_user_id="bootstrap-admin")
    mock_login(client)
    with client.app.state.database_session_factory.begin() as database:
        database.add_all([
            Setting(key="subsidy_internal_per_day", value="123.45"),
            Setting(key="subsidy_long_term_internal_per_day", value="88.00"),
            Setting(key="app_title", value="Synthetic title"),
        ])

    def update_existing_title():
        with client.app.state.database_session_factory.begin() as writer:
            writer.get(Setting, "app_title").value = "Synthetic updated title"

    engine = client.app.state.database_engine
    ready = Barrier(2, action=update_existing_title)

    def before_insert(_conn, _cursor, statement, *_):
        if statement.startswith("INSERT INTO settings"):
            ready.wait(timeout=5)

    event.listen(engine, "before_cursor_execute", before_insert)
    try:
        with ThreadPoolExecutor(max_workers=2) as executor:
            responses = list(executor.map(client.get, ["/api/admin/settings", "/api/settings"]))
    finally:
        event.remove(engine, "before_cursor_execute", before_insert)
    for response in responses:
        assert response.status_code == 200
        data = response.json()["data"]
        assert data["subsidyRates"]["short_term_internal"] == "123.45"
        assert data["subsidyRates"]["long_term_internal"] == "88.00"
        assert data["appTitle"] == "Synthetic updated title"
    assert client.get("/api/settings").json()["data"] == responses[1].json()["data"]


@pytest.mark.parametrize("calculate", [False, True], ids=["settings", "totals"])
def test_employee_read_does_not_mix_rates_across_a_committed_update(client_factory, calculate):
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    rates = client.get("/api/settings").json()["data"]["subsidyRates"]
    assert rates["business"] == rates["short_term_project"] == "100.00"
    engine = client.app.state.database_engine
    updated = False

    def update_after_first_rate(_conn, _cursor, statement, params, *_):
        nonlocal updated
        if not updated and "FROM settings" in statement and "subsidy_business_per_day" in params:
            updated = True
            with client.app.state.database_session_factory.begin() as writer:
                writer.get(Setting, "subsidy_business_per_day").value = "200.00"
                writer.get(Setting, "subsidy_short_term_project_per_day").value = "300.00"

    event.listen(engine, "after_cursor_execute", update_after_first_rate)
    try:
        if calculate:
            trips = [
                {
                    "tripType": category, "relatedApprovalId": f"synthetic-{day}",
                    "startDate": f"2026-06-0{day}", "endDate": f"2026-06-0{day}",
                    "startTime": "09:00", "endTime": "18:00",
                }
                for day, category in enumerate(("business", "short_term_project"), 1)
            ]
            response = client.post(
                "/api/calculate/totals", headers=headers, json={"items": [], "trips": trips},
            )
            assert response.json()["data"]["totalAmount"] == "200.00"
        else:
            assert client.get("/api/settings").json()["data"]["subsidyRates"] == rates
    finally:
        event.remove(engine, "after_cursor_execute", update_after_first_rate)
    assert updated
    new = client.get("/api/settings").json()["data"]["subsidyRates"]
    assert (new["business"], new["short_term_project"]) == ("200.00", "300.00")


def test_stale_settings_cannot_roll_back_other_tabs_title_or_administrators(client_factory):
    client = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="synthetic-admin",
        admin_user_ids="synthetic-admin",
    )
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    initial = client.get("/api/admin/settings").json()["data"]
    tab_a, tab_b = writable(initial), writable(initial)
    tab_a.update(appTitle="Synthetic updated title", adminUserIds=["synthetic-added-admin"])
    saved = client.put("/api/admin/settings", json=tab_a, headers=headers)
    assert saved.status_code == 200, saved.text
    assert saved.json()["data"]["revision"] != tab_a["expectedRevision"]
    tab_b["subsidyRates"]["business"] = "110.00"
    stale = client.put("/api/admin/settings", json=tab_b, headers=headers)
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "SETTINGS_REVISION_CONFLICT"
    current = client.get("/api/admin/settings").json()["data"]
    assert current["appTitle"] == tab_a["appTitle"]
    assert current["adminUserIds"] == tab_a["adminUserIds"]
    assert current["subsidyRates"]["business"] == initial["subsidyRates"]["business"]
    assert "revision" not in client.get("/api/settings").json()["data"]


def test_retry_of_an_already_saved_settings_payload_is_idempotent(client_factory):
    client = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="synthetic-admin",
        admin_user_ids="synthetic-admin",
    )
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    body = writable(client.get("/api/admin/settings").json()["data"])
    body["appTitle"] = "Synthetic new title"
    first = client.put("/api/admin/settings", json=body, headers=headers)
    assert first.status_code == 200, first.text
    repeated = client.put("/api/admin/settings", json=body, headers=headers)
    assert repeated.status_code == 200
    assert repeated.json()["data"] == first.json()["data"]
    del body["expectedRevision"]
    assert client.put("/api/admin/settings", json=body, headers=headers).status_code == 422


def test_simultaneous_settings_writers_cannot_both_commit_the_same_revision(client_factory):
    client = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="synthetic-admin",
        admin_user_ids="synthetic-admin",
    )
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    initial = client.get("/api/admin/settings").json()["data"]
    bodies = [writable(initial), writable(initial)]
    bodies[0]["appTitle"] = "Synthetic concurrent title"
    bodies[1]["subsidyRates"]["business"] = "120.00"
    ready = Barrier(2)

    def save(body):
        ready.wait(timeout=5)
        return client.put("/api/admin/settings", json=body, headers=headers)

    with ThreadPoolExecutor(max_workers=2) as executor:
        responses = list(executor.map(save, bodies))
    assert sorted(response.status_code for response in responses) == [200, 409]
    winner = next(response.json()["data"] for response in responses if response.status_code == 200)
    assert client.get("/api/admin/settings").json()["data"] == winner
