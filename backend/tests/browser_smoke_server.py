"""Disposable loopback server for the repository browser smoke command."""

from __future__ import annotations

import argparse
import asyncio
import json
import secrets
import socket
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import uvicorn
from alembic import command
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

import app.core.config as config
from app.core.config import Settings
from app.core.errors import ApiError
from app.core.request_diagnostics import SystemIssue
from app.core.request_id import current_request_id
from app.integrations.dingtalk.approval_summary import ApprovalSummaryField
from app.integrations.dingtalk.workflow import WorkflowInstanceIdPage, WorkflowVisibleTemplate
from app.services.dingtalk import DepartmentIdentity
from tests.helpers.migrations import migration_config
from tests.paths import REPOSITORY_ROOT


class SmokeSettings(Settings):
    @classmethod
    def settings_customise_sources(
        cls, settings_cls, init_settings, env_settings, dotenv_settings, file_secret_settings
    ):
        return (init_settings,)


def create_smoke_app(root: Path, dist: Path):
    settings = SmokeSettings(
        _env_file=None,
        app_env="test",
        database_url=f"sqlite:///{root / 'smoke.db'}",
        temp_dir=root / "temp",
        reimbursement_staging_dir=root / "staging",
        session_secret=secrets.token_urlsafe(32),
        session_cookie_secure=False,
        auth_mock_enabled=True,
        auth_mock_user_id="mock-user",
        auth_mock_user_name="合成验收员工",
        auth_mock_departments="100:合成验收部门",
        admin_user_ids="mock-user",
        dingtalk_client_id="synthetic-browser-client",
        dingtalk_client_secret="synthetic-browser-secret",
        dingtalk_corp_id="synthetic-browser-corporation",
        dingtalk_agent_id=123456,
        dingtalk_oa_worker_enabled=False,
        attendance_calendar_sync_enabled=False,
        ocr_enabled=True,
        ocr_fake_enabled=True,
    )
    previous = config.get_settings
    config.get_settings = lambda: settings
    try:
        # Keep the module-level app and Alembic away from the developer's .env and data.
        from app.main import create_app

        command.upgrade(migration_config(), "head")
    finally:
        config.get_settings = previous

    from tests.helpers.general_oa import (
        PURCHASE_CODE,
        PURCHASE_INSTANCE,
        GeneralWorkflow,
        configure_profiles,
    )
    from tests.helpers.oa import TRAVEL_INSTANCE_ID, TRAVEL_INSTANCE_ID_2, TRAVEL_PROCESS_CODE
    from tests.helpers.receipts import image_bytes, pdf_bytes

    approval_reads = {"lists": 0, "details": 0}

    class SmokeWorkflow(GeneralWorkflow):
        ids = tuple(f"synthetic-browser-{index:03d}" for index in range(121))

        async def list_enterprise_templates(self):
            return (
                WorkflowVisibleTemplate(PURCHASE_CODE, "合成采购申请"),
                WorkflowVisibleTemplate(TRAVEL_PROCESS_CODE, "合成出差申请"),
            ), True

        async def list_visible_templates(self, user_id):
            assert user_id == "mock-user"
            return await self.list_enterprise_templates()

        async def list_process_instance_ids(self, *, process_code, next_token, **query):
            if (
                process_code == TRAVEL_PROCESS_CODE
                and current_request_id().startswith("synthetic-travel-recovery")
            ):
                return WorkflowInstanceIdPage((TRAVEL_INSTANCE_ID, TRAVEL_INSTANCE_ID_2), None)
            if process_code != PURCHASE_CODE:
                return await super().list_process_instance_ids(
                    process_code=process_code, next_token=next_token, **query
                )
            approval_reads["lists"] += 1
            created_ms = int(self.approval_time.timestamp() * 1000)
            if not query["start_time"] <= created_ms <= query["end_time"]:
                return WorkflowInstanceIdPage((), None)
            ids = (*self.ids, "synthetic-other-user")
            end = min(next_token + query["max_results"], len(ids))
            return WorkflowInstanceIdPage(ids[next_token:end], end if end < len(ids) else None)

        async def get_process_instance(self, instance_id):
            if instance_id in self.ids:
                index = self.ids.index(instance_id)
                status, result = (
                    ("RUNNING", None), ("COMPLETED", "agree"),
                    ("COMPLETED", "refuse"), ("TERMINATED", None),
                )[index % 4]
                return replace(
                    await super().get_process_instance(PURCHASE_INSTANCE),
                    instance_id=instance_id,
                    title=f"合成采购审批 {index:03d}",
                    business_id=f"SYNTHETIC-BROWSER-{index:03d}",
                    status=status,
                    result=result,
                )
            instance = await super().get_process_instance(instance_id)
            if instance_id in (TRAVEL_INSTANCE_ID, TRAVEL_INSTANCE_ID_2):
                # Keep both categories in the browser's default 30-day query.
                created = self.approval_time - timedelta(days=7)
                today = self.approval_time.date()
                values = {
                    "travel-start-id": (today - timedelta(days=3)).isoformat(),
                    "travel-end-id": (today - timedelta(days=1)).isoformat(),
                }
                if current_request_id() == "synthetic-travel-recovery-unmapped":
                    values["travel-company-id"] = "合成未映射公司"
                return replace(
                    instance,
                    title=(
                        "合成同日期出差审批"
                        if instance_id == TRAVEL_INSTANCE_ID_2 else instance.title
                    ),
                    created_at=created.isoformat(),
                    finished_at=(created + timedelta(hours=1)).isoformat(),
                    form_values=tuple(
                        replace(field, value=values[field.component_id])
                        if field.component_id in values else field for field in instance.form_values
                    ),
                )
            return instance

        async def get_process_instance_summary(self, instance_id):
            approval_reads["details"] += 1
            if (
                instance_id == self.ids[42]
                and current_request_id().startswith("synthetic-browser-detail-timeout")
            ):
                raise ApiError("DINGTALK_REQUEST_TIMEOUT", "合成审批详情超时", 503)
            summary = await super().get_process_instance_summary(instance_id)
            if instance_id in self.ids:
                index = self.ids.index(instance_id)
                return replace(summary, summary_fields=(
                    ApprovalSummaryField("所属公司", "合成验收公司"),
                    ApprovalSummaryField("预算项目", f"SYNTHETIC-SEARCH-{index:03d}"),
                    ApprovalSummaryField("申请事项", "合成办公耗材采购"),
                ))
            return summary

        async def create_process_instance(self, _command):
            raise AssertionError("Browser smoke must never create an OA instance")

    def deny_external(_request):
        return httpx.Response(403, json={"error": "Browser smoke blocks external integrations"})

    application = create_app(
        settings,
        dingtalk_transport=httpx.MockTransport(deny_external),
        dingtalk_upload_transport=httpx.MockTransport(deny_external),
    )

    async def list_synthetic_departments(parent_id: int) -> tuple[DepartmentIdentity, ...]:
        await asyncio.sleep(0.15)
        return {
            1: (
                DepartmentIdentity("100", "合成验收部门"),
                DepartmentIdentity("200", "合成运营中心"),
            ),
            100: (DepartmentIdentity("110", "合成人事部"), DepartmentIdentity("120", "合成采购部")),
            110: (DepartmentIdentity("111", "合成行政组"),),
            200: (DepartmentIdentity("210", "合成采购部"),),
        }.get(parent_id, ())

    application.state.dingtalk_service.list_child_departments = list_synthetic_departments
    diagnostics = application.state.request_diagnostics
    diagnostics.enqueue(settings.dingtalk_corp_id, "preview-ocr-stages-001", {
        "kind": "http", "method": "POST",
        "operation": "/api/reimbursements/drafts/{draft_id}/files/{file_id}/ocr",
        "status": 200, "durationMs": 3267.4, "errorCode": "OCR_TIMEOUT",
        "ocrStages": [
            {"stage": "queue", "durationMs": 220.3, "outcome": "completed"},
            {"stage": "read_file", "durationMs": 24.1, "outcome": "completed"},
            {"stage": "model", "durationMs": 3000, "outcome": "failed"},
        ],
    })
    for _ in range(2):
        diagnostics.observe_system(
            SystemIssue.CALENDAR_FETCH, failed=True, subject=2099, reason="network",
        )
    diagnostics.observe_system(SystemIssue.CALENDAR_FETCH, failed=False, subject=2099)
    diagnostics.observe_system(SystemIssue.OA_WORKER_POLL, failed=True)
    workflow = SmokeWorkflow()
    asyncio.run(configure_profiles(application, workflow))

    @application.middleware("http")
    async def deny_submission(request, call_next):
        if request.method == "POST" and (
            request.url.path.endswith("/submit") or "/submissions" in request.url.path
        ):
            return JSONResponse({"error": "Browser smoke disables OA submission"}, status_code=403)
        return await call_next(request)

    today = datetime.now(UTC).date().isoformat()
    (root / "synthetic.pdf").write_bytes(pdf_bytes(
        *(f"Synthetic page {n}" for n in range(1, 19)), unembedded_invoice_font=True,
    ))
    (root / "synthetic.png").write_bytes(image_bytes(size=(360, 480)))
    (root / "synthetic-proof.png").write_bytes(image_bytes(size=(361, 480)))
    (root / "synthetic-source.png").write_bytes(image_bytes(size=(362, 480)))
    application.add_api_route("/__browser_smoke__", lambda: {
        "fixture": "isolated-browser-smoke", "date": today, "approvalReads": approval_reads,
    })
    for route in (
        "/", "/m", "/admin/settings", "/m/settings", "/synthetic/missing", "/m/synthetic/missing",
    ):
        application.add_api_route(route, lambda: FileResponse(dist / "index.html"), methods=["GET"])
    application.mount("/assets", StaticFiles(directory=dist / "assets"), name="smoke-assets")
    return application


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    args = parser.parse_args()
    root = args.root.resolve()
    dist = REPOSITORY_ROOT / "frontend" / "dist"
    application = create_smoke_app(root, dist)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        (root / "server.private.json").write_text(json.dumps({"port": listener.getsockname()[1]}))
        server = uvicorn.Server(uvicorn.Config(application, log_level="warning"))
        server.run(sockets=[listener])


if __name__ == "__main__":
    main()
