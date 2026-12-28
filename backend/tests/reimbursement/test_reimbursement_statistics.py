from datetime import datetime, timedelta

import pytest

from tests.conftest import mock_login
from tests.reimbursement.test_reimbursement_drafts import _add_history_submission
from tests.reimbursement.test_reimbursement_models import new_draft

URL = "/api/admin/reimbursement-statistics"
EMPTY = {"people": 0, "count": 0}


def test_monthly_statistics_requires_admin(client_factory):
    client = client_factory(auth_mock_enabled=True)
    assert client.get(URL, params={"month": "2026-12"}).status_code == 401
    mock_login(client)
    assert client.get(URL, params={"month": "2026-12"}).status_code == 403


@pytest.mark.parametrize("month", ["2026-13", "2026-00", "2026-1", "2026-12-01", "0000-01"])
def test_monthly_statistics_rejects_invalid_month(client_factory, month):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    mock_login(client)
    assert client.get(URL, params={"month": month}).status_code == 422


def test_monthly_statistics_counts_successes_by_beneficiary_and_shanghai_month(client_factory):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    mock_login(client)
    start = datetime(2026, 11, 30, 16)
    end = datetime(2026, 12, 31, 16)
    with client.app.state.database_session_factory() as database:
        def add(owner, kind, when, *, operator=None, status="SUBMITTED", corp="corp-fixed"):
            draft = new_draft(owner=owner, corp=corp)
            draft.department_id = "100"
            draft.kind = kind
            draft.operator_user_id = operator
            draft.status = "LOCKED"
            draft.locked_at = when
            _add_history_submission(database, draft, status=status)

        add("alice", "travel", start)
        add("alice", "travel", start + timedelta(days=1), operator="assistant")
        add("alice", "general", start + timedelta(days=2))
        add("bob", "general", end - timedelta(microseconds=1))
        add("other", "travel", start, corp="other-company")
        add("previous", "general", start - timedelta(microseconds=1))
        add("next", "travel", end)
        for status in ("QUEUED", "VERIFYING", "FAILED_FINAL", "MANUAL_REVIEW"):
            add("unfinished", "general", start, status=status)
        database.commit()

    response = client.get(URL, params={"month": "2026-12"})
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "no-store"
    assert response.json()["data"] == {
        "month": "2026-12",
        "travel": {"people": 1, "count": 2},
        "general": {"people": 2, "count": 2},
        "total": {"people": 2, "count": 4},
    }
    assert client.get(URL, params={"month": "2027-01"}).json()["data"]["travel"] == {
        "people": 1, "count": 1,
    }
    assert client.get(URL, params={"month": "2027-02"}).json()["data"] == {
        "month": "2027-02", "travel": EMPTY, "general": EMPTY, "total": EMPTY,
    }
