from __future__ import annotations

from app.core.config import Settings
from app.core.errors import ApiError
from app.domain.categories import CATEGORY_BY_ID, ExpenseCategory
from app.domain.money import money_string
from app.ocr.itinerary_worker import RecognitionMode, recognize_itinerary_worker
from app.ocr.types import (
    LocalOcrEngine,
    ParsedExpense,
    ParsedItinerary,
    ReceiptKeywordRule,
)
from app.ocr.workers import verify_ocr_runtime_worker
from app.services.materials.temp_files import StoredFile
from app.services.process_jobs import (
    KillableProcessRunner,
    ProcessJobBusy,
    ProcessJobResourceLimit,
    ProcessJobTimeout,
)

ITINERARY_OCR_VERSION = 2
_RECOGNITION_MESSAGES: dict[RecognitionMode, dict[str, str]] = {
    "auto": {
        "disabled": "自动识别尚未配置，请确认材料用途",
        "timeout": "材料识别超时，请重试或确认用途",
        "resource_limit": "材料识别超过处理限制，请确认用途",
        "failure": "材料识别失败，请重试或确认用途",
    },
    "itinerary": {
        "disabled": "自动识别尚未配置，请人工关联行程单",
        "timeout": "行程单识别超时，请重试或人工关联",
        "failure": "行程单识别失败，请人工关联",
    },
    "expense": {
        "disabled": "自动识别尚未配置，可手工填写票据信息",
        "timeout": "票据识别超时，请重试或手工填写",
        "failure": "票据识别失败，请手工填写",
    },
}


def parsed_itinerary_payload(file_id: str, parsed: ParsedItinerary) -> dict[str, object]:
    summary = parsed.summary
    return {
        "fileId": file_id,
        "version": ITINERARY_OCR_VERSION,
        "kind": "itinerary",
        "status": "recognized",
        "source": parsed.source,
        "pageCount": parsed.page_count,
        "processedPageCount": parsed.processed_page_count,
        "complete": parsed.complete,
        "summary": {
            "currency": "CNY",
            "amount": money_string(summary.amount) if summary.amount is not None else None,
            "startDate": summary.start_date.isoformat() if summary.start_date else None,
            "endDate": summary.end_date.isoformat() if summary.end_date else None,
            "invoiceNumbers": list(summary.invoice_numbers),
            "orderNumbers": list(summary.order_numbers),
        },
        "trips": [
            {
                "page": trip.page,
                "row": trip.row,
                "date": trip.date.isoformat() if trip.date else None,
                **({"time": trip.time} if trip.time else {}),
                "amount": money_string(trip.amount) if trip.amount is not None else None,
                "origin": trip.origin,
                "destination": trip.destination,
                "invoiceNumbers": list(trip.invoice_numbers),
                "orderNumbers": list(trip.order_numbers),
            }
            for trip in parsed.trips
        ],
        "warnings": list(parsed.warnings),
        "error": None,
    }


def failed_itinerary_payload(file_id: str, code: str, message: str) -> dict[str, object]:
    result = parsed_itinerary_payload(file_id, ParsedItinerary("unknown", 0, 0, False))
    result.update(
        status="failed",
        warnings=["MANUAL_REVIEW_REQUIRED"],
        error={"code": code, "message": message},
    )
    return result


def parsed_expense_payload(file_id: str, parsed: ParsedExpense) -> dict[str, object]:
    category = CATEGORY_BY_ID[parsed.category]
    return {
        "fileId": file_id,
        "type": parsed.receipt_type,
        "categoryId": parsed.category.value,
        "categoryName": category.name,
        "date": parsed.date.isoformat() if parsed.date else None,
        "description": parsed.description,
        "amount": money_string(parsed.amount) if parsed.amount is not None else None,
        "receiptCount": 1,
        "requiresItinerary": parsed.requires_itinerary,
        "transportType": parsed.transport_type,
        "railType": parsed.rail_type,
        **({"welfareType": parsed.welfare_type} if parsed.welfare_type else {}),
        "invoiceNumbers": list(parsed.invoice_numbers),
        "orderNumbers": list(parsed.order_numbers),
        "source": "ocr",
        "confidence": f"{max(0.0, min(1.0, parsed.confidence)):.2f}",
        "warnings": list(parsed.warnings),
        "status": "recognized",
        "error": None,
    }


