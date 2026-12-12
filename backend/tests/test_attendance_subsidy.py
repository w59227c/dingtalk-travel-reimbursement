import json
from dataclasses import replace
from datetime import date, time
from decimal import Decimal
from io import BytesIO
from pathlib import Path

import pytest
from conftest import mock_login
from openpyxl import load_workbook
from test_oa_reimbursement_payload import _schema, _source

from app.core.errors import ApiError
from app.domain.expenses import calculate_expense_totals
from app.domain.subsidy import TripPeriod, TripType, calculate_subsidy
from app.integrations.dingtalk.workflow import FormOption
from app.schemas.expenses import TripInput
from app.schemas.reimbursements import ReimbursementDraftInput, ReimbursementEditingStateInput
from app.services.excel_generator import generate_expense_workbook
from app.services.oa_reimbursement_payload import (
    build_snapshot,
    parse_snapshot,
    serialize_snapshot,
    snapshot_excel_input,
)
from app.services.subsidy_description import subsidy_explanation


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


def install_calendar(client):
    from test_attendance_calendar import NOTICE

    from app.services.attendance_calendar import NoticeApply, apply_notice, preview_notice

    with client.app.state.database_session_factory() as database:
        plan = preview_notice(database, NOTICE)
        apply_notice(
            database,
            NoticeApply(
                text=NOTICE,
                previewDigest=plan["previewDigest"],
                expectedRevisions=plan["expectedRevisions"],
            ),
        )


@pytest.mark.parametrize(
    "start,end", [(time(9), time(9)), (time(18), time(18)), (time(18), time(9))]
)
def test_attendance_pays_one_whole_day_even_for_half_day_or_weekend(start, end):
    day = date(2026, 9, 5)
    result = calculate_subsidy(
        trip_type=TripType.SAME_CITY_PROJECT,
        period=TripPeriod(day, start, day, end),
        configured_daily_rate=Decimal("50"),
        attendance_dates=[day],
    )
    assert result.effective_days == 1
    assert result.total == Decimal("50.00")


