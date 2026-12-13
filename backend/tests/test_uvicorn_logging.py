import ast
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from conftest import create_test_app
from uvicorn import Config
from uvicorn.lifespan.on import LifespanOn

from app.main import create_app


def test_uvicorn_sql_failure_does_not_log_employee_data():
    backend = Path(__file__).resolve().parents[1]
    output = subprocess.check_output(
        [sys.executable, str(backend / "tests/helpers/uvicorn_logging_probe.py")],
        cwd=backend,
        env={**os.environ, "APP_ENV": "test", "OCR_ENABLED": "false", "PYTHONPATH": str(backend)},
        text=True,
    )
    result = ast.literal_eval(output.strip())
    assert result["http_status"] == 500
    assert result["safe_application_error_logged"]
    assert not result["employee_canary_leaked_in_logs"]
    assert not result["sqlalchemy_insert_parameters_logged"]
    assert not result["uvicorn_traceback_logged"]


@pytest.mark.parametrize("failure", ["schema", "startup", "shutdown"])
async def test_lifespan_failure_logs_phase_and_type_without_body(
    settings_factory, monkeypatch, capsys, failure,
):
    async def fail():
        raise PermissionError("SYNTHETIC_LIFESPAN_CANARY")

    if failure == "schema":
        app = create_app(settings_factory())
    else:
        app = create_test_app(settings_factory())
        method = "ensure_ready" if failure == "startup" else "close"
        monkeypatch.setattr(app.state.ocr_service, method, fail)
    lifespan = LifespanOn(Config(app, lifespan="on", ws="none", log_config=None))
    await lifespan.startup()
    if failure == "shutdown":
        assert not lifespan.should_exit
        await lifespan.shutdown()
    assert lifespan.should_exit
    logs = capsys.readouterr().err
    assert "SYNTHETIC_LIFESPAN_CANARY" not in logs
    assert "Traceback" not in logs
    phase = "shutdown" if failure == "shutdown" else "startup"
    expected = "RuntimeError" if failure == "schema" else "PermissionError"
    assert any(
        phase in record["message"] and record.get("exceptionType") == expected
        for record in map(json.loads, logs.splitlines())
    )
