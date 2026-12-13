from __future__ import annotations

from collections.abc import Awaitable
from datetime import timedelta
from typing import Annotated, Literal, TypeVar
from urllib.parse import quote

import anyio
from fastapi import APIRouter, Depends, Header, Path, Query, Request, status
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings
from app.core.errors import ApiError, internal_api_error
from app.core.ocr_stages import capture_ocr_stages
from app.core.request_diagnostics import set_diagnostic_identity
from app.core.request_id import request_id_for
from app.database.session import get_db
from app.models.reimbursement import ReimbursementAttachmentKind, ReimbursementDraftFileRole
from app.models.session import UserSession, utc_now
from app.schemas.common import binary_responses, json_responses, single_file_upload, success
from app.schemas.material_details import MaterialEdits
from app.schemas.reimbursements import DraftRevisionRequest, ReimbursementDraftInput
from app.schemas.responses import DraftFileListData, DraftFileMutationData
from app.services.document_preview import generate_document_preview
from app.services.excel_generator import XLSX_MEDIA_TYPE, WorkbookResult, content_disposition
from app.services.excel_preview_tickets import (
    ExpiredExcelPreviewTicket,
    InvalidExcelPreviewTicket,
    issue_excel_preview_ticket,
    verify_excel_preview_ticket,
)
from app.services.materials.file_coordination import (
    SessionFileCoordinator,
    SessionFilesRetired,
    UploadBusy,
)
from app.services.materials.material_deadline import material_deadline
from app.services.materials.multipart_uploads import parse_upload_files
from app.services.materials.ocr_service import OcrService
from app.services.materials.reimbursement_evidence import (
    active_draft_originals,
    verify_draft_originals,
)
from app.services.materials.reimbursement_files import (
    begin_draft_file_delete,
    begin_draft_files_clear,
    complete_draft_file_delete,
    complete_draft_files_clear,
    list_draft_files,
    map_reimbursement_storage_error,
    persist_draft_upload,
    read_draft_file_content,
    recognize_draft_file,
    require_previewable_draft_file,
    serialize_draft_file,
    update_draft_file,
    validate_expense_source_conversion,
)
from app.services.materials.reimbursement_quota import (
    ReimbursementQuotaCoordinator,
    ReimbursementQuotaError,
)
from app.services.materials.reimbursement_staging import (
    ReimbursementStaging,
    ReimbursementStagingError,
)
from app.services.materials.temp_files import close_upload_file, new_upload_budget
from app.services.oa.general_approvals import verify_general_approvals
from app.services.oa.oa_template_profiles import load_fresh_submission_catalog
from app.services.pdf_preview import read_pdf_preview_layout_worker, render_pdf_preview_page_worker
from app.services.process_jobs import (
    KillableProcessRunner,
    ProcessJobBusy,
    ProcessJobResourceLimit,
    ProcessJobTimeout,
)
from app.services.reimbursement.general_reimbursement import refresh_general_catalog
from app.services.reimbursement.reimbursement_approval_scope import verify_delegated_saved_approvals
from app.services.reimbursement.reimbursement_context import (
    get_reimbursement_reader,
    get_reimbursement_session,
    require_reimbursement_csrf,
    restore_reimbursement_context,
)
from app.services.reimbursement.reimbursement_drafts import (
    draft_actor,
    history_draft_actor,
    require_owned_draft,
    require_previewable_draft,
)
from app.services.reimbursement.reimbursement_preview import (
    generate_draft_bundle_preview,
    generate_draft_excel_preview,
)
from app.services.sessions import (
    CurrentSession,
    SessionIdentity,
    deserialize_departments,
    get_current_session,
    require_fresh_active_file_session,
)

router = APIRouter(tags=["reimbursement-files"])
_EXCEL_PREVIEW_TICKET_LIFETIME = timedelta(seconds=60)


class StrictRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class UpdateDraftFileRequest(StrictRequest):
    expected_revision: int = Field(alias="expectedRevision", ge=1, strict=True)
    role: ReimbursementDraftFileRole | None = None
    attachment_kind: ReimbursementAttachmentKind | None = Field(
        default=None, alias="attachmentKind"
    )
    name: str | None = Field(default=None, min_length=1, max_length=255)
    material_edits: MaterialEdits | None = Field(default=None, alias="materialEdits")

    @model_validator(mode="after")
    def require_change(self) -> UpdateDraftFileRequest:
        fields = (self.role, self.name, self.attachment_kind, self.material_edits)
        if all(value is None for value in fields):
            raise ValueError("at least one file field must be supplied")
        return self


class DraftFileOcrRequest(DraftRevisionRequest):
    trip_year: int | None = Field(default=None, alias="tripYear", ge=2000, le=2100)
    allow_upload_overlap: bool = Field(default=False, alias="allowUploadOverlap", strict=True)


def _require_multipart(request: Request) -> None:
    content_type = request.headers.get("Content-Type", "")
    if not content_type.lower().startswith("multipart/form-data"):
        raise ApiError("MALFORMED_MULTIPART", "上传请求必须使用 multipart/form-data", 400)


@router.get(
    "/reimbursements/drafts/{draft_id}/files", response_model=None,
    responses=json_responses(200, DraftFileListData, 401, 403, 404, 409),
)
def get_files(
    draft_id: str,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(get_reimbursement_reader)],
    history: bool = False,
) -> dict[str, object]:
    # Keep the file list and its draft revision in one SQLite read snapshot.
    database.connection().exec_driver_sql("BEGIN")
    revision, files, pending_uploads = list_draft_files(
        database,
        draft_id=draft_id,
        actor=history_draft_actor(database, current, draft_id) if history else draft_actor(current),
        history=history,
    )
    return success(
        {
            "draftId": draft_id,
            "revision": revision,
            "items": [
                serialize_draft_file(
                    item,
                    ocr_timeout_seconds=(request.app.state.settings.ocr_operation_timeout_seconds),
                )
                for item in files
            ],
            **({"pendingUploads": pending_uploads} if pending_uploads else {}),
        }
    )


@router.post(
    "/reimbursements/drafts/{draft_id}/files",
    status_code=status.HTTP_201_CREATED,
    openapi_extra=single_file_upload(),
    response_model=None,
    responses=json_responses(201, DraftFileMutationData, 401, 403, 404, 409, 413, 422),
)
async def upload_file(
    draft_id: str,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_reimbursement_csrf)],
    expected_revision: Annotated[int, Query(alias="expectedRevision", ge=1)],
    role: Annotated[
        ReimbursementDraftFileRole,
        Query(),
    ] = ReimbursementDraftFileRole.EXPENSE_SOURCE,
    attachment_kind: Annotated[
        ReimbursementAttachmentKind, Query(alias="attachmentKind")
    ] = ReimbursementAttachmentKind.OTHER,
    auto_classify: Annotated[bool, Query(alias="autoClassify")] = False,
    manual_itinerary_association: Annotated[
        bool, Query(alias="manualItineraryAssociation")
    ] = False,
    upload_operation_id: Annotated[
        str | None, Query(alias="uploadOperationId", pattern=r"^[0-9a-f]{32}$")
    ] = None,
) -> dict[str, object]:
    _require_multipart(request)
    actor = draft_actor(current)
    # Reject inaccessible drafts before consuming the multipart stream, then
    # release the auth read transaction before parsing and worker I/O.
    draft = require_owned_draft(database, draft_id=draft_id, actor=actor, mutable=True)
    if draft.revision != expected_revision:
        raise ApiError(
            "REIMBURSEMENT_DRAFT_REVISION_CONFLICT",
            "报销内容版本已更新，请刷新后重试",
            409,
        )
    session_id_hash = current.record.session_id_hash
    database.rollback()

    settings: Settings = request.app.state.settings
    session_factory: sessionmaker[Session] = request.app.state.database_session_factory
    quota: ReimbursementQuotaCoordinator = request.app.state.reimbursement_quota
    staging: ReimbursementStaging = request.app.state.reimbursement_staging
    process_runner: KillableProcessRunner = request.app.state.file_validation_runner
    coordinator: SessionFileCoordinator = request.app.state.file_coordinator
    uploads = []
    try:
        async with material_deadline("upload"), coordinator.async_upload_lease(session_id_hash):
            require_fresh_active_file_session(session_factory, settings, session_id_hash)
            budget = new_upload_budget(settings, session_id_hash, 1)
            uploads = await parse_upload_files(
                request.headers,
                request.stream(),
                settings,
                budget,
            )
            result = await persist_draft_upload(
                upload=uploads[0],
                actor=actor,
                draft_id=draft_id,
                expected_revision=expected_revision,
                processing_role=role,
                attachment_kind=attachment_kind,
                auto_classify=auto_classify,
                manual_itinerary_association=manual_itinerary_association,
                upload_operation_id=upload_operation_id,
                settings=settings,
                session_factory=session_factory,
                quota=quota,
                staging=staging,
                process_runner=process_runner,
            )
    except SessionFilesRetired as exc:
        raise ApiError("UNAUTHORIZED", "登录状态已失效，请重新进入", 401) from exc
    except UploadBusy as exc:
        raise ApiError("UPLOAD_BUSY", "上传服务繁忙，请稍后重试", 429) from exc
    except (ReimbursementQuotaError, ReimbursementStagingError) as exc:
        raise map_reimbursement_storage_error(exc) from exc
    finally:
        for upload in uploads:
            close_upload_file(upload)

    return success(
        {
            "draftId": draft_id,
            "revision": result.revision,
            "file": serialize_draft_file(result.file),
        }
    )


