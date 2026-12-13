from __future__ import annotations

import json
import subprocess
import sys
from contextlib import closing
from pathlib import Path

import pytest

from app.core import request_diagnostics
from tests.conftest import mock_login
from tests.paths import REPOSITORY_ROOT

SCRIPT = REPOSITORY_ROOT / "scripts" / "summarize-diagnostics.py"


def run_summary(path: Path, report=None):
    if report is not None:
        path.write_text(json.dumps(report, ensure_ascii=False), encoding="utf-8")
    result = subprocess.run(
        [sys.executable, "-I", "-S", str(SCRIPT), str(path)],
        capture_output=True, text=True, timeout=10,
    )
    for private in ("secret", str(path), path.name, "Traceback"):
        assert private not in result.stdout + result.stderr
    return result


def test_summary_of_admin_download_counts_each_request_once(tmp_path, client_factory, monkeypatch):
    monkeypatch.setattr(request_diagnostics, "_EXPORT_REQUESTS", 2)
    monkeypatch.setattr(request_diagnostics, "_EXPORT_EVENTS", 1)
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    csrf = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    state = client.app.state
    for index in range(3):
        state.request_diagnostics.enqueue(
            state.settings.dingtalk_corp_id, f"secret-request-{index}",
            {
                "kind": "http", "status": 200, "operation": "/api/files/secret/ocr",
                "durationMs": 10 + index, "errorCode": "secret-error",
                "ocrStages": [
                    {"stage": "queue", "durationMs": 0, "outcome": "completed"},
                    {"stage": "read_file", "durationMs": 1.25, "outcome": "completed"},
                    {"stage": "worker", "durationMs": 8, "outcome": "failed"},
                ],
            },
            employee_id="secret-employee",
        )
    response = client.post(
        "/api/admin/diagnostics/request-logs/export", headers=csrf,
        json={"scope": "requests", "employeeId": "secret-employee"},
    )
    assert response.status_code == 200
    report = response.json()["data"]
    assert sorted(len(row["events"]) for row in report["requests"]) == [0, 1]
    result = run_summary(tmp_path / "secret.private.json", report)
    assert result.returncode == 0 and not result.stderr
    assert "已按员工筛选" in result.stdout and "已筛选异常请求" in result.stdout
    assert "请求已截断" in result.stdout and "事件时间线已截断" in result.stdout
    assert "材料识别  请求 2  成功 0  警告 0  失败 2  处理中 0" in result.stdout
    assert "HTTP  样本 2  p50 11.00  p95 12.00" in result.stdout
    assert "排队  样本 2  p50 0.00  p95 0.00" in result.stdout
    assert "文件读取与准备  样本 2  p50 1.25  p95 1.25" in result.stdout
    assert "模型  样本 0  p50 —  p95 —" in result.stdout
    assert "识别进程  样本 2  p50 8.00  p95 8.00" in result.stdout


@pytest.fixture
def report():
    with closing(request_diagnostics.RequestDiagnostics(":memory:")) as logs:
        for i in range(1, 21):
            logs.enqueue("corp", f"secret-{i}", {
                "kind": "http", "operation": "/api/files/secret/ocr", "durationMs": i,
            })
        logs.enqueue("corp", "secret-old", {"kind": "http", "operation": "/api/files/secret/ocr"})
        logs.enqueue("corp", "secret-retry", {
            "kind": "ocr", "durationMs": 999, "errorCode": "secret-code",
            "ocrStages": [{"stage": "model", "durationMs": 3.5, "outcome": "cancelled"}],
        })
        logs.enqueue("corp", "secret-oa", {"kind": "oa", "phase": "MANUAL_REVIEW"})
        logs.enqueue("corp", "secret-open", {"kind": "oa", "phase": "VERIFYING"})
        return logs.export_requests("corp", "admin", outcome="all")


def test_sparse_measurements_use_independent_nearest_ranks(tmp_path, report):
    result = run_summary(tmp_path / "secret.private.json", report)
    assert result.returncode == 0 and not result.stderr
    assert "截断" not in result.stdout and "筛选" not in result.stdout
    assert "材料识别  请求 22  成功 21  警告 0  失败 1  处理中 0" in result.stdout
    assert "HTTP  样本 20  p50 10.00  p95 19.00" in result.stdout
    assert "模型  样本 1  p50 3.50  p95 3.50" in result.stdout
    assert "OA 提交  请求 2  成功 0  警告 1  失败 0  处理中 1" in result.stdout
    assert "HTTP  样本 0  p50 —  p95 —" in result.stdout


def test_empty_filtered_sample_does_not_invent_percentiles(tmp_path, report):
    report["requests"] = []
    report["filters"].update(category="ocr", outcome="processing")
    result = run_summary(tmp_path / "secret.private.json", report)
    assert result.returncode == 0 and "导出 0 条请求摘要" in result.stdout
    assert "已按类别筛选" in result.stdout and "已按结果筛选" in result.stdout
    assert "p95" not in result.stdout


@pytest.mark.parametrize("filters", [
    {"category": "ocr"}, {"outcome": "abnormal"}, {"outcome": "success"},
])
def test_mixed_report_conflicting_with_export_filters_is_rejected(tmp_path, report, filters):
    report["filters"].update(filters)
    result = run_summary(tmp_path / "secret.private.json", report)
    assert result.returncode != 0 and not result.stdout


@pytest.mark.parametrize("fields", [
    {"category": "secret"}, {"outcome": "secret"}, {"kind": "secret"},
    {"durationMs": True}, {"durationMs": -1}, {"durationMs": float("nan")},
    {"ocrStages": {}}, {"ocrStages": [{"stage": "secret"}]},
    {"ocrStages": [{"stage": "queue", "durationMs": "secret", "outcome": "failed"}]},
])
def test_invalid_summary_never_prints_partial_results(tmp_path, report, fields):
    report["requests"][-1]["summary"].update(fields)
    result = run_summary(tmp_path / "secret.private.json", report)
    assert result.returncode != 0 and not result.stdout


@pytest.mark.parametrize("fields", [
    {"scope": "request"}, {"scope": "system"}, {"version": True}, {"filters": {}},
    {"requests": [{}]}, {"requestLimitReached": "secret"},
])
def test_invalid_export_is_rejected_without_echo(tmp_path, report, fields):
    result = run_summary(tmp_path / "secret.private.json", report | fields)
    assert result.returncode != 0 and not result.stdout


def test_requires_local_private_json(tmp_path, report):
    wrong_name = tmp_path / "secret.json"
    assert run_summary(wrong_name, report).returncode != 0
    alias = tmp_path / "link.private.json"
    alias.symlink_to(wrong_name)
    assert run_summary(alias).returncode != 0
    path = tmp_path / "secret.private.json"
    assert run_summary(path).returncode != 0
    path.write_text("secret invalid JSON", encoding="utf-8")
    assert run_summary(path).returncode != 0
