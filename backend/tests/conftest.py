from __future__ import annotations

from hashlib import sha256
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.database.base import Base
from app.main import create_app
from app.ocr import itinerary_worker
from app.ocr.types import LocalOcrEngine


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption(
        "--ci-shard",
        type=int,
        choices=(1, 2),
        help="Run one of the two backend CI test shards.",
    )


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    shard = config.getoption("--ci-shard")
    if shard is None:
        return
    if len({item.nodeid for item in items}) != len(items):
        raise pytest.UsageError("CI test sharding requires unique pytest node IDs")

    selected: list[pytest.Item] = []
    deselected: list[pytest.Item] = []
    for item in items:
        # Each parameterized case has its own node ID. SHA-256 is stable across runners.
        assigned_shard = 1 + sha256(item.nodeid.encode("utf-8")).digest()[0] % 2
        (selected if assigned_shard == shard else deselected).append(item)
    items[:] = selected
    config.hook.pytest_deselected(items=deselected)


@pytest.fixture
def run_itinerary_in_process(monkeypatch):
    # These tests exercise recognition directly. Real workers set limits in a child process.
    monkeypatch.setattr(itinerary_worker, "apply_worker_limits", lambda _limits: None)
    return itinerary_worker.recognize_itinerary_worker


@pytest.fixture
def settings_factory(tmp_path: Path):
    def factory(**overrides: object) -> Settings:
        values: dict[str, object] = {
            "app_env": "test",
            "attendance_calendar_sync_enabled": False,
            "database_url": f"sqlite:///{tmp_path / 'phase2.db'}",
            "temp_dir": tmp_path / "receipts",
            "reimbursement_staging_dir": tmp_path / "reimbursement-staging",
            "excel_template_path": Path(__file__).parents[1]
            / "app"
            / "templates"
            / "expense_template.xlsx",
            "dingtalk_client_id": "client-id",
            "dingtalk_client_secret": "client-secret",
            "dingtalk_corp_id": "corp-fixed",
            "dingtalk_agent_id": 1234567890,
            "dingtalk_oa_worker_enabled": False,
            "admin_user_ids": "bootstrap-admin",
            "session_secret": "test-session-secret-with-more-than-32-chars",
            "session_cookie_secure": False,
            # Unit tests opt out unless they exercise the OCR boundary
            # explicitly; application and deployment defaults remain enabled.
            "ocr_enabled": False,
        }
        values.update(overrides)
        return Settings(**values)

    return factory


def create_test_app(settings: Settings, **kwargs) -> FastAPI:
    """Create the current application schema before running the real lifespan."""
    application = create_app(settings, **kwargs)
    engine = application.state.database_engine
    Base.metadata.create_all(engine)
    with engine.begin() as connection:
        connection.exec_driver_sql(
            "CREATE TABLE IF NOT EXISTS alembic_version "
            "(version_num VARCHAR(32) NOT NULL PRIMARY KEY)"
        )
        connection.exec_driver_sql(
            "INSERT INTO alembic_version (version_num) "
            "SELECT '20261203_0033' WHERE NOT EXISTS (SELECT 1 FROM alembic_version)"
        )
    return application


@pytest.fixture
def client_factory(settings_factory):
    clients: list[TestClient] = []

    def factory(
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        upload_transport: httpx.AsyncBaseTransport | None = None,
        ocr_engine: LocalOcrEngine | None = None,
        **settings_overrides: object,
    ) -> TestClient:
        application = create_test_app(
            settings_factory(**settings_overrides),
            dingtalk_transport=transport,
            dingtalk_upload_transport=upload_transport,
            ocr_engine=ocr_engine,
        )
        client = TestClient(application)
        client.__enter__()
        clients.append(client)
        return client

    yield factory

    for client in reversed(clients):
        client.__exit__(None, None, None)


def mock_login(client: TestClient) -> dict[str, object]:
    response = client.post("/api/auth/mock")
    assert response.status_code == 200, response.text
    return response.json()["data"]