@router.get(
    "/reimbursements/drafts/{draft_id}/files/{file_id}/content", response_class=Response,
    responses=binary_responses("application/pdf", "image/png", "image/jpeg"),
)
def preview_file(
    draft_id: str,
    file_id: str,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(get_reimbursement_reader)],
) -> Response:
    actor = draft_actor(current)
    try:
        file, content = read_draft_file_content(
            database,
            actor=actor,
            draft_id=draft_id,
            file_id=file_id,
            staging=request.app.state.reimbursement_staging,
        )
    except ReimbursementStagingError as exc:
        raise map_reimbursement_storage_error(exc) from exc
    return Response(
        content=content,
        media_type=file.media_type,
        headers={
            "Content-Disposition": (
                f"inline; filename=receipt.{file.extension.lstrip('.')}; "
                f"filename*=UTF-8''{quote(file.original_name, safe='')}"
            ),
            "Cache-Control": "no-store, private",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox",
        },
    )


async def _cancel_preview_on_disconnect(request: Request, scope: anyio.CancelScope) -> None:
    while (await request.receive())["type"] != "http.disconnect":
        pass
    scope.cancel()


_PreviewResult = TypeVar("_PreviewResult")


async def _render_until_disconnect(
    request: Request, render: Awaitable[_PreviewResult], cancelled: ApiError,
) -> _PreviewResult:
    failure: Exception | None = None
    async with anyio.create_task_group() as tasks:
        tasks.start_soon(_cancel_preview_on_disconnect, request, tasks.cancel_scope)
        try:
            return await render
        except Exception as exc:
            # Keep the render error available for the existing HTTP error mapping.
            failure = exc
        finally:
            tasks.cancel_scope.cancel()
    if failure is not None:
        raise failure
    raise cancelled