def test_real_api_uses_selected_dates_and_server_rate_without_confirmation(client_factory):
    client = client_factory(auth_mock_enabled=True)
    install_calendar(client)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    body = {"trip": attendance_trip(), "items": []}
    assert client.post("/api/calculate/totals", json=body).status_code == 403
    response = client.post("/api/calculate/totals", json=body, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["data"]["subsidyTotal"] == "150.00"
    assert response.json()["data"]["subsidy"]["effectiveDays"] == "3.0"
    empty = client.post(
        "/api/calculate/totals",
        json={"trip": attendance_trip(attendanceDates=[]), "items": []},
        headers=headers,
    )
    assert empty.status_code == 200
    assert empty.json()["data"]["subsidyTotal"] == "0.00"


def test_missing_calendar_blocks_city_only_and_validates_all_effective_years(client_factory):
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    missing = client.post(
        "/api/calculate/totals", json={"trip": attendance_trip(), "items": []}, headers=headers
    )
    assert missing.status_code == 422
    assert missing.json()["error"]["code"] == "ATTENDANCE_CALENDAR_REQUIRED"
    assert "2026" in missing.json()["error"]["message"]
    business = attendance_trip(tripType="business")
    business.pop("attendanceDates")
    assert (
        client.post(
            "/api/calculate/totals", json={"trip": business, "items": []}, headers=headers
        ).status_code
        == 200
    )
    install_calendar(client)
    cross = attendance_trip(
        startDate="2025-12-31", endDate="2026-01-03", attendanceDates=["2026-01-02"]
    )
    response = client.post(
        "/api/calculate/totals", json={"trip": cross, "items": []}, headers=headers
    )
    assert response.status_code == 422 and "2025" in response.json()["error"]["message"]
    cross["excludedPeriods"] = [
        {"type": "late_departure", "endDate": "2026-01-01", "endTime": "09:00"}
    ]
    assert (
        client.post(
            "/api/calculate/totals", json={"trip": cross, "items": []}, headers=headers
        ).status_code
        == 200
    )


def test_missing_calendar_draft_can_save_restore_but_cannot_generate_totals(
    client_factory, monkeypatch
):
    from test_reimbursement_drafts import _create, _install_catalog

    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    response = _create(client, headers, {"items": [], "trip": attendance_trip()})
    assert response.status_code == 201
    draft = response.json()["data"]
    assert draft["totals"]["subsidies"] == []
    loaded = client.get(f"/api/reimbursements/drafts/{draft['id']}").json()["data"]
    assert loaded["input"]["trip"]["attendanceDates"] == attendance_trip()["attendanceDates"]


@pytest.mark.parametrize(
    "changes",
    [
        {"attendanceDates": None},
        {"attendanceDates": ["2026-09-01", "2026-09-01"]},
        {"attendanceDates": ["2026-09-11"]},
        {"attendanceDates": ["2026-02-30"]},
        {"startDate": "2020-01-01", "endDate": "2040-01-01"},
        {"tripType": "business"},
        {
            "excludedPeriods": [
                {"type": "late_departure", "endDate": "2026-09-03", "endTime": "09:00"}
            ]
        },
        {
            "excludedPeriods": [
                {
                    "startDate": "2026-09-04",
                    "startTime": "09:00",
                    "endDate": "2026-09-05",
                    "endTime": "18:00",
                }
            ]
        },
    ],
)
def test_attendance_api_rejects_missing_duplicate_outside_or_mixed_rules(client_factory, changes):
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    response = client.post(
        "/api/calculate/totals",
        json={"trip": attendance_trip(**changes), "items": []},
        headers=headers,
    )
    assert response.status_code == 422, response.text


def test_overlapping_approvals_deduplicate_dates_and_preserve_source_bounds(client_factory):
    client = client_factory(auth_mock_enabled=True)
    install_calendar(client)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    first = attendance_trip(
        relatedApprovalId="synthetic-a",
        endDate="2026-09-05",
        attendanceDates=["2026-09-01", "2026-09-05"],
    )
    second = attendance_trip(
        relatedApprovalId="synthetic-b",
        startDate="2026-09-05",
        attendanceDates=["2026-09-05", "2026-09-06"],
    )
    response = client.post(
        "/api/calculate/totals", json={"trips": [first, second], "items": []}, headers=headers
    )
    assert response.status_code == 200, response.text
    assert response.json()["data"]["subsidyTotal"] == "150.00"
    assert len(response.json()["data"]["subsidies"]) == 1
    first["attendanceDates"].append("2026-09-06")
    rejected = client.post(
        "/api/calculate/totals", json={"trips": [first, second], "items": []}, headers=headers
    )
    assert rejected.status_code == 422


def attendance_source():
    source = _source()
    city = FormOption("市内项目", "境内市内项目出差（长/短期）", "synthetic-city")
    schema = source.catalog.reimbursement.schema
    schema = _schema(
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


@pytest.mark.parametrize("change", ["second", "wider", "other-id"])
def test_new_snapshot_rejects_unmatched_legacy_city_attendance(change):
    source = attendance_source()
    (first,) = source.related_approvals
    if change == "second":
        other = replace(first, sort_order=1, process_instance_id="travel-2")
        source = replace(source, related_approvals=(first, other))
    elif change == "wider":
        source = replace(source, related_approvals=(replace(first, end_date=date(2026, 9, 4)),))
    else:
        trip = source.draft_input.trip.model_copy(update={"related_approval_id": "other"})
        source = replace(source, draft_input=source.draft_input.model_copy(update={"trip": trip}))

    with pytest.raises(ApiError) as caught:
        build_snapshot(source)
    assert caught.value.code == "REIMBURSEMENT_SUBSIDY_APPROVAL_MISMATCH"


def test_attendance_snapshot_freezes_dates_explanation_and_rejects_tampering():
    snapshot = build_snapshot(attendance_source())
    assert snapshot.snapshot_version == 11
    assert snapshot.subsidy_description_format == "compact_effective_periods"
    assert snapshot.input.trip.attendance_dates == (date(2026, 9, 1), date(2026, 9, 3))
    raw = serialize_snapshot(snapshot)
    assert parse_snapshot(raw) == snapshot
    assert "2026/9/1—2026/9/3，计补2天" in raw
    tampered = json.loads(raw)
    tampered["input"]["trip"]["attendanceDates"] = ["2026-09-01", "2026-09-02"]
    with pytest.raises(ApiError):
        parse_snapshot(json.dumps(tampered))
    tampered = json.loads(raw)
    tampered["snapshotVersion"] = 10
    with pytest.raises(ApiError):
        parse_snapshot(json.dumps(tampered))


def test_attendance_description_lists_exact_dates_for_excel_and_oa():
    source = attendance_source()
    trip = source.draft_input.trip
    calculation = calculate_subsidy(
        trip_type=TripType.SAME_CITY_PROJECT,
        period=trip.as_period(),
        configured_daily_rate=Decimal("50"),
        attendance_dates=trip.attendance_dates,
    )
    lines = subsidy_explanation(trip, calculation)
    assert "出勤2天" in lines[0] and "100.00元" in lines[0]
    assert lines[1] == "出勤日期（2026年9月）：1日、3日"


def test_attendance_excel_uses_frozen_dates_and_amount():
    value = snapshot_excel_input(build_snapshot(attendance_source()))
    result = generate_expense_workbook(
        template_path=Path(__file__).parents[1] / "app/templates/expense_template.xlsx",
        employee_name=value.employee_name,
        department_name=value.department_name,
        project=value.project,
        trip=value.trip,
        trips=value.trips,
        items=value.items,
        subsidy=value.subsidy,
        subsidies=value.subsidies,
        totals=value.totals,
        detailed_subsidies=value.detailed_subsidies,
        compact_subsidies=value.compact_subsidies,
        attendance_description_format=value.attendance_description_format,
    )
    workbook = load_workbook(BytesIO(result.content))
    texts = [str(cell.value) for row in workbook.active for cell in row if cell.value is not None]
    assert any("2天 × 50元/天 = 100元" in text for text in texts)
    assert any("2026年9月：1日、3日" in text for text in texts)
    workbook.close()


def test_legacy_city_snapshot_keeps_original_half_day_result_and_json(monkeypatch):
    from app.services import oa_reimbursement_payload as payloads

    source = attendance_source()
    trip = source.draft_input.trip.model_copy(
        update={"attendance_dates": None, "policy_confirmed": True}
    )
    subsidy = calculate_subsidy(
        trip_type=TripType.SAME_CITY_PROJECT,
        period=trip.as_period(),
        configured_daily_rate=Decimal("50"),
        policy_confirmed=True,
    )
    totals = calculate_expense_totals(source.draft_input.items, subsidy).as_api_dict()
    totals["subsidy"] = subsidy.as_api_dict()
    source = replace(
        source, draft_input=source.draft_input.model_copy(update={"trip": trip}), totals_data=totals
    )
    original_model = payloads.ReimbursementSnapshot

    def legacy_model(**values):
        values["subsidy_description_format"] = None
        values["detail_order"] = None
        values["form_values"] = tuple(
            value.model_copy(update={"value": payloads._description_v1(
                values["input"].items, values["subsidy"], values["totals"], values["subsidies"],
            )}) if value.logical_key == "description" else value
            for value in values["form_values"]
        )
        return original_model(**{**values, "snapshot_version": 10})

    with monkeypatch.context() as patch:
        patch.setattr(payloads, "ReimbursementSnapshot", legacy_model)
        snapshot = build_snapshot(source)
    raw = serialize_snapshot(snapshot)
    assert "attendanceDates" not in raw
    restored = parse_snapshot(raw)
    assert restored.subsidy.total == Decimal("150.00")
    assert serialize_snapshot(restored) == raw


def test_attendance_dates_and_conflicting_range_save_restore_without_losing_choices(
    client_factory, monkeypatch
):
    from test_reimbursement_drafts import _create, _install_catalog

    from app.services.reimbursement_drafts import require_complete_draft_input

    _install_catalog(monkeypatch)
    client = client_factory(auth_mock_enabled=True)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    response = _create(client, headers, {"items": [], "trip": attendance_trip()})
    assert response.status_code == 201, response.text
    draft = response.json()["data"]
    editing = attendance_trip(
        excludedPeriods=[{"type": "late_departure", "endDate": "2026-09-03", "endTime": "09:00"}]
    )
    value = {
        **draft["input"],
        "trip": None,
        "trips": [],
        "editingState": {"includeSubsidy": True, "trip": editing},
    }
    saved = client.put(
        f"/api/reimbursements/drafts/{draft['id']}",
        headers=headers,
        json={"expectedRevision": draft["revision"], "input": value},
    )
    assert saved.status_code == 200, saved.text
    loaded = client.get(f"/api/reimbursements/drafts/{draft['id']}").json()["data"]
    assert loaded["input"]["editingState"]["trip"]["attendanceDates"] == editing["attendanceDates"]
    with pytest.raises(ApiError):
        require_complete_draft_input(ReimbursementDraftInput.model_validate(loaded["input"]))


def test_pending_attendance_is_bounded_and_absent_defaults_do_not_change_draft_json():
    state = {"includeSubsidy": True, "trip": attendance_trip()}
    expected = ReimbursementEditingStateInput.model_validate(state).model_dump(by_alias=True)
    assert "legacySubsidyReviewRequired" not in expected
    assert "pendingAttendanceDates" not in expected["trip"]
    explicit = dict(
        state, legacySubsidyReviewRequired=False, trip=attendance_trip(pendingAttendanceDates=[]),
    )
    normalized = ReimbursementEditingStateInput.model_validate(explicit).model_dump(by_alias=True)
    assert normalized == expected
    for invalid in (
        dict(state, legacySubsidyReviewRequired="true"),
        dict(state, trip=attendance_trip(pendingAttendanceDates=["2026-09-04"] * 3661)),
        dict(state, trip=attendance_trip(pendingAttendanceDates=["invalid-long"])),
    ):
        with pytest.raises(ValueError):
            ReimbursementEditingStateInput.model_validate(invalid)


@pytest.mark.parametrize("pending", ["legacy", "partial"])
def test_pending_city_edits_survive_reload_but_cannot_authorize_subsidies(
    client_factory, monkeypatch, pending,
):
    from test_reimbursement_drafts import (
        FakeTravelWorkflow,
        _add_active_file,
        _catalog_with_travel,
        _create,
        _input,
        _selection,
    )

    from app.api import reimbursement_files as file_routes
    from app.services import reimbursement_drafts, reimbursement_files

    catalog = _catalog_with_travel(travel_type="境内市内项目出差（长/短期）")

    async def fresh_catalog(*_args, **_kwargs):
        return catalog

    monkeypatch.setattr(file_routes, "load_fresh_submission_catalog", fresh_catalog)
    monkeypatch.setattr(reimbursement_drafts, "require_submission_ready_catalog", lambda _: catalog)
    monkeypatch.setattr(reimbursement_files, "require_submission_ready_catalog", lambda _: catalog)
    client = client_factory(auth_mock_enabled=True)
    install_calendar(client)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    client.app.state.dingtalk_workflow = FakeTravelWorkflow()
    trip = attendance_trip(endDate="2026-09-02", attendanceDates=["2026-09-01"])
    data = {**_input(), "trip": trip}
    state = {"includeSubsidy": True, "trip": trip}
    if pending == "legacy":
        state["legacySubsidyReviewRequired"] = True
    else:
        segment = dict(trip, relatedApprovalId="travel-1")
        data.update(trip=None, trips=[segment])
        state["trips"] = [dict(segment, pendingAttendanceDates=["2026-09-02"])]
    data["editingState"] = state
    created = _create(client, headers, data)
    assert created.status_code == 201, created.text
    draft_id = created.json()["data"]["id"]
    base = f"/api/reimbursements/drafts/{draft_id}"
    linked = client.put(
        f"{base}/related-approvals", headers=headers,
        json={"expectedRevision": 1, "selections": [_selection()]},
    )
    assert linked.status_code == 200, linked.text
    _add_active_file(client, draft_id)
    loaded = client.get(base).json()["data"]
    editing = loaded["input"]["editingState"]
    assert loaded["totals"]["subsidies"] == []
    assert editing["trip"]["attendanceDates"] == ["2026-09-01"]
    if pending == "legacy":
        assert editing["legacySubsidyReviewRequired"] is True
    else:
        assert editing["trips"][0]["pendingAttendanceDates"] == ["2026-09-02"]
    for action in ("excel-preview-ticket", "excel-preview", "review"):
        response = client.post(f"{base}/{action}", json={"expectedRevision": 2}, headers=headers)
        assert response.status_code == 409, action
        assert response.json()["error"]["code"] == "REIMBURSEMENT_DRAFT_NOT_READY"

    # Turning the subsidy off keeps the unresolved selections for later.
    editing["includeSubsidy"] = False
    disabled = dict(loaded["input"], trip=None, trips=[])
    saved = client.put(base, headers=headers, json={"expectedRevision": 2, "input": disabled})
    assert saved.status_code == 200, saved.text
    assert saved.json()["data"]["input"]["editingState"] == editing
    preview = client.post(f"{base}/excel-preview", json={"expectedRevision": 3}, headers=headers)
    assert preview.status_code == 200, preview.text
    book = load_workbook(BytesIO(preview.content))
    try:
        assert book.active["G55"].value == 44.89
    finally:
        book.close()

    # Confirm explicitly against the linked approval. Only the selected day is paid.
    confirmed = dict(trip, relatedApprovalId="travel-1")
    data = dict(loaded["input"], trip=None, trips=[confirmed])
    data["editingState"] = {"includeSubsidy": True, "trip": trip, "trips": [confirmed]}
    saved = client.put(base, headers=headers, json={"expectedRevision": 3, "input": data})
    assert saved.status_code == 200, saved.text
    review = client.post(f"{base}/review", json={"expectedRevision": 4}, headers=headers)
    assert review.status_code == 200, review.text
    assert review.json()["data"]["totals"]["subsidyTotal"] == "50.00"


@pytest.mark.parametrize("pending", ["legacy", "partial"])
def test_pending_edits_never_enter_a_new_snapshot(pending):
    source = attendance_source()
    trip = attendance_trip(endDate="2026-09-03", attendanceDates=["2026-09-01", "2026-09-03"])
    state = {"includeSubsidy": True, "trip": trip}
    if pending == "legacy":
        state["legacySubsidyReviewRequired"] = True
    else:
        state["trips"] = [dict(trip, pendingAttendanceDates=["2026-09-02"])]
    draft_input = source.draft_input.model_copy(
        update={"editing_state": ReimbursementEditingStateInput.model_validate(state)},
    )
    with pytest.raises(ApiError) as caught:
        build_snapshot(replace(source, draft_input=draft_input))
    assert caught.value.code == "REIMBURSEMENT_DRAFT_NOT_READY"


@pytest.mark.parametrize("with_editing_state", [True, False])
def test_clearing_ambiguous_city_approvals_keeps_legacy_review_pending_in_same_revision(
    client_factory, monkeypatch, with_editing_state,
):
    from test_reimbursement_drafts import (
        FakeTravelWorkflow,
        _catalog_with_travel,
        _create,
        _selection,
    )

    from app.services import reimbursement_drafts

    catalog = _catalog_with_travel(travel_type="境内市内项目出差（长/短期）")
    monkeypatch.setattr(reimbursement_drafts, "require_submission_ready_catalog", lambda _: catalog)
    client = client_factory(auth_mock_enabled=True)
    install_calendar(client)
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    client.app.state.dingtalk_workflow = FakeTravelWorkflow(("A", "B", "C"))
    trip = attendance_trip(endDate="2026-09-02", attendanceDates=["2026-09-01"])
    data = {"items": [], "trip": trip}
    if with_editing_state:
        data["editingState"] = {"includeSubsidy": True, "trip": trip}
    draft_id = _create(client, headers, data).json()["data"]["id"]
    base = f"/api/reimbursements/drafts/{draft_id}"

    def link(revision, ids):
        response = client.put(
            f"{base}/related-approvals", headers=headers,
            json={"expectedRevision": revision, "selections": [_selection(key) for key in ids]},
        )
        assert response.status_code == 200, response.text
        assert response.json()["data"]["revision"] == revision + 1

    link(1, ["A", "B"])
    link(2, [])
    editing = client.get(base).json()["data"]["input"]["editingState"]
    assert editing["legacySubsidyReviewRequired"] is True
    assert editing["trip"]["attendanceDates"] == ["2026-09-01"]
    link(3, ["C"])
    restored = client.get(base).json()["data"]
    assert restored["input"]["editingState"] == editing
    assert restored["totals"]["subsidies"] == []
    blocked = client.post(f"{base}/review", json={"expectedRevision": 4}, headers=headers)
    assert blocked.status_code == 409, blocked.text
    assert "旧稿" in blocked.json()["error"]["message"]
