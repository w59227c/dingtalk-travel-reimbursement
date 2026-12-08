from __future__ import annotations

import logging
import re
from contextlib import ExitStack
from datetime import date
from pathlib import Path
from typing import Any, Literal

from pypdf import PdfReader
from pypdf.errors import PdfReadError

from app.core.errors import ApiError
from app.core.ocr_stages import measure_ocr_stage
from app.domain.material_classification import INCOMPLETE_MATERIAL_READ_REASON
from app.ocr.diagnostics import RecognitionDiagnostics
from app.ocr.engine import OcrRuntimeError
from app.ocr.extractors import normalized_lines
from app.ocr.itinerary import ItineraryPage, has_itinerary_title, parse_itinerary_pages
from app.ocr.itinerary_pdf import positioned_itinerary_layout
from app.ocr.materials import MIXED_INVOICE_PROOF_REASON, MIXED_WAYBILL_REASON, classify_material
from app.ocr.parsers import ReceiptParserRegistry
from app.ocr.pdf_inspection import PdfLimits, inspect_single_page_pdf
from app.ocr.qr import decode_invoice_qr
from app.ocr.receipt_evidence import (
    merge_pdf_ocr_lines,
    needs_pdf_ocr_fallback,
    with_pdf_amount_layers,
)
from app.ocr.types import LocalOcrEngine, OcrLine, ParseContext, ReceiptKeywordRule
from app.ocr.waybills import is_waybill_statement, page_shipments, waybill_details
from app.ocr.workers import (
    WorkerOcrSettings,
    _append_passenger_fields,
    apply_worker_limits,
    cached_ocr_engine,
)

MAX_ITINERARY_PAGES = 30
MAX_SCANNED_PAGES = 5
MAX_TEXT_CHARACTERS = 100_000
RecognitionMode = Literal["auto", "expense", "itinerary"]


def _native_page_has_evidence(text: str) -> bool:
    return len("".join(text.split())) >= 20 and bool(
        re.search(
            r"20\d{2}[年./-]\d{1,2}[月./-]\d{1,2}|(?:合计|金额|票价|total|amount)\s*[:：]?\s*[¥￥]?\d",
            text,
            re.I,
        )
    )