async def _run_pdf_preview(
    draft_id: str,
    file_id: str,
    request: Request,
    database: Session,
    current: CurrentSession,
    page_number: int | None = None,
) -> dict:
    login = SessionIdentity.from_record(current.record)
    actor = draft_actor(current)
    try:
        file, content = read_draft_file_content(
            database,
            actor=actor,
            draft_id=draft_id,
            file_id=file_id,
            staging=request.app.state.reimbursement_staging,
        )
    except ReimbursementStagingError as exc:
        raise map_reimbursement_storage_error(exc) from exc
    if file.media_type != "application/pdf":
        raise ApiError("UNSUPPORTED_FILE_TYPE", "只有 PDF 文件可以按页预览", 415)

    # Do not retain a SQLite read transaction while native rendering runs.
    database.rollback()
    settings: Settings = request.app.state.settings
    runner = request.app.state.file_validation_runner
    render = (
        runner.run(
            read_pdf_preview_layout_worker, content, settings.file_worker_limits,
            timeout_seconds=settings.image_validation_timeout_seconds,
        )
        if page_number is None
        else runner.run(
            render_pdf_preview_page_worker, content, page_number, settings.file_worker_limits,
            timeout_seconds=settings.image_validation_timeout_seconds,
        )
    )
    try:
        result = await _render_until_disconnect(
            request, render, ApiError("PDF_PREVIEW_CANCELLED", "已取消 PDF 预览", 499),
        )
    except ProcessJobBusy as exc:
        raise ApiError("PDF_PREVIEW_BUSY", "PDF 预览服务繁忙，请稍后重试", 429) from exc
    except ProcessJobTimeout as exc:
        raise ApiError("PDF_PREVIEW_TIMEOUT", "PDF 页面生成超时，请重试", 504) from exc
    except ProcessJobResourceLimit as exc:
        raise ApiError(
            "PDF_PREVIEW_RESOURCE_LIMIT",
            "PDF 兼容预览进程暂时失败，可返回快速预览或稍后再试",
            422,
        ) from exc
    login.require_active(database)
    require_previewable_draft_file(database, actor=actor, draft_id=draft_id, file_id=file_id)

    if not isinstance(result, dict) or not result.get("ok"):
        if isinstance(result, dict):
            raise ApiError(
                str(result.get("code", "PDF_PREVIEW_FAILED")),
                str(result.get("message", "PDF 页面暂时无法生成，请重试")),
                int(result.get("status", 422)),
            )
        raise ApiError("PDF_PREVIEW_FAILED", "PDF 页面暂时无法生成，请重试", 422)
    return result


@router.get("/reimbursements/drafts/{draft_id}/files/{file_id}/preview/layout")
async def preview_pdf_layout(
    draft_id: str,
    file_id: str,
    request: Request,
    response: Response,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(get_reimbursement_session)],
):
    result = await _run_pdf_preview(draft_id, file_id, request, database, current)
    response.headers["Cache-Control"] = "no-store, private"
    return success(result["pages"])


@router.get(
    "/reimbursements/drafts/{draft_id}/files/{file_id}/preview/pages/{page_number}",
    response_class=Response, responses=binary_responses("image/png"),
)
async def preview_pdf_page(
    draft_id: str,
    file_id: str,
    page_number: Annotated[int, Path(ge=1, le=30)],
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(get_reimbursement_session)],
) -> Response:
    result = await _run_pdf_preview(draft_id, file_id, request, database, current, page_number)
    rendered = result.get("content")
    page_count = result.get("pageCount")
    if (
        not isinstance(rendered, bytes)
        or not rendered.startswith(b"\x89PNG\r\n\x1a\n")
        or isinstance(page_count, bool)
        or not isinstance(page_count, int)
        or page_count < page_number
        or page_count > 30
    ):
        raise ApiError("PDF_PREVIEW_FAILED", "PDF 页面暂时无法生成，请重试", 422)
    return Response(
        content=rendered,
        media_type="image/png",
        headers={
            "Content-Disposition": f"inline; filename=receipt-page-{page_number}.png",
            "Cache-Control": "no-store, private",
            "X-Content-Type-Options": "nosniff",
            "X-PDF-Page-Count": str(page_count),
            "X-PDF-Page-Number": str(page_number),
        },
    )


