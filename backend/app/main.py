from __future__ import annotations

import asyncio
import logging
import os
import socket
import sqlite3
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from time import perf_counter
from uuid import uuid4

import httpx
from fastapi import FastAPI, Request, Response

from app.api.admin_directory import router as admin_directory_router
from app.api.approval_diagnostics import router as approval_diagnostics_router
from app.api.attendance_calendars import router as attendance_calendars_router
from app.api.auth import router as auth_router
from app.api.calculations import router as calculations_router
from app.api.health import router as health_router
from app.api.oa_reimbursements import router as oa_reimbursements_router
from app.api.oa_templates import router as oa_templates_router
from app.api.receipt_diagnostics import router as receipt_diagnostics_router
from app.api.receipt_keywords import router as receipt_keywords_router
from app.api.reimbursement_files import router as reimbursement_files_router
from app.api.reimbursement_submissions import router as reimbursement_submissions_router
from app.api.reimbursements import router as reimbursements_router
from app.api.request_diagnostics import router as request_diagnostics_router
from app.api.settings import router as settings_router
from app.core.config import Settings, get_settings
from app.core.errors import ApiError, error_response, install_error_handlers
from app.core.logging import configure_logging, safe_lifespan_failures
from app.core.request_diagnostics import (
    RequestDiagnostics,
    SystemIssue,
    diagnostic_exception_type,
    diagnostic_scope,
    record_diagnostic,
    set_diagnostic_identity,
)
from app.core.request_id import bind_request_id, request_id_from_header, reset_request_id
from app.database.session import create_database_engine, create_session_factory
from app.integrations.dingtalk.client import DingTalkOpenAPIClient, api_call_trigger
from app.integrations.dingtalk.storage import DingTalkStorageClient
from app.integrations.dingtalk.workflow import DingTalkWorkflowClient
from app.ocr.engine import FakeOcrEngine
from app.ocr.types import LocalOcrEngine
from app.services.calendar.attendance_calendar_sync import AttendanceCalendarSync
from app.services.department_directory import DepartmentDirectory
from app.services.dingtalk import DingTalkService
from app.services.excel_preview_tickets import NativeExcelPreviewFailures
from app.services.materials.file_coordination import SessionFileCoordinator
from app.services.materials.multipart_uploads import prepare_spool_directory
from app.services.materials.ocr_service import OcrService
from app.services.materials.reimbursement_ocr_state import install_ocr_recovery_diagnostics
from app.services.materials.reimbursement_quota import ReimbursementQuotaCoordinator
from app.services.materials.reimbursement_staging import ReimbursementStaging
from app.services.materials.temp_files import cleanup_expired_temp_files
from app.services.materials.warm_ocr_process import WarmOcrProcess
from app.services.oa.general_approval_browser import GeneralApprovalBrowser
from app.services.oa.oa_reimbursement import (
    DurableOAReimbursementWorker,
    OAReimbursementProcessor,
)
from app.services.oa.oa_submission_materials import SnapshotSubmissionMaterializer
from app.services.oa.oa_submission_state import DatabaseSubmissionState
from app.services.process_jobs import KillableProcessRunner
from app.services.readiness import database_schema_issue
from app.services.reimbursement.reimbursement_options_reader import ReimbursementOptionsReader
from app.services.sessions import (
    SessionCleanupGate,
    purge_expired_sessions,
    read_diagnostic_identity,
)
from app.services.submission.reimbursement_submission_cleanup import LinkedLocalFileMaintenance

logger = logging.getLogger(__name__)


def _reject_mock_dingtalk_request(_request: httpx.Request) -> httpx.Response:
    return httpx.Response(403, json={"code": "DINGTALK_MOCK_OFFLINE"})


def _diagnostic_preview_kind(route: str, request: Request) -> str | None:
    # Failed validation may leave arbitrary, untrusted path parameters.
    if route != "/api/reimbursements/drafts/{draft_id}/attachment-preview/{kind}":
        return None
    kind = request.path_params.get("kind")
    return kind if kind in ("excel", "bundle") else None