def failed_expense_payload(file_id: str, code: str, message: str) -> dict[str, object]:
    return {
        "fileId": file_id,
        "type": "other",
        "categoryId": "other",
        "categoryName": CATEGORY_BY_ID[ExpenseCategory.OTHER].name,
        "date": None,
        "description": None,
        "amount": None,
        "receiptCount": 1,
        "requiresItinerary": False,
        "transportType": None,
        "railType": None,
        "invoiceNumbers": [],
        "orderNumbers": [],
        "source": "ocr",
        "confidence": "0.00",
        "warnings": ["MANUAL_REVIEW_REQUIRED"],
        "status": "failed",
        "error": {"code": code, "message": message},
    }


class OcrService:
    def __init__(
        self,
        settings: Settings,
        engine: LocalOcrEngine | None,
        process_runner: KillableProcessRunner,
    ) -> None:
        self._settings = settings
        self._engine = engine
        self._process_runner = process_runner

    def _worker_settings(self) -> dict[str, object]:
        detection = self._settings.ocr_detection_model_dir
        recognition = self._settings.ocr_recognition_model_dir
        return {
            "ocr_detection_model_dir": str(detection) if detection else None,
            "ocr_recognition_model_dir": str(recognition) if recognition else None,
            "ocr_engine": self._settings.ocr_engine,
            "ocr_cpu_threads": self._settings.ocr_cpu_threads,
            "ocr_memory_profile": self._settings.ocr_memory_profile,
        }

    async def ensure_ready(self) -> None:
        if not self._settings.ocr_enabled:
            return
        if self._engine is not None and self._engine.is_fake:
            self._engine.ensure_ready()
            return
        if self._settings.app_env != "production":
            return
        detection = self._settings.ocr_detection_model_dir
        recognition = self._settings.ocr_recognition_model_dir
        if detection is None or recognition is None:
            raise RuntimeError("本地 OCR 模型未就绪")
        try:
            result = await self._process_runner.run(
                verify_ocr_runtime_worker,
                self._worker_settings(),
                self._settings.ocr_worker_limits,
                timeout_seconds=self._settings.ocr_timeout_seconds,
            )
        except (ProcessJobBusy, ProcessJobTimeout, ProcessJobResourceLimit) as exc:
            raise RuntimeError("本地 OCR 运行时自检失败") from exc
        if not isinstance(result, dict) or result.get("ok") is not True:
            raise RuntimeError("本地 OCR 运行时自检失败")

    async def close(self) -> None:
        return None

    async def _run_recognition(
        self,
        stored: StoredFile,
        *,
        mode: RecognitionMode,
        reference_year: int | None,
        keyword_rules: tuple[ReceiptKeywordRule, ...] | None = None,
        diagnostics: bool = False,
    ) -> dict[str, object]:
        messages = _RECOGNITION_MESSAGES[mode]
        if not self._settings.ocr_enabled:
            raise ApiError("OCR_DISABLED", messages["disabled"], 503)
        try:
            result = await self._process_runner.run(
                recognize_itinerary_worker,
                str(stored.path),
                stored.extension,
                self._worker_settings(),
                self._settings.pdf_limits,
                self._settings.ocr_worker_limits,
                reference_year,
                self._engine if self._engine is not None and self._engine.is_fake else None,
                mode,
                keyword_rules,
                diagnostics,
                timeout_seconds=self._settings.ocr_timeout_seconds,
            )
        except ProcessJobBusy as exc:
            message = (
                "本地识别正在处理另一张票据，请稍后重试"
                if mode == "expense" else "本地识别繁忙，请稍后重试"
            )
            raise ApiError("OCR_BUSY", message, 429) from exc
        except ProcessJobTimeout as exc:
            raise ApiError("OCR_TIMEOUT", messages["timeout"], 504) from exc
        except ProcessJobResourceLimit as exc:
            raise ApiError(
                "OCR_FAILED", messages.get("resource_limit", messages["failure"]), 422,
            ) from exc
        if isinstance(result, dict):
            if result.get("ok"):
                return result
            code = result.get("code")
            if mode == "itinerary":
                raise ApiError(
                    str(result.get("code", "OCR_FAILED")),
                    str(result.get("message", messages["failure"])),
                    int(result.get("status", 422)),
                )
            if mode == "expense" and code and code not in {
                "WORKER_LIMIT_SETUP_FAILED", "WORKER_RESOURCE_LIMIT",
            }:
                raise ApiError(str(code), str(result["message"]), int(result["status"]))
        raise ApiError("OCR_FAILED", messages["failure"], 422)

    async def recognize_material_file(
        self,
        stored: StoredFile,
        *,
        reference_year: int | None,
        keyword_rules: tuple[ReceiptKeywordRule, ...] | None = None,
        diagnostics: bool = False,
    ) -> dict[str, object]:
        """Classify and parse from the same bounded extraction, never from a filename."""
        result = await self._run_recognition(
            stored, mode="auto", reference_year=reference_year,
            keyword_rules=keyword_rules, diagnostics=diagnostics,
        )
        kind = result.get("materialKind", "unknown")
        payload: dict[str, object] = {}
        if kind == "expense" and isinstance(result.get("expense"), ParsedExpense):
            payload = parsed_expense_payload(stored.temp_id, result["expense"])
        elif kind == "itinerary" and isinstance(result.get("parsed"), ParsedItinerary):
            payload = parsed_itinerary_payload(stored.temp_id, result["parsed"])
        elif kind == "payment_proof" and isinstance(result.get("paymentDetails"), dict):
            payload["paymentDetails"] = result["paymentDetails"]
        elif kind == "hotel_bill" and isinstance(result.get("hotelBillDetails"), dict):
            payload["hotelBillDetails"] = result["hotelBillDetails"]
        elif kind == "waybill" and isinstance(result.get("waybillDetails"), dict):
            payload["waybillDetails"] = result["waybillDetails"]
        elif kind != "payment_proof":
            kind = "unknown"
        payload["_materialClassification"] = {
            "status": "needs_confirmation" if kind == "unknown" else "classified",
            "kind": kind,
            "reason": result.get("reason"),
            "pageCount": result.get("pageCount"),
        }
        if diagnostics and isinstance(result.get("diagnostic"), dict):
            payload["diagnostic"] = result["diagnostic"]
        return payload

    async def recognize_itinerary_file(
        self,
        stored: StoredFile,
        *,
        reference_year: int | None,
    ) -> dict[str, object]:
        result = await self._run_recognition(
            stored, mode="itinerary", reference_year=reference_year,
        )
        parsed = result.get("parsed")
        if not isinstance(parsed, ParsedItinerary):
            raise ApiError("OCR_FAILED", _RECOGNITION_MESSAGES["itinerary"]["failure"], 422)
        return parsed_itinerary_payload(stored.temp_id, parsed)

    async def recognize_file(
        self,
        stored: StoredFile,
        *,
        reference_year: int | None,
        keyword_rules: tuple[ReceiptKeywordRule, ...] | None = None,
    ) -> ParsedExpense:
        result = await self._run_recognition(
            stored, mode="expense", reference_year=reference_year, keyword_rules=keyword_rules,
        )
        parsed = result.get("expense")
        if not isinstance(parsed, ParsedExpense):
            raise ApiError("OCR_FAILED", _RECOGNITION_MESSAGES["expense"]["failure"], 422)
        return parsed