@router.patch(
    "/reimbursements/drafts/{draft_id}/files/{file_id}", response_model=None,
    responses=json_responses(200, DraftFileMutationData, 401, 403, 404, 409, 422),
)
async def patch_file(
    draft_id: str,
    file_id: str,
    body: UpdateDraftFileRequest,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_reimbursement_csrf)],
) -> dict[str, object]:
    # Conversion rolls back the read transaction before file validation.
    actor = draft_actor(current)
    if body.role is ReimbursementDraftFileRole.EXPENSE_SOURCE:
        await validate_expense_source_conversion(
            database=database,
            actor=actor,
            draft_id=draft_id,
            file_id=file_id,
            expected_revision=body.expected_revision,
            settings=request.app.state.settings,
            staging=request.app.state.reimbursement_staging,
            process_runner=request.app.state.file_validation_runner,
        )
    result = update_draft_file(
        database,
        actor=actor,
        draft_id=draft_id,
        file_id=file_id,
        expected_revision=body.expected_revision,
        processing_role=body.role,
        attachment_kind=body.attachment_kind,
        original_name=body.name,
        edits=body.material_edits,
        settings=request.app.state.settings,
    )
    return success(
        {
            "draftId": draft_id,
            "revision": result.revision,
            "file": serialize_draft_file(result.file),
        }
    )


@router.delete("/reimbursements/drafts/{draft_id}/files/{file_id}")
async def delete_file(
    draft_id: str,
    file_id: str,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_reimbursement_csrf)],
    expected_revision: Annotated[int, Query(alias="expectedRevision", ge=1)],
) -> dict[str, object]:
    actor = draft_actor(current)
    deletion = begin_draft_file_delete(
        database,
        actor=actor,
        draft_id=draft_id,
        file_id=file_id,
        expected_revision=expected_revision,
        settings=request.app.state.settings,
    )
    try:
        revision = await complete_draft_file_delete(
            deletion=deletion,
            actor=actor,
            session_factory=request.app.state.database_session_factory,
            staging=request.app.state.reimbursement_staging,
        )
    except ReimbursementStagingError as exc:
        raise map_reimbursement_storage_error(exc) from exc
    return success(
        {
            "draftId": draft_id,
            "revision": revision,
            "deletedFileId": file_id,
        }
    )


@router.post("/reimbursements/drafts/{draft_id}/files/clear")
async def clear_files(
    draft_id: str,
    body: DraftRevisionRequest,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_reimbursement_csrf)],
) -> dict[str, object]:
    actor = draft_actor(current)
    revision, deletions = begin_draft_files_clear(
        database,
        actor=actor,
        draft_id=draft_id,
        expected_revision=body.expected_revision,
        settings=request.app.state.settings,
    )
    try:
        await complete_draft_files_clear(
            deletions=deletions,
            actor=actor,
            session_factory=request.app.state.database_session_factory,
            staging=request.app.state.reimbursement_staging,
        )
    except ReimbursementStagingError as exc:
        raise map_reimbursement_storage_error(exc) from exc
    return success(
        {
            "draftId": draft_id,
            "revision": revision,
            "deletedFileIds": [item.file_id for item in deletions],
        }
    )


@router.post(
    "/reimbursements/drafts/{draft_id}/files/{file_id}/ocr", response_model=None,
    responses=json_responses(200, DraftFileMutationData, 401, 403, 404, 409, 422),
)
async def recognize_file(
    draft_id: str,
    file_id: str,
    body: DraftFileOcrRequest,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_reimbursement_csrf)],
) -> dict[str, object]:
    actor = draft_actor(current)
    # The durable OCR service opens short transactions around state changes;
    # do not retain the authentication read transaction during OCR.
    database.rollback()
    ocr_service: OcrService = request.app.state.ocr_service
    with capture_ocr_stages() as stages:
        request.state.ocr_stages = stages
        result = await recognize_draft_file(
            actor=actor,
            draft_id=draft_id,
            file_id=file_id,
            expected_revision=body.expected_revision,
            reference_year=body.trip_year,
            settings=request.app.state.settings,
            session_factory=request.app.state.database_session_factory,
            staging=request.app.state.reimbursement_staging,
            ocr_service=ocr_service,
            allow_upload_overlap=body.allow_upload_overlap,
            request_id=request_id_for(request),
        )
    file_data = serialize_draft_file(result.file)
    if file_data["ocrStatus"] == "FAILED":
        for result_key in ("ocrResult", "materialClassification"):
            outcome = file_data.get(result_key)
            failure = outcome.get("error") if isinstance(outcome, dict) else None
            code = failure.get("code") if isinstance(failure, dict) else None
            if isinstance(code, str) and code:
                request.state.diagnostic_error_code = code
                break
    return success(
        {
            "draftId": draft_id,
            "revision": result.revision,
            "file": file_data,
        }
    )