def create_app(
    settings: Settings | None = None,
    *,
    dingtalk_transport: httpx.AsyncBaseTransport | None = None,
    dingtalk_upload_transport: httpx.AsyncBaseTransport | None = None,
    ocr_engine: LocalOcrEngine | None = None,
) -> FastAPI:
    runtime_settings = settings or get_settings()
    configure_logging(runtime_settings.log_level)
    if ocr_engine is not None and ocr_engine.is_fake and runtime_settings.app_env == "production":
        raise ValueError("A fake OCR engine cannot be injected in production")
    reimbursement_staging = ReimbursementStaging(
        runtime_settings.reimbursement_staging_dir,
        max_object_bytes=runtime_settings.upload_max_file_bytes,
    )
    database_engine = create_database_engine(runtime_settings.database_url)
    request_diagnostics = RequestDiagnostics(
        runtime_settings.database_filename, employee_secret=runtime_settings.session_secret,
    )
    database_session_factory = create_session_factory(database_engine)
    install_ocr_recovery_diagnostics(database_session_factory, request_diagnostics)
    calendar_sync = AttendanceCalendarSync(
        database_session_factory, enabled=runtime_settings.attendance_calendar_sync_enabled,
        diagnostics=request_diagnostics,
    )
    reimbursement_quota = ReimbursementQuotaCoordinator(
        database_engine,
        reimbursement_staging,
        max_bytes=runtime_settings.reimbursement_staging_max_bytes,
        cleanup_corp_id=runtime_settings.dingtalk_corp_id,
    )
    if runtime_settings.app_env == "development" and runtime_settings.auth_mock_enabled:
        if dingtalk_transport is None:
            dingtalk_transport = httpx.MockTransport(_reject_mock_dingtalk_request)
        if dingtalk_upload_transport is None:
            dingtalk_upload_transport = httpx.MockTransport(_reject_mock_dingtalk_request)
    dingtalk_client = DingTalkOpenAPIClient(runtime_settings, transport=dingtalk_transport)
    dingtalk_service = DingTalkService(dingtalk_client)
    department_directory = DepartmentDirectory(database_session_factory, dingtalk_service)
    dingtalk_workflow = DingTalkWorkflowClient(dingtalk_client)
    dingtalk_storage = DingTalkStorageClient(
        dingtalk_client,
        runtime_settings,
        upload_transport=dingtalk_upload_transport,
    )
    session_cleanup_gate = SessionCleanupGate(runtime_settings.session_cleanup_interval_seconds)
    file_coordinator = SessionFileCoordinator(
        file_wait_seconds=runtime_settings.file_operation_wait_seconds,
        upload_wait_seconds=runtime_settings.upload_admission_wait_seconds,
    )
    if runtime_settings.ocr_fake_enabled:
        ocr_engine = ocr_engine or FakeOcrEngine()
    warm_ocr_process = WarmOcrProcess()
    process_runner = KillableProcessRunner(
        warm_ocr_process,
        admission_timeout_seconds=runtime_settings.ocr_queue_wait_seconds,
        max_waiters=runtime_settings.ocr_queue_max_waiters,
    )
    # One bounded image/PDF validation process may overlap the single OCR
    # process. Validation retains its 512 MiB profile and never loads models.
    file_validation_runner = KillableProcessRunner(
        admission_timeout_seconds=runtime_settings.process_job_admission_wait_seconds
    )
    bundle_preview_runner = KillableProcessRunner(max_waiters=0)
    ocr_service = OcrService(runtime_settings, ocr_engine, process_runner)
    oa_worker_id = f"{socket.gethostname()[:48]}:{os.getpid()}:{uuid4().hex}"
    oa_materializer = SnapshotSubmissionMaterializer(
        workflow=dingtalk_workflow,
        staging=reimbursement_staging,
        excel_template_path=runtime_settings.excel_template_path,
        file_worker_limits=runtime_settings.file_worker_limits,
        approval_url_factory=runtime_settings.dingtalk_approval_url,
    )
    oa_submission_state = DatabaseSubmissionState(
        corp_id=runtime_settings.dingtalk_corp_id,
        session_factory=database_session_factory,
        worker_id=oa_worker_id,
        quota=reimbursement_quota,
        staging=reimbursement_staging,
        materializer=oa_materializer,
        diagnostics=request_diagnostics,
        generated_reservation_seconds=max(
            runtime_settings.dingtalk_oa_worker_lease_seconds * 2,
            int(runtime_settings.dingtalk_storage_upload_timeout_seconds) + 60,
        ),
    )
    oa_processor = OAReimbursementProcessor(
        state=oa_submission_state,
        materializer=oa_materializer,
        workflow=dingtalk_workflow,
        storage=dingtalk_storage,
        lease_seconds=runtime_settings.dingtalk_oa_worker_lease_seconds,
        retry_base_seconds=runtime_settings.dingtalk_oa_worker_retry_base_seconds,
        retry_max_seconds=runtime_settings.dingtalk_oa_worker_retry_max_seconds,
        reconciliation_seconds=runtime_settings.dingtalk_oa_worker_reconciliation_seconds,
    )
    oa_maintenance = LinkedLocalFileMaintenance(
        corp_id=runtime_settings.dingtalk_corp_id,
        session_factory=database_session_factory,
        staging=reimbursement_staging,
    )
    oa_worker = DurableOAReimbursementWorker(
        worker_id=oa_worker_id,
        state=oa_submission_state,
        processor=oa_processor,
        maintenance=oa_maintenance,
        lease_seconds=runtime_settings.dingtalk_oa_worker_lease_seconds,
        poll_interval_seconds=runtime_settings.dingtalk_oa_worker_poll_interval_seconds,
        diagnostics=request_diagnostics,
    )

    def cleanup_retired_reimbursements(draft_id: str | None = None) -> None:
        try:
            reclaimed = reimbursement_quota.reclaim_retired_draft_files(
                ocr_timeout_seconds=runtime_settings.ocr_operation_timeout_seconds,
                draft_id=draft_id,
            )
        except Exception as exc:
            logger.error(
                "Retired reimbursement file cleanup failed",
                extra={"exception_type": type(exc).__name__},
            )
            return
        if reclaimed:
            logger.info(
                "Reclaimed retired reimbursement files", extra={"reclaimed_count": reclaimed}
            )

    def cleanup_expired_reimbursements() -> None:
        failure: Exception | None = None

        def remember_failure(error: Exception) -> None:
            nonlocal failure
            failure = error

        try:
            reclaimed = reimbursement_quota.reclaim_expired(on_failure=remember_failure)
        except Exception as exc:
            logger.error(
                "Reimbursement staging cleanup failed",
                extra={"exception_type": type(exc).__name__},
            )
            request_diagnostics.observe_system(
                SystemIssue.STAGING_CLEANUP, failed=True, reason=diagnostic_exception_type(exc),
            )
            return
        request_diagnostics.observe_system(
            SystemIssue.STAGING_CLEANUP, failed=failure is not None,
            reason=diagnostic_exception_type(failure) if failure is not None else None,
        )
        if reclaimed:
            logger.info(
                "Reclaimed expired reimbursement staging records",
                extra={"reclaimed_count": reclaimed},
            )

    def cleanup_interrupted_reimbursements() -> None:
        try:
            reclaimed = reimbursement_quota.reclaim_interrupted_local_writes()
        except Exception as exc:
            logger.error(
                "Interrupted reimbursement staging cleanup failed",
                extra={"exception_type": type(exc).__name__},
            )
            return
        if reclaimed:
            logger.info(
                "Reclaimed interrupted reimbursement staging records",
                extra={"reclaimed_count": reclaimed},
            )

    def cleanup_temporary_files(*, startup: bool = False) -> None:
        try:
            cleanup_expired_temp_files(runtime_settings, file_coordinator)
        except Exception as exc:
            request_diagnostics.observe_system(
                SystemIssue.TEMP_FILE_CLEANUP, failed=True, reason=diagnostic_exception_type(exc),
            )
            if startup:
                try:
                    request_diagnostics.flush()
                except (OSError, sqlite3.Error):
                    logger.warning("Temporary-file cleanup diagnostic could not be written")
                raise
            logger.error(
                "Periodic temporary-file cleanup failed",
                extra={"exception_type": type(exc).__name__},
            )
        else:
            request_diagnostics.observe_system(SystemIssue.TEMP_FILE_CLEANUP, failed=False)

    async def periodic_temp_cleanup(stop: asyncio.Event) -> None:
        next_expiry_cleanup = perf_counter() + runtime_settings.temp_cleanup_interval_seconds
        while not stop.is_set():
            try:
                await asyncio.wait_for(
                    stop.wait(),
                    timeout=min(30, runtime_settings.temp_cleanup_interval_seconds),
                )
            except TimeoutError:
                await asyncio.to_thread(cleanup_retired_reimbursements)
                if perf_counter() < next_expiry_cleanup:
                    continue
                await asyncio.to_thread(cleanup_temporary_files)
                await asyncio.to_thread(cleanup_expired_reimbursements)
                next_expiry_cleanup = (
                    perf_counter() + runtime_settings.temp_cleanup_interval_seconds
                )

    async def stop_background_task(
        stop: asyncio.Event,
        task: asyncio.Task[None],
    ) -> None:
        stop.set()
        try:
            await asyncio.wait_for(task, timeout=5)
        except TimeoutError:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        async with AsyncExitStack() as resources:
            resources.callback(database_engine.dispose)
            resources.push_async_callback(dingtalk_client.close)
            resources.push_async_callback(dingtalk_storage.close)
            resources.push_async_callback(warm_ocr_process.close)
            resources.push_async_callback(process_runner.close)
            resources.push_async_callback(file_validation_runner.close)
            resources.push_async_callback(bundle_preview_runner.close)
            resources.push_async_callback(ocr_service.close)

            Path(runtime_settings.temp_dir).mkdir(parents=True, exist_ok=True, mode=0o700)
            prepare_spool_directory(runtime_settings)
            reimbursement_staging.prepare()
            if issue := database_schema_issue(database_engine):
                raise RuntimeError(
                    f"Invalid database schema ({issue}). Check migrations and backup integrity "
                    "before restarting."
                )
            cleanup_temporary_files(startup=True)
            cleanup_interrupted_reimbursements()
            cleanup_retired_reimbursements()
            cleanup_expired_reimbursements()
            with database_session_factory() as database:
                purge_expired_sessions(database)
            session_cleanup_gate.mark_completed()
            try:
                await ocr_service.ensure_ready()
            except Exception as exc:
                request_diagnostics.observe_system(
                    SystemIssue.OCR_STARTUP, failed=True, reason=diagnostic_exception_type(exc),
                )
                try:
                    await asyncio.to_thread(request_diagnostics.flush)
                except (OSError, sqlite3.Error):
                    logger.warning("OCR startup diagnostic could not be written")
                raise
            if runtime_settings.ocr_enabled and (
                runtime_settings.app_env == "production" or (ocr_engine and ocr_engine.is_fake)
            ):
                request_diagnostics.observe_system(SystemIssue.OCR_STARTUP, failed=False)
            diagnostics_stop = asyncio.Event()
            diagnostics_task = asyncio.create_task(request_diagnostics.run(diagnostics_stop))
            resources.callback(request_diagnostics.close)
            resources.push_async_callback(
                stop_background_task, diagnostics_stop, diagnostics_task
            )
            resources.push_async_callback(department_directory.close)
            if runtime_settings.attendance_calendar_sync_enabled:
                calendar_stop = asyncio.Event()
                calendar_task = asyncio.create_task(calendar_sync.run(calendar_stop))
                resources.push_async_callback(
                    stop_background_task, calendar_stop, calendar_task
                )
            cleanup_stop = asyncio.Event()
            cleanup_task = asyncio.create_task(periodic_temp_cleanup(cleanup_stop))
            resources.push_async_callback(
                stop_background_task,
                cleanup_stop,
                cleanup_task,
            )
            if runtime_settings.dingtalk_oa_worker_enabled:
                oa_worker_stop = asyncio.Event()
                oa_worker_task = asyncio.create_task(oa_worker.run(oa_worker_stop))
                resources.push_async_callback(
                    stop_background_task,
                    oa_worker_stop,
                    oa_worker_task,
                )
            yield

    application = FastAPI(
        title="DingTalk Travel Reimbursement API",
        version="0.2.0",
        docs_url="/api/docs" if runtime_settings.app_env != "production" else None,
        openapi_url="/api/openapi.json" if runtime_settings.app_env != "production" else None,
        lifespan=lifespan,
    )
    application.add_middleware(safe_lifespan_failures)
    application.state.settings = runtime_settings
    application.state.request_diagnostics = request_diagnostics
    application.state.database_engine = database_engine
    application.state.database_session_factory = database_session_factory
    application.state.attendance_calendar_sync = calendar_sync
    application.state.dingtalk_service = dingtalk_service
    application.state.department_directory = department_directory
    application.state.dingtalk_client = dingtalk_client
    application.state.dingtalk_workflow = dingtalk_workflow
    application.state.general_approval_browser = GeneralApprovalBrowser()
    application.state.enterprise_approval_directory_lock = asyncio.Lock()
    application.state.reimbursement_options_reader = ReimbursementOptionsReader()
    application.state.native_excel_preview_failures = NativeExcelPreviewFailures()
    application.state.approval_diagnostics_lock = asyncio.Lock()
    application.state.dingtalk_storage = dingtalk_storage
    application.state.reimbursement_staging = reimbursement_staging
    application.state.reimbursement_quota = reimbursement_quota
    application.state.cleanup_retired_reimbursements = cleanup_retired_reimbursements
    application.state.session_cleanup_gate = session_cleanup_gate
    application.state.ocr_service = ocr_service
    application.state.process_runner = process_runner
    application.state.file_validation_runner = file_validation_runner
    application.state.bundle_preview_runner = bundle_preview_runner
    application.state.file_coordinator = file_coordinator
    application.state.oa_reimbursement_materializer = oa_materializer
    application.state.oa_reimbursement_state = oa_submission_state
    application.state.oa_reimbursement_processor = oa_processor
    application.state.oa_reimbursement_maintenance = oa_maintenance
    application.state.oa_reimbursement_worker = oa_worker

    @application.middleware("http")
    async def request_context(request: Request, call_next) -> Response:
        request_id = request_id_from_header(request.headers.get("X-Request-ID"))
        request.state.request_id = request_id
        token = bind_request_id(request_id)
        trigger = {
            "/api/auth/dingtalk": "login",
            "/api/oa/general-approvals": "approval_browse",
            "/api/oa/travel-approvals": "approval_browse",
            "/api/oa/reimbursements/options": "display_options",
        }.get(request.url.path, "business_request")
        usage_token = api_call_trigger.set(trigger)
        started_at = perf_counter()
        status_code: int | None = None
        ocr_cancelled = False
        guarded_route: str | None = None
        diagnostics_request = request.url.path.startswith("/api/admin/diagnostics/request-logs/")
        request_store = None if diagnostics_request else request_diagnostics
        with diagnostic_scope(request_store, request_id):
            try:
                path_parts = request.url.path.split("/")
                if (
                    len(path_parts) == 6
                    and path_parts[1:4] == ["api", "reimbursements", "drafts"]
                    and path_parts[4]
                    and path_parts[5] == "files"
                ):
                    guarded_route = "/api/reimbursements/drafts/{draft_id}/files"
                elif request.url.path == "/api/admin/receipts/diagnose":
                    guarded_route = "/api/admin/receipts/diagnose"

                if request.method == "POST" and guarded_route:
                    declared_length = request.headers.get("Content-Length")
                    if declared_length:
                        early_response = None
                        try:
                            if int(declared_length) > runtime_settings.upload_max_request_bytes:
                                early_response = error_response(
                                    request, "REQUEST_TOO_LARGE", "上传请求体超过限制", 413
                                )
                        except ValueError:
                            early_response = error_response(
                                request, "MALFORMED_REQUEST", "请求长度无效", 400
                            )
                        if early_response is not None:
                            set_diagnostic_identity(
                                *await asyncio.to_thread(read_diagnostic_identity, request)
                            )
                            status_code = early_response.status_code
                            return early_response
                    received_bytes = 0
                    original_receive = request._receive

                    async def limited_receive():
                        nonlocal received_bytes
                        message = await original_receive()
                        if message.get("type") == "http.request":
                            received_bytes += len(message.get("body", b""))
                            if received_bytes > runtime_settings.upload_max_request_bytes:
                                raise ApiError("REQUEST_TOO_LARGE", "上传请求体超过限制", 413)
                        return message

                    request._receive = limited_receive
                response = await call_next(request)
                response.headers["X-Request-ID"] = request_id
                status_code = response.status_code
                return response
            except asyncio.CancelledError:
                stages = getattr(request.state, "ocr_stages", None)
                if stages is not None:
                    ocr_cancelled = True
                    if stages.active:
                        stages.stop_worker(started_at, perf_counter(), "cancelled")
                    request.state.diagnostic_error_code = "OCR_CANCELLED"
                raise
            except Exception as exc:
                status_code = 500
                request.state.diagnostic_exception_type = diagnostic_exception_type(exc)
                stages = getattr(request.state, "ocr_stages", None)
                request.state.diagnostic_error_code = (
                    "OCR_CANCELLED"
                    if stages is not None and any(
                        timing["outcome"] == "cancelled" for timing in stages.entries()
                    )
                    else "INTERNAL_ERROR"
                )
                raise
            finally:
                try:
                    if status_code is not None or ocr_cancelled:
                        route = getattr(request.scope.get("route"), "path", None) or guarded_route
                        if (
                            route and request.url.path.startswith("/api/")
                            and not route.startswith("/api/")
                        ):
                            route = "/api" + route
                        duration = round((perf_counter() - started_at) * 1000, 2)
                        code = getattr(request.state, "diagnostic_error_code", None)
                        if route and route.startswith("/api/"):
                            stages = getattr(request.state, "ocr_stages", None)
                            record_diagnostic(
                                "http", operation=route, method=request.method,
                                status=status_code, durationMs=duration, errorCode=code,
                                _previewKind=_diagnostic_preview_kind(route, request),
                                exceptionType=getattr(
                                    request.state, "diagnostic_exception_type", None,
                                ),
                                incompleteReasons=getattr(
                                    request.state, "diagnostic_incomplete_reasons", None,
                                ),
                                ocrStages=(stages.entries() or None) if stages else None,
                                **getattr(request.state, "diagnostic_upstream", {}),
                            )
                        logger.info(
                            "Request completed",
                            extra={
                                "method": request.method,
                                "path": route or "(unmatched)",
                                "status_code": status_code,
                                "duration_ms": duration,
                                "error_code": code,
                            },
                        )
                finally:
                    api_call_trigger.reset(usage_token)
                    reset_request_id(token)

    install_error_handlers(application)
    application.include_router(health_router, prefix="/api")
    application.include_router(auth_router, prefix="/api")
    application.include_router(receipt_keywords_router, prefix="/api")
    application.include_router(receipt_diagnostics_router, prefix="/api")
    application.include_router(settings_router, prefix="/api")
    application.include_router(admin_directory_router, prefix="/api")
    application.include_router(attendance_calendars_router, prefix="/api")
    application.include_router(calculations_router, prefix="/api")
    application.include_router(oa_templates_router, prefix="/api")
    application.include_router(oa_reimbursements_router, prefix="/api")
    application.include_router(approval_diagnostics_router, prefix="/api")
    application.include_router(reimbursements_router, prefix="/api")
    application.include_router(reimbursement_files_router, prefix="/api")
    application.include_router(reimbursement_submissions_router, prefix="/api")
    application.include_router(request_diagnostics_router, prefix="/api")
    return application


app = create_app()
