"""Render draft and frozen reimbursement previews and recheck their inputs before delivery."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, replace
from functools import partial

from pydantic import ValidationError
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings
from app.core.errors import ApiError
from app.domain.expenses import calculate_expense_totals, expense_output_sort_key
from app.models.reimbursement import ReimbursementDraft, ReimbursementDraftStatus
from app.schemas.reimbursements import ReimbursementDraftInput
from app.services.document_preview import (
    generate_document_preview,
    render_workbook_pdf,
    run_preview_workbook_step,
)
from app.services.excel_generator import ExcelGenerationInput, ResolvedProject, WorkbookResult
from app.services.materials.multipart_uploads import prepare_spool_directory
from app.services.materials.receipt_bundle import (
    BUNDLE_TIMEOUT_SECONDS,
    ReceiptBundleEntry,
    render_receipt_bundle,
)
from app.services.materials.reimbursement_evidence import (
    DraftOriginal,
    apply_ocr_evidence,
    draft_originals,
    validate_draft_file_references,
    verify_draft_originals,
)
from app.services.materials.reimbursement_file_errors import (
    AttachmentContext,
    draft_not_ready_error,
    file_revision_conflict_error,
)
from app.services.materials.reimbursement_files import list_draft_files
from app.services.materials.reimbursement_ocr_state import recover_stale_running_ocr
from app.services.materials.reimbursement_staging import ReimbursementStaging
from app.services.oa.oa_reimbursement_payload import (
    expense_attachment_ids,
    general_detail_order,
    snapshot_excel_input,
    verify_excel_template,
)
from app.services.oa.oa_template_profiles import (
    OaTemplateCatalogContract,
    require_submission_ready_catalog,
)
from app.services.process_jobs import (
    KillableProcessRunner,
    ProcessJobBusy,
    ProcessJobResourceLimit,
    ProcessJobTimeout,
)
from app.services.reimbursement.general_reimbursement import general_options, get_general_catalog
from app.services.reimbursement.reimbursement_drafts import (
    DraftActor,
    DraftCalculation,
    complete_expense_items,
    load_locked_draft_snapshot,
    require_complete_draft_input,
    require_general_draft_options,
    require_owned_draft,
    require_previewable_draft,
    validate_and_calculate_input,
)
from app.services.reimbursement.subsidy_calculation import (
    calculate_trip_subsidies,
    merge_overlapping_subsidy_trips,
    request_trips,
)
from app.services.sessions import SessionIdentity


@dataclass(frozen=True, slots=True)
class WorkbookPreviewSnapshot:
    # An unsubmitted preview has no issued document number.
    canonical_input_json: str
    excel: ExcelGenerationInput
    filename: str | None = None
    originals: tuple[DraftOriginal, ...] = ()


def _editable_preview_input(
    database: Session, draft: ReimbursementDraft, settings: Settings
) -> tuple[
    ReimbursementDraftInput, OaTemplateCatalogContract, tuple[DraftOriginal, ...], DraftCalculation
]:
    # Options and rates can change without a draft revision. Both previews
    # validate the saved input before rendering and again before delivery.
    try:
        draft_input = ReimbursementDraftInput.model_validate_json(draft.input_json)
    except ValidationError as exc:
        raise ApiError(
            "REIMBURSEMENT_DRAFT_INVALID",
            "报销内容无法预览，请重新确认填写内容",
            409,
        ) from exc
    if len(draft_input.items) > settings.expense_max_items:
        raise ApiError(
            "TOO_MANY_EXPENSE_LINES",
            f"当前部署每张报销单最多处理 {settings.expense_max_items} 条费用明细",
            422,
        )
    # A locked draft keeps the exact receipt counts and evidence it was reviewed with.
    if draft.locked_at is None:
        draft_input = apply_ocr_evidence(database, draft_id=draft.id, draft_input=draft_input)
    require_complete_draft_input(draft_input)
    catalog = (
        get_general_catalog if draft.kind == "general" else require_submission_ready_catalog
    )(database)
    if catalog.is_general:
        require_general_draft_options(draft, catalog)
    calculation = validate_and_calculate_input(
        database,
        catalog=catalog,
        draft_input=draft_input,
        max_items=settings.expense_max_items,
    )
    draft_input = ReimbursementDraftInput.model_validate(calculation.input_data)
    active_files = validate_draft_file_references(
        database,
        draft_id=draft.id,
        draft_input=draft_input,
        require_terminal_disposition=True,
        require_submission_proofs=False,
    )
    if catalog.is_general and not active_files:
        raise draft_not_ready_error("请先上传至少一个有效附件")
    return draft_input, catalog, draft_originals(active_files), calculation


def _bundle_preview_manifest(
    database: Session,
    *,
    actor: DraftActor,
    draft_id: str,
    expected_revision: int,
    settings: Settings,
) -> tuple[list[ReceiptBundleEntry], AttachmentContext, DraftCalculation | None]:
    # Only the workspace actor can read original material, including a locked draft.
    require_owned_draft(database, draft_id=draft_id, actor=actor)
    draft = require_previewable_draft(
        database,
        actor=actor,
        draft_id=draft_id,
        expected_revision=expected_revision,
    )
    _, files, _ = list_draft_files(database, draft_id=draft_id, actor=actor)
    by_id = {file.id: file for file in files if file.file_status == "ACTIVE"}
    locked = draft.status == ReimbursementDraftStatus.LOCKED.value
    if locked:
        originals = load_locked_draft_snapshot(database, draft).original_files
        if any(source.draft_file_id not in by_id for source in originals):
            raise ApiError(
                "REIMBURSEMENT_BUNDLE_UNAVAILABLE", "原件已清理，请在钉钉 OA 查看票据汇总", 409
            )
        manifest = [ReceiptBundleEntry.from_snapshot(item) for item in originals]
        calculation = None
    else:
        draft_input, catalog, _, calculation = _editable_preview_input(database, draft, settings)
        if catalog.is_general:
            subjects = general_options(catalog, "subjects")
            order = general_detail_order(draft_input.items, subjects)
            ordered_items = [draft_input.items[index] for index in order]
        else:
            ordered_items = sorted(
                draft_input.items,
                key=lambda item: expense_output_sort_key(item.date, item.category),
            )
        ranks = {
            file_id: index
            for index, file_id in enumerate(expense_attachment_ids(ordered_items))
        }
        ordered_files = sorted(
            by_id.values(), key=lambda file: (ranks.get(file.id, len(ranks)), file.sort_order)
        )
        manifest = [
            ReceiptBundleEntry(
                file_name=file.original_name,
                file_type=file.extension,
                storage_key=file.storage_key,
                size_bytes=file.size_bytes,
                sha256=file.sha256,
            )
            for file in ordered_files
        ]
    return manifest, "locked" if locked else "draft", calculation


async def generate_draft_bundle_preview(
    *,
    actor: DraftActor,
    draft_id: str,
    expected_revision: int,
    staging: ReimbursementStaging,
    session_factory: sessionmaker[Session],
    runner: KillableProcessRunner,
    settings: Settings,
) -> bytes:
    with session_factory() as database:
        manifest, context, calculation = _bundle_preview_manifest(
            database,
            actor=actor,
            draft_id=draft_id,
            expected_revision=expected_revision,
            settings=settings,
        )

    try:
        content = await runner.run(
            render_receipt_bundle,
            manifest,
            staging,
            settings.file_worker_limits,
            context,
            timeout_seconds=BUNDLE_TIMEOUT_SECONDS,
        )
    except ProcessJobBusy as exc:
        raise ApiError("DOCUMENT_PREVIEW_BUSY", "文档预览正在生成，请稍后重试", 429) from exc
    except ProcessJobTimeout as exc:
        raise ApiError("DOCUMENT_PREVIEW_TIMEOUT", "票据汇总预览生成超时，请重试", 504) from exc
    except ProcessJobResourceLimit as exc:
        raise ApiError("DOCUMENT_PREVIEW_UNAVAILABLE", "票据汇总暂时无法预览，请重试", 503) from exc
    if not isinstance(content, bytes):
        raise ApiError(*content)
    with session_factory() as database:
        current = _bundle_preview_manifest(
            database,
            actor=actor,
            draft_id=draft_id,
            expected_revision=expected_revision,
            settings=settings,
        )
        if current != (manifest, context, calculation):
            raise ApiError(
                "REIMBURSEMENT_PREVIEW_CHANGED", "报销金额、选项或材料已更新，请重新预览", 409
            )
    return content


def _recover_excel_preview_ocr(
    session_factory: sessionmaker[Session],
    *,
    login: SessionIdentity,
    actor: DraftActor,
    draft_id: str,
    expected_revision: int,
    ocr_timeout_seconds: int,
) -> None:
    with session_factory() as database:
        database.connection().exec_driver_sql("BEGIN IMMEDIATE")
        login.require_active(database)
        draft = require_previewable_draft(
            database, actor=actor, draft_id=draft_id, expected_revision=expected_revision,
        )
        if draft.status != ReimbursementDraftStatus.LOCKED.value and recover_stale_running_ocr(
            database, draft_id=draft.id, ocr_timeout_seconds=ocr_timeout_seconds,
        ):
            # Keep the OCR retry available even if this draft cannot be rendered yet.
            login.require_active(database)
            database.commit()


async def generate_draft_excel_preview(
    *,
    actor: DraftActor,
    employee_name: str,
    draft_id: str,
    expected_revision: int,
    settings: Settings,
    staging: ReimbursementStaging,
    session_factory: sessionmaker[Session],
    as_pdf: bool = False,
    ocr_recovery_session: SessionIdentity | None = None,
) -> WorkbookResult:
    if ocr_recovery_session is not None:
        await run_preview_workbook_step(partial(
            _recover_excel_preview_ocr,
            session_factory,
            login=ocr_recovery_session,
            actor=actor,
            draft_id=draft_id,
            expected_revision=expected_revision,
            ocr_timeout_seconds=settings.ocr_operation_timeout_seconds,
        ))
    with session_factory() as database:
        draft = require_previewable_draft(
            database, actor=actor, draft_id=draft_id, expected_revision=expected_revision,
        )
        snapshot = _workbook_preview_snapshot(
            database, draft=draft, employee_name=employee_name, settings=settings,
        )

    def build_workbook() -> WorkbookResult:
        verify_draft_originals(staging, snapshot.originals)
        return snapshot.excel.render(settings.excel_template_path)

    if as_pdf:
        async def build_pdf() -> bytes:
            workbook = await run_preview_workbook_step(build_workbook)
            return await render_workbook_pdf(workbook.content, prepare_spool_directory(settings))

        pdf = await generate_document_preview(build_pdf)
        result = WorkbookResult(content=pdf, filename="报销单.pdf")
    else:
        result = await asyncio.to_thread(build_workbook)
        if snapshot.filename:
            result = replace(result, filename=snapshot.filename)

    # Check the saved content after the final rendering step, including PDF conversion.
    with session_factory() as database:
        current = require_previewable_draft(
            database,
            draft_id=draft_id,
            actor=actor,
            expected_revision=expected_revision,
        )
        if current.input_json != snapshot.canonical_input_json:
            raise file_revision_conflict_error()
        # Both travel subsidy rates and general expense options can change
        # independently of the saved draft revision.
        if current.status != ReimbursementDraftStatus.LOCKED.value:
            latest = _workbook_preview_snapshot(
                database, draft=current, employee_name=employee_name, settings=settings,
            )
            if latest != snapshot:
                raise ApiError(
                    "REIMBURSEMENT_PREVIEW_CHANGED", "报销金额、选项或材料已更新，请重新预览", 409
                )
    return result


def _workbook_preview_snapshot(
    database: Session,
    *,
    draft: ReimbursementDraft,
    employee_name: str,
    settings: Settings,
) -> WorkbookPreviewSnapshot:
    if draft.status == ReimbursementDraftStatus.LOCKED.value:
        submission_snapshot = load_locked_draft_snapshot(database, draft)
        verify_excel_template(submission_snapshot, settings.excel_template_path)
        return WorkbookPreviewSnapshot(
            canonical_input_json=draft.input_json,
            excel=snapshot_excel_input(submission_snapshot),
            filename=submission_snapshot.excel.file_name,
        )
    draft_input, catalog, originals, _ = _editable_preview_input(database, draft, settings)
    project = ResolvedProject(
        display_text=draft_input.project.text, filename_component=draft_input.project.text
    )
    subsidies = calculate_trip_subsidies(
        database,
        request_trips(trip=draft_input.trip, trips=draft_input.trips),
    )
    subsidy = subsidies[0] if draft_input.trip is not None and len(subsidies) == 1 else None
    items = tuple(complete_expense_items(draft_input))
    totals = calculate_expense_totals(items, subsidies)
    output_trips = merge_overlapping_subsidy_trips(
        request_trips(trip=draft_input.trip, trips=draft_input.trips)
    )
    subject_labels, expense_labels = (), ()
    order = "current"
    if catalog.is_general:
        subjects = general_options(catalog, "subjects")
        subject_labels = tuple(option.label for option in subjects)
        order = general_detail_order(draft_input.items, subjects)
        by_value = {option.value: option.label for option in subjects}
        expense_labels = tuple(by_value[draft_input.items[index].subject_value] for index in order)
    return WorkbookPreviewSnapshot(
        canonical_input_json=draft.input_json,
        originals=originals,
        excel=ExcelGenerationInput(
            employee_name=employee_name,
            department_name=draft.department_name,
            project=project,
            trip=output_trips[0] if draft_input.trip is not None and output_trips else None,
            trips=tuple(output_trips) if draft_input.trips else (),
            items=items,
            subsidy=subsidy,
            subsidies=tuple(subsidies),
            totals=totals,
            detail_order=order,
            subject_labels=subject_labels,
            expense_labels=expense_labels,
        ),
    )