@router.post(
    "/reimbursements/drafts/{draft_id}/excel-preview", response_class=StreamingResponse,
    responses=binary_responses(XLSX_MEDIA_TYPE),
)
async def preview_excel(
    draft_id: str,
    body: DraftRevisionRequest,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_reimbursement_csrf)],
    history: bool = False,
) -> StreamingResponse:
    return await _excel_preview_response(
        draft_id=draft_id,
        expected_revision=body.expected_revision,
        request=request,
        database=database,
        current=current,
        history=history,
        recover_interrupted_ocr=True,
    )


@router.get(
    "/reimbursements/drafts/{draft_id}/excel-preview", response_class=StreamingResponse,
    responses=binary_responses(XLSX_MEDIA_TYPE),
)
async def open_excel_preview(
    draft_id: str,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(get_reimbursement_session)],
    expected_revision: Annotated[int, Query(alias="expectedRevision", ge=1)],
) -> StreamingResponse:
    return await _excel_preview_response(
        draft_id=draft_id,
        expected_revision=expected_revision,
        request=request,
        database=database,
        current=current,
    )


@router.post(
    "/reimbursements/drafts/{draft_id}/attachment-preview/{kind}",
    response_class=Response,
    responses=binary_responses("application/pdf"),
)
async def preview_attachment(
    draft_id: str,
    kind: Literal["excel", "bundle"],
    body: DraftRevisionRequest,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_reimbursement_csrf)],
) -> Response:
    expected_revision = body.expected_revision
    cancelled = ApiError("DOCUMENT_PREVIEW_CANCELLED", "已取消文档预览", 499)
    if kind == "excel":
        preview = await _render_until_disconnect(
            request,
            _generate_checked_excel(
                draft_id=draft_id,
                expected_revision=expected_revision,
                request=request,
                database=database,
                current=current,
                as_pdf=True,
                recover_interrupted_ocr=True,
            ),
            cancelled,
        )
        content, filename = preview.content, preview.filename
    else:
        content = await _render_until_disconnect(
            request,
            _generate_checked_bundle(
                draft_id=draft_id,
                expected_revision=expected_revision,
                request=request,
                database=database,
                current=current,
            ),
            cancelled,
        )
        filename = "票据汇总.pdf"
    return Response(
        content=content,
        media_type="application/pdf",
        headers={
            "Content-Disposition": content_disposition(filename).replace(
                "attachment;", "inline;", 1
            ),
            "Cache-Control": "no-store, private",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox",
        },
    )


@router.post("/reimbursements/drafts/{draft_id}/excel-preview-ticket")
async def create_excel_preview_ticket(
    draft_id: str,
    body: DraftRevisionRequest,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    current: Annotated[CurrentSession, Depends(require_reimbursement_csrf)],
    history: bool = False,
) -> dict[str, object]:
    actor = history_draft_actor(database, current, draft_id) if history else draft_actor(current)
    draft = require_previewable_draft(
        database,
        draft_id=draft_id,
        actor=actor,
        expected_revision=body.expected_revision,
    )
    if draft.status != "LOCKED":
        login = SessionIdentity.from_record(current.record)
        originals = active_draft_originals(database, draft_id)
        database.rollback()
        await anyio.to_thread.run_sync(
            verify_draft_originals, request.app.state.reimbursement_staging, originals,
        )
        login.require_active(database)
        require_previewable_draft(
            database, draft_id=draft_id, actor=actor, expected_revision=body.expected_revision,
        )
        if active_draft_originals(database, draft_id) != originals:
            raise ApiError("REIMBURSEMENT_PREVIEW_CHANGED", "报销材料已更新，请重新预览", 409)
    # Mutable OA options and approval ownership are checked by the actual download.
    token = issue_excel_preview_ticket(
        draft_id=draft_id,
        expected_revision=body.expected_revision,
        session_id_hash=current.record.session_id_hash,
        secret=request.app.state.settings.session_secret,
        lifetime=_EXCEL_PREVIEW_TICKET_LIFETIME,
        reimbursement_context=None if history else current.reimbursement_context,
        history=history,
    )
    return success(
        {
            "downloadUrl": (
                f"/api/reimbursements/drafts/{quote(draft_id, safe='')}/excel-preview/native"
            ),
            "downloadToken": token,
            "fileType": "xlsx",
        }
    )