def recognize_itinerary_worker(
    path: str,
    extension: str,
    raw_ocr_settings: dict[str, Any],
    raw_pdf_limits: dict[str, int],
    raw_worker_limits: dict[str, int],
    reference_year: int | None,
    fake_engine: LocalOcrEngine | None = None,
    mode: RecognitionMode = "itinerary",
    keyword_rules: tuple[ReceiptKeywordRule, ...] | None = None,
    diagnostics: bool = False,
) -> dict[str, object]:
    """One bounded process; raw text leaves only for explicit admin diagnostics."""

    try:
        apply_worker_limits(raw_worker_limits)
        limits = PdfLimits(**raw_pdf_limits)
        reader = None
        page_count = 1
        if extension == "pdf":
            with measure_ocr_stage("read_file"):
                inspection = inspect_single_page_pdf(
                    Path(path), limits, extract_text=False,
                    max_pages=1 if mode == "expense" else MAX_ITINERARY_PAGES,
                )
                reader = PdfReader(path, strict=True)
                page_count = len(reader.pages)
        pages: list[ItineraryPage] = []
        waybill_pages: list[ItineraryPage] = []
        mixed_invoice_and_waybill = False
        mixed_invoice_and_proof = False
        problems: list[str] = []
        scanned_count = 0
        characters = 0
        engine = fake_engine
        receipt_context: ParseContext | None = None
        receipt_layers: tuple[list[OcrLine], list[OcrLine]] | None = None
        diagnostic_capture = (
            RecognitionDiagnostics() if diagnostics and mode != "itinerary" else None
        )

        def expense_context() -> ParseContext:
            nonlocal receipt_context
            if receipt_context is None:
                with measure_ocr_stage("read_file"):
                    receipt_context = ParseContext(
                        reference_year=reference_year or date.today().year,
                        invoice_qr=decode_invoice_qr(
                            Path(path),
                            extension,
                            render_dpi=limits.render_dpi,
                        )
                        if page_count == 1
                        else None,
                    )
            return receipt_context

        def scan_page(index: int) -> tuple[tuple[OcrLine, ...], str]:
            nonlocal engine
            if engine is None:
                with measure_ocr_stage("model"):
                    detection = raw_ocr_settings.get("ocr_detection_model_dir")
                    recognition = raw_ocr_settings.get("ocr_recognition_model_dir")
                    if not detection or not recognition:
                        raise OcrRuntimeError("本地 OCR 模型未配置")
                    engine = cached_ocr_engine(
                        WorkerOcrSettings(
                            Path(detection),
                            Path(recognition),
                            str(raw_ocr_settings["ocr_engine"]),
                            int(raw_ocr_settings["ocr_cpu_threads"]),
                            str(raw_ocr_settings.get("ocr_memory_profile", "standard")),
                        )
                    )
            if engine.is_fake:
                with measure_ocr_stage("model"):
                    found = tuple(engine.recognize(path))
                    return found, "\n".join(line.text for line in found)
            if reader is None:
                with measure_ocr_stage("model"):
                    found, scanned_layout = engine.recognize_itinerary(
                        path, include_receipt_fields=True,
                    )
                    return tuple(found), scanned_layout
            import numpy as np
            import pypdfium2 as pdfium

            with ExitStack() as resources:
                with measure_ocr_stage("read_file"):
                    document = pdfium.PdfDocument(path)
                    resources.callback(document.close)
                    page = document[index]
                    resources.callback(page.close)
                    bitmap = page.render(scale=limits.render_dpi / 72)
                    resources.callback(bitmap.close)
                    pixels = np.asarray(bitmap.to_pil().convert("RGB"))
                with measure_ocr_stage("model"):
                    found, scanned_layout = engine.recognize_itinerary(
                        pixels, include_receipt_fields=True,
                    )
                    return tuple(found), scanned_layout

        for index in range(page_count):
            text, layout = "", ""
            scanned_text: str | None = None
            waybill_layers: tuple[ItineraryPage, ItineraryPage] | None = None
            native_receipt_lines: list[OcrLine] = []
            page_has_images = reader is not None and inspection.page_has_images[index]
            document_image = page_has_images and inspection.page_has_document_images[index]
            if reader is not None:
                with measure_ocr_stage("read_file"):
                    pdf_logger = logging.getLogger("pypdf")
                    previous = pdf_logger.level
                    try:
                        pdf_logger.setLevel(logging.ERROR)
                        try:
                            text = reader.pages[index].extract_text() or ""
                            layout = (
                                reader.pages[index].extract_text(extraction_mode="layout") or ""
                            )
                        except (
                            PdfReadError, OSError, ValueError, TypeError, KeyError, OverflowError
                        ):
                            text, layout = "", ""
                            # Some electronic tickets declare the same font stream
                            # twice. PDFium can read them without modifying the PDF.
                            import pypdfium2 as pdfium

                            with ExitStack() as resources:
                                document = pdfium.PdfDocument(path)
                                resources.callback(document.close)
                                page = document[index]
                                resources.callback(page.close)
                                textpage = page.get_textpage()
                                resources.callback(textpage.close)
                                if textpage.count_chars() <= MAX_TEXT_CHARACTERS:
                                    text = textpage.get_text_range()
                                    layout = text
                    finally:
                        pdf_logger.setLevel(previous)
            source = "pdf_text"
            native_page = ItineraryPage(
                index + 1,
                tuple(OcrLine(line.strip(), 1) for line in text.splitlines() if line.strip()),
                layout,
                "pdf_text",
            )
            native_enough = _native_page_has_evidence(text)
            # Continuation tables often omit the title, year and total. Keep
            # their native text when the preceding document supplies the range.
            continuation = False
            if pages and all(label in text for label in ("上车时间", "起点", "终点", "金额")):
                continuation_result = parse_itinerary_pages(
                    [*pages, native_page],
                    page_count=index + 1,
                    reference_year=reference_year,
                )
                continuation = (
                    any(trip.page == index + 1 for trip in continuation_result.trips)
                    and "ITINERARY_NOT_RECOGNIZED" not in continuation_result.warnings
                    and "ITINERARY_ROWS_INCOMPLETE" not in continuation_result.warnings
                )
                native_enough = native_enough or continuation
            candidate_kind = None
            native_itinerary = False
            native_waybill = False
            amount_sources: tuple[tuple[OcrLine, ...], ...] = ()
            if reader is not None and (native_enough or native_page.lines):
                candidate_pages = [*pages, native_page] if continuation else [native_page]
                candidate_kind, _ = classify_material(
                    candidate_pages, page_count=len(candidate_pages),
                )
                native_itinerary = candidate_kind == "itinerary" or (
                    candidate_kind == "unknown" and has_itinerary_title(text)
                )
                # Determine whether to supplement from the evidence on the page.
                # A purpose chosen by the employee affects the result, not the read.
                if candidate_kind == "expense" and page_count == 1:
                    candidate_lines = [(line.text, line.confidence) for line in native_page.lines]
                    before = (
                        [value for value, _score in candidate_lines] if diagnostic_capture else []
                    )
                    _append_passenger_fields(candidate_lines, text, layout, pdf_path=path)
                    if diagnostic_capture is not None:
                        diagnostic_capture.record_derived(
                            index + 1, before, (value for value, _score in candidate_lines)
                        )
                    native_receipt_lines = normalized_lines(
                        [OcrLine(value, score) for value, score in candidate_lines]
                    )
                    parsed_candidate = ReceiptParserRegistry(keyword_rules=keyword_rules).parse(
                        native_receipt_lines,
                        expense_context(),
                    )
                    native_enough = not needs_pdf_ocr_fallback(
                        parsed_candidate, native_receipt_lines,
                    )
                elif native_itinerary:
                    parsed_candidate = parse_itinerary_pages(
                        candidate_pages, page_count=len(candidate_pages),
                        reference_year=reference_year,
                    )
                    # A native summary can cover a page with no table. A printed
                    # table whose rows are missing needs a supplemental read.
                    native_enough = (native_enough or bool(parsed_candidate.trips)) and (
                        "ITINERARY_ROWS_INCOMPLETE" not in parsed_candidate.warnings
                    )
                elif candidate_kind in {"unknown", "waybill"}:
                    native_waybill = candidate_kind == "waybill" or is_waybill_statement(
                        [*pages, native_page],
                    )
                    native_enough = native_waybill and bool(page_shipments(native_page))
            # A layout string can merge adjacent destination/mileage cells even
            # when the PDF retains their exact positions. Try the bounded native
            # table recovery before paying for a model pass.
            if (
                reader is not None
                and native_itinerary
                and _native_page_has_evidence(text)
                and re.search(r"行程单|\bitinerary\b", text, re.I)
                and re.search(r"里程|\bmileage\b", text, re.I)
            ):
                candidate_lines = tuple(
                    OcrLine(line.strip(), 1) for line in text.splitlines() if line.strip()
                )
                native_parsed = parse_itinerary_pages(
                    [ItineraryPage(index + 1, candidate_lines, layout, "pdf_text")],
                    page_count=1,
                    reference_year=reference_year,
                )
                if not native_parsed.trips or "ITINERARY_ROWS_INCOMPLETE" in native_parsed.warnings:
                    with measure_ocr_stage("read_file"):
                        positioned = positioned_itinerary_layout(
                            path,
                            index,
                            max_characters=MAX_TEXT_CHARACTERS - characters,
                        )
                    if positioned:
                        recovered = parse_itinerary_pages(
                            [ItineraryPage(index + 1, candidate_lines, positioned, "pdf_text")],
                            page_count=1,
                            reference_year=reference_year,
                        )
                        if recovered.complete and recovered.trips:
                            layout, native_enough = positioned, True
            # An invoice can share a page with a scanned counterpart. A waybill
            # can also print vector rows that are absent from its text layer.
            check_pdf_layers = (
                document_image
                if candidate_kind == "expense"
                else native_waybill and (not native_enough or document_image)
            )
            if native_enough and not check_pdf_layers:
                lines = native_page.lines
            else:
                if scanned_count >= MAX_SCANNED_PAGES:
                    problems.append("ITINERARY_OCR_PAGE_LIMIT")
                    continue
                scanned_count += 1
                source = "paddle"
                try:
                    lines, layout = scan_page(index)
                    if page_count == 1 and native_page.lines and lines:
                        receipt_layers = (
                            native_receipt_lines or normalized_lines(list(native_page.lines)),
                            normalized_lines(list(lines)),
                        )
                    if diagnostic_capture is not None:
                        scanned_text = "\n".join(line.text for line in lines)
                except (OcrRuntimeError, ApiError, OSError, ValueError):
                    if check_pdf_layers:
                        lines = ()
                    elif native_receipt_lines or native_itinerary:
                        lines = tuple(native_receipt_lines)
                    else:
                        raise
                    source = "pdf_text"
                if check_pdf_layers:
                    if lines:
                        scanned_page = ItineraryPage(index + 1, lines, layout, "paddle")
                        if candidate_kind == "expense":
                            mixed_invoice_and_waybill |= is_waybill_statement([scanned_page])
                            if mode == "auto":
                                _, reason = classify_material(
                                    [native_page, scanned_page], page_count=page_count,
                                )
                                mixed_invoice_and_proof |= reason == MIXED_INVOICE_PROOF_REASON
                            if native_enough:
                                lines, layout = native_page.lines, native_page.layout_text
                                source = "pdf_text"
                            else:
                                lines = tuple(
                                    merge_pdf_ocr_lines(native_receipt_lines, list(lines))
                                )
                        else:
                            waybill_layers = native_page, scanned_page
                            lines = tuple(merge_pdf_ocr_lines(list(lines), list(native_page.lines)))
                            layout = native_page.layout_text
                            source = "mixed"
                    else:
                        lines, layout = native_page.lines, native_page.layout_text
                        source = "pdf_text"
                        problems.append("MIXED_WAYBILL_SCAN_INCOMPLETE")
                elif native_itinerary:
                    if lines:
                        amount_sources = (native_page.lines, lines)
                        lines = tuple(merge_pdf_ocr_lines(list(native_page.lines), list(lines)))
                        source = "mixed"
                    else:
                        lines, layout = native_page.lines, native_page.layout_text
                        source = "pdf_text"
                elif native_receipt_lines:
                    lines = tuple(merge_pdf_ocr_lines(native_receipt_lines, list(lines)))
            characters += sum(len(line.text) for line in lines) + len(layout)
            if waybill_layers:
                characters += len(waybill_layers[1].layout_text)
            if characters > MAX_TEXT_CHARACTERS:
                problems.append("ITINERARY_TEXT_LIMIT")
                break
            page = ItineraryPage(index + 1, lines, layout, source, amount_sources)
            pages.append(page)
            waybill_pages.extend(waybill_layers or (page,))
            if diagnostic_capture is not None:
                if reader is not None:
                    diagnostic_capture.record_extraction(
                        index + 1,
                        "pdf_text",
                        text,
                        used_for_parsing=(
                            native_enough or bool(native_receipt_lines) or check_pdf_layers
                            or bool(amount_sources)
                        ),
                    )
                if scanned_text is not None:
                    diagnostic_capture.record_extraction(
                        index + 1,
                        "paddle",
                        scanned_text,
                        used_for_parsing=True,
                    )
        if mode != "itinerary":
            # Keep wrapped headings intact when looking for a separate receipt.
            kind, reason = ("expense", None) if mode == "expense" else classify_material(
                pages, page_count=page_count, waybill_receipt_pages=waybill_pages,
            )
            if problems or len(pages) != page_count:
                if mode == "expense":
                    raise ApiError("OCR_FAILED", "票据未完整识别，请重试或手工填写", 422)
                kind, reason = "unknown", INCOMPLETE_MATERIAL_READ_REASON
            elif mixed_invoice_and_waybill and mode == "auto":
                kind, reason = "unknown", MIXED_WAYBILL_REASON
            elif mixed_invoice_and_proof:
                kind, reason = "unknown", MIXED_INVOICE_PROOF_REASON
            result: dict[str, object] = {
                "ok": True,
                "materialKind": kind,
                "reason": reason,
                "pageCount": page_count,
            }
            trace: dict[str, object] | None = {} if diagnostic_capture is not None else None
            if kind == "expense":
                if mode == "expense" and not pages[0].lines:
                    raise ApiError("OCR_NO_TEXT", "未识别到可用文字，请手工填写", 422)
                context = expense_context()
                if receipt_layers is not None:
                    context = with_pdf_amount_layers(context, *receipt_layers)
                raw_lines = [(line.text, line.confidence) for line in pages[0].lines]
                before = [value for value, _score in raw_lines] if diagnostic_capture else []
                _append_passenger_fields(
                    raw_lines,
                    "\n".join(line.text for line in pages[0].lines),
                    pages[0].layout_text,
                    pdf_path=path if extension == "pdf" and page_count == 1 else None,
                )
                if diagnostic_capture is not None:
                    diagnostic_capture.record_derived(
                        1, before, (value for value, _score in raw_lines)
                    )
                result["expense"] = ReceiptParserRegistry(keyword_rules=keyword_rules).parse(
                    normalized_lines([OcrLine(text, score) for text, score in raw_lines]),
                    context,
                    trace=trace,
                )
            elif kind == "itinerary":
                result["parsed"] = parse_itinerary_pages(
                    pages,
                    page_count=page_count,
                    reference_year=reference_year,
                    warnings=problems,
                )
            elif kind == "payment_proof":
                from app.ocr.payment_proofs import payment_proof_details

                result["paymentDetails"] = payment_proof_details(
                    pages, reference_year=reference_year or date.today().year
                )
            elif kind == "hotel_bill":
                from app.ocr.hotel_bills import hotel_bill_details

                result["hotelBillDetails"] = hotel_bill_details(pages)
            elif kind == "waybill":
                result["waybillDetails"] = waybill_details(waybill_pages)
            if trace is not None and diagnostic_capture is not None:
                trace.update(
                    diagnostic_capture.as_dict(
                        complete=not problems and len(pages) == page_count,
                    )
                )
                result["diagnostic"] = trace
            return result
        return {
            "ok": True,
            "parsed": parse_itinerary_pages(
                pages,
                page_count=page_count,
                reference_year=reference_year,
                warnings=problems,
            ),
        }
    except ApiError as exc:
        return {"ok": False, "code": exc.code, "message": exc.message, "status": exc.status_code}
    except (MemoryError, RecursionError):
        return {
            "ok": False,
            "code": "OCR_FAILED",
            "message": (
                "票据超过本地处理限制，请手工填写"
                if mode == "expense" else "行程单超过本地处理限制"
            ),
            "status": 422,
        }
    except (OcrRuntimeError, PdfReadError, OSError, ValueError, TypeError, KeyError, OverflowError):
        return {
            "ok": False,
            "code": "OCR_FAILED",
            "message": (
                "票据识别失败，请手工填写"
                if mode == "expense" else "行程单识别失败，请人工关联"
            ),
            "status": 422,
        }