def _native_preview_session(
    database: Session, settings: Settings, session_id_hash: str,
) -> UserSession | None:
    record = database.get(UserSession, session_id_hash)
    if (
        record is None
        or record.expires_at <= utc_now()
        or record.corp_id != settings.dingtalk_corp_id
        or not str(record.dingtalk_union_id or "").strip()
    ):
        return None
    return record


@router.get(
    "/reimbursements/drafts/{draft_id}/excel-preview/native", response_class=StreamingResponse,
    responses=binary_responses(XLSX_MEDIA_TYPE),
)
async def download_native_excel_preview(
    draft_id: str,
    request: Request,
    database: Annotated[Session, Depends(get_db)],
    download_token: Annotated[
        str | None,
        Header(alias="X-Reimbursement-Download-Token"),
    ] = None,
) -> StreamingResponse:
    settings: Settings = request.app.state.settings
    token = download_token or ""
    failures = request.app.state.native_excel_preview_failures
    try:
        ticket = verify_excel_preview_ticket(
            token,
            secret=settings.session_secret,
        )
    except InvalidExcelPreviewTicket as exc:
        error = ApiError(
            "EXCEL_PREVIEW_TICKET_INVALID",
            "Excel 预览凭证已失效，请返回钉钉重新打开",
            401,
        )
        if isinstance(exc, ExpiredExcelPreviewTicket) and exc.ticket.draft_id == draft_id:
            record = _native_preview_session(database, settings, exc.ticket.session_id_hash)
            if record is not None:
                set_diagnostic_identity(record.corp_id, record.dingtalk_user_id)
                failures.remember(token, exc.ticket, error, request_id_for(request))
        raise error from exc
    if ticket.draft_id != draft_id:
        raise ApiError(
            "EXCEL_PREVIEW_TICKET_INVALID",
            "Excel 预览凭证已失效，请返回钉钉重新打开",
            401,
        )
    try:
        record = _native_preview_session(database, settings, ticket.session_id_hash)
        if record is None:
            raise ApiError(
                "EXCEL_PREVIEW_TICKET_INVALID",
                "登录状态已失效，请从公司钉钉工作台重新进入",
                401,
            )
        current = CurrentSession(
            record=record,
            departments=deserialize_departments(record.departments_json),
        )
        set_diagnostic_identity(record.corp_id, record.dingtalk_user_id)
        current = await restore_reimbursement_context(
            request, database, current, ticket.reimbursement_context
        )
        preview = await _excel_preview_response(
            draft_id=draft_id,
            expected_revision=ticket.expected_revision,
            request=request,
            database=database,
            current=current,
            history=ticket.history,
        )
    except ApiError as error:
        failures.remember(token, ticket, error, request_id_for(request))
        raise
    except Exception:
        failures.remember(token, ticket, internal_api_error(), request_id_for(request))
        raise
    failures.discard(token)
    return preview


@router.get("/reimbursements/drafts/{draft_id}/excel-preview/native-failure")
async def read_native_excel_preview_failure(
    draft_id: str,
    request: Request,
    response: Response,
    current: Annotated[CurrentSession, Depends(get_current_session)],
    download_token: Annotated[str | None, Header(alias="X-Reimbursement-Download-Token")] = None,
) -> dict[str, object]:
    response.headers["Cache-Control"] = "no-store"
    token = download_token or ""
    try:
        ticket = verify_excel_preview_ticket(
            token, secret=request.app.state.settings.session_secret, for_failure_lookup=True,
        )
    except InvalidExcelPreviewTicket:
        return success(None)
    if ticket.draft_id != draft_id or ticket.session_id_hash != current.record.session_id_hash:
        return success(None)
    return success(request.app.state.native_excel_preview_failures.read(token))


async def _excel_preview_response(
    *,
    draft_id: str,
    expected_revision: int,
    request: Request,
    database: Session,
    current: CurrentSession,
    history: bool = False,
    recover_interrupted_ocr: bool = False,
) -> StreamingResponse:
    result = await _generate_checked_excel(
        draft_id=draft_id, expected_revision=expected_revision, request=request,
        database=database, current=current, history=history,
        recover_interrupted_ocr=recover_interrupted_ocr,
    )
    return StreamingResponse(
        iter((result.content,)),
        media_type=XLSX_MEDIA_TYPE,
        headers={
            "Content-Disposition": content_disposition(result.filename),
            "Cache-Control": "no-store",
        },
    )


async def _generate_checked_bundle(
    *,
    draft_id: str,
    expected_revision: int,
    request: Request,
    database: Session,
    current: CurrentSession,
) -> bytes:
    actor = draft_actor(current)
    login = SessionIdentity.from_record(current.record)
    draft = require_previewable_draft(
        database, actor=actor, draft_id=draft_id, expected_revision=expected_revision
    )
    refresh_options = draft.kind == "general" and draft.status != "LOCKED"
    database.rollback()
    if refresh_options:
        await refresh_general_catalog(
            request.app.state.database_session_factory, request.app.state.dingtalk_workflow
        )
    await verify_delegated_saved_approvals(
        database,
        request.app.state.dingtalk_workflow,
        actor=actor,
        draft_id=draft_id,
        expected_revision=expected_revision,
    )
    database.rollback()
    content = await generate_document_preview(
        lambda: generate_draft_bundle_preview(
            actor=actor,
            draft_id=draft_id,
            expected_revision=expected_revision,
            staging=request.app.state.reimbursement_staging,
            session_factory=request.app.state.database_session_factory,
            runner=request.app.state.bundle_preview_runner,
            worker_limits=request.app.state.settings.file_worker_limits,
        ),
    )
    login.require_active(database)
    require_previewable_draft(
        database, actor=actor, draft_id=draft_id, expected_revision=expected_revision
    )
    return content


async def _generate_checked_excel(
    *,
    draft_id: str,
    expected_revision: int,
    request: Request,
    database: Session,
    current: CurrentSession,
    history: bool = False,
    as_pdf: bool = False,
    recover_interrupted_ocr: bool = False,
) -> WorkbookResult:
    login = SessionIdentity.from_record(current.record)
    actor = history_draft_actor(database, current, draft_id) if history else draft_actor(current)
    employee_name = current.reimbursement_name
    draft = require_previewable_draft(
        database,
        draft_id=draft_id,
        actor=actor,
        expected_revision=expected_revision,
    )
    locked = draft.status == "LOCKED"
    kind = draft.kind
    general_ids = (
        ReimbursementDraftInput.model_validate_json(draft.input_json).general_approval_ids
        if kind == "general" and not locked
        else []
    )
    database.rollback()
    if not locked:
        refresh_catalog = (
            refresh_general_catalog if kind == "general" else load_fresh_submission_catalog
        )
        await refresh_catalog(
            request.app.state.database_session_factory, request.app.state.dingtalk_workflow
        )
    if general_ids:
        await verify_general_approvals(
            request.app.state.dingtalk_workflow, user_id=actor.user_id, instance_ids=general_ids
        )
    await verify_delegated_saved_approvals(
        database,
        request.app.state.dingtalk_workflow,
        actor=actor,
        draft_id=draft_id,
        expected_revision=expected_revision,
    )
    database.rollback()
    result = await generate_draft_excel_preview(
        actor=actor,
        employee_name=employee_name,
        draft_id=draft_id,
        expected_revision=expected_revision,
        settings=request.app.state.settings,
        staging=request.app.state.reimbursement_staging,
        session_factory=request.app.state.database_session_factory,
        as_pdf=as_pdf,
        ocr_recovery_session=login if recover_interrupted_ocr and not locked else None,
    )
    login.require_active(database)
    return result
