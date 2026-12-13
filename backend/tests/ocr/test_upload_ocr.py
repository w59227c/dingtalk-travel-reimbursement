from __future__ import annotations

import sys
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest
from PIL import Image

from app.core.errors import ApiError
from app.ocr import engine as engine_module
from app.ocr import workers
from app.ocr.engine import FakeOcrEngine, OcrRuntimeError, PaddleLocalOcrEngine
from app.ocr.types import OcrLine
from app.ocr.workers import verify_ocr_runtime_worker
from app.services.materials.ocr_service import OcrService
from app.services.materials.temp_files import StoredFile
from app.services.process_jobs import ProcessJobBusy
from tests.ocr.test_itinerary_ocr import _digital_pdf


async def test_production_startup_runs_real_ocr_runtime_smoke(
    settings_factory,
    tmp_path: Path,
) -> None:
    class RecordingRunner:
        function = None
        settings = None

        async def run(self, function, *args, **_kwargs):
            self.function = function
            self.settings = args[0]
            return {"ok": True}

    settings = settings_factory(
        ocr_enabled=True,
        ocr_detection_model_dir=tmp_path / "det",
        ocr_recognition_model_dir=tmp_path / "rec",
        ocr_memory_profile="low",
    )
    settings.app_env = "production"
    runner = RecordingRunner()

    await OcrService(settings, None, runner).ensure_ready()  # type: ignore[arg-type]

    assert runner.function is verify_ocr_runtime_worker
    assert runner.settings["ocr_memory_profile"] == "low"


@pytest.mark.parametrize("memory_profile", ["standard", "low"])
@pytest.mark.parametrize(
    ("operation", "mode"),
    [
        ("recognize_file", "expense"),
        ("recognize_material_file", "auto"),
        ("recognize_itinerary_file", "itinerary"),
    ],
)
async def test_every_ocr_service_entry_forwards_profile_and_preserves_limits(
    settings_factory, tmp_path, operation, mode, memory_profile
):
    settings = settings_factory(
        ocr_enabled=True,
        ocr_detection_model_dir=tmp_path / "det",
        ocr_recognition_model_dir=tmp_path / "rec",
        ocr_memory_profile=memory_profile,
    )

    class BusyRunner:
        calls = 0

        async def run(self, _function, *args, timeout_seconds):
            self.calls += 1
            assert args[2]["ocr_memory_profile"] == memory_profile
            assert args[3] == settings.pdf_limits
            assert args[4] == settings.ocr_worker_limits
            assert args[7] == mode
            assert timeout_seconds == settings.ocr_timeout_seconds
            raise ProcessJobBusy()

    runner = BusyRunner()
    service = OcrService(settings, None, runner)
    stored = StoredFile("sample", tmp_path / "sample.png", "png", "image/png", 1, "sample.png")
    with pytest.raises(ApiError) as error:
        await getattr(service, operation)(stored, reference_year=2026)
    assert error.value.code == "OCR_BUSY"
    assert error.value.status_code == 429
    assert runner.calls == 1


def test_cached_ocr_engine_is_rebuilt_when_memory_profile_changes(monkeypatch, tmp_path):
    created = []

    class Engine:
        def __init__(self, settings):
            created.append(settings.ocr_memory_profile)

    monkeypatch.setattr(workers, "PaddleLocalOcrEngine", Engine)
    workers._ENGINES.clear()
    try:
        standard = workers.WorkerOcrSettings(tmp_path / "det", tmp_path / "rec", "onnxruntime", 2)
        low = workers.WorkerOcrSettings(tmp_path / "det", tmp_path / "rec", "onnxruntime", 2, "low")
        first = workers.cached_ocr_engine(standard)
        assert workers.cached_ocr_engine(standard) is first
        assert workers.cached_ocr_engine(low) is not first
        assert created == ["standard", "low"]
        assert len(workers._ENGINES) == 1
    finally:
        workers._ENGINES.clear()


async def test_pdf_text_missing_amount_falls_back_once_to_paddle(receipt_pdf):
    native = ("铁路电子客票 G123", "乘车日期 2026年7月7日", "合肥南站-北京南站")
    service, stored, engine = receipt_pdf(native, ("票价 ￥473.50",))

    parsed = await service.recognize_file(stored, reference_year=2026)

    assert engine.calls == 1
    assert parsed.receipt_type == "train"
    assert str(parsed.amount) == "473.50"
    assert parsed.date.isoformat() == "2026-07-07"
    assert parsed.description == "合肥南站-北京南站"
    assert "MISSING_AMOUNT" not in parsed.warnings


@pytest.fixture
def in_process_ocr_runner(run_itinerary_in_process):
    class InProcessRunner:
        async def run(self, function, *args, timeout_seconds):
            assert function is run_itinerary_in_process
            return function(*args)

    return InProcessRunner()


@pytest.fixture
def receipt_pdf(settings_factory, tmp_path, monkeypatch, in_process_ocr_runner):
    class CountingOcr(FakeOcrEngine):
        calls = 0

        def recognize(self, path):
            self.calls += 1
            return super().recognize(path)

    def make(native, scanned=(), *, has_image=False):
        stored = _digital_pdf(tmp_path / "synthetic.pdf", ("Synthetic receipt",))
        monkeypatch.setattr(
            "app.ocr.itinerary_worker.PdfReader",
            lambda *_args, **_kwargs: SimpleNamespace(
                pages=[SimpleNamespace(extract_text=lambda **_kwargs: "\n".join(native))],
            ),
        )
        monkeypatch.setattr(
            "app.ocr.itinerary_worker.inspect_single_page_pdf",
            lambda *_args, **_kwargs: SimpleNamespace(
                page_has_images=(has_image,), page_has_document_images=(has_image,),
            ),
        )
        engine = CountingOcr({"*": [OcrLine(line, 0.99) for line in scanned]})
        service = OcrService(settings_factory(ocr_enabled=True), engine, in_process_ocr_runner)
        return service, stored, engine

    return make


async def test_ambiguous_passenger_pdf_text_falls_back_once_to_paddle(receipt_pdf):
    native = ("电子发票 旅客运输服务", "开票日期 2026年07月08日", "价税合计 ￥9.20")
    service, stored, engine = receipt_pdf(native, ("交通工具类型 出租车",))

    parsed = await service.recognize_file(stored, reference_year=2026)

    assert engine.calls == 1
    assert parsed.category.value == "local_transport"
    assert "MANUAL_REVIEW_REQUIRED" not in parsed.warnings


async def test_passenger_pdf_fallback_merges_occurrence_route_with_text_amount(receipt_pdf):
    native = (
        "电子发票 旅客运输服务", "*交通运输服务*客运服务费",
        "开票日期：", "2026年07月08日", "价税合计（小写） ￥9.20",
    )
    scanned = (
        "出行人", "有效身份证件号", "出行日期", "出发地", "到达地", "等级", "交通工具类型",
        "开票日期：2026年07月08日", "2026-07-06", "示例存储技术有限公司(东",
        "示例·测试产业园店", "其他", "出租车", "门)",
    )
    service, stored, engine = receipt_pdf(native, scanned)

    parsed = await service.recognize_file(stored, reference_year=2026)

    assert engine.calls == 1
    assert parsed.date.isoformat() == "2026-07-06"
    assert str(parsed.amount) == "9.20"
    assert parsed.description == "示例存储技术有限公司(东门)-示例·测试产业园店"
    assert "INVOICE_DATE_USED_AS_OCCURRENCE" not in parsed.warnings


@pytest.mark.parametrize(
    ("native_total", "scanned_total", "expected"),
    [
        (("价税合计 ¥21.00", "¥650.00"), ("价税合计 ¥21.00",), None),
        (("价税合计 ¥21.00",), ("价税合计 ¥21.00", "¥650.00"), None),
        (("价税合计 ¥21.00",), ("价税合计 ¥650.00",), None),
        (("价税合计 ¥21.00",), ("Grand Total: ¥650.00",), None),
        (("价税合计 ¥650.00",), ("价税合计 ¥650.0",), "650.00"),
        ((), ("价税合计 ¥650.00",), "650.00"),
        (("¥21.00",), ("¥21.00",), None),
    ],
)
async def test_pdf_amounts_match_between_automatic_and_explicit_recognition(
    receipt_pdf, native_total, scanned_total, expected,
):
    header = ("电子发票", "*住宿服务*住宿费", "开票日期 2026-11-13")
    service, stored, engine = receipt_pdf(
        (*header, *native_total), (*header, *scanned_total), has_image=True,
    )

    first = await service.recognize_material_file(stored, reference_year=2026)
    retry = await service.recognize_file(stored, reference_year=2026)

    assert engine.calls == 2
    assert first["_materialClassification"]["kind"] == "expense"
    assert first["amount"] == (str(retry.amount) if retry.amount is not None else None) == expected
    assert ("MISSING_AMOUNT" in first["warnings"]) is (expected is None)
    assert ("MISSING_AMOUNT" in retry.warnings) is (expected is None)
    assert first["date"] == retry.date.isoformat() == "2026-11-13"


async def test_unclassified_non_transport_pdf_text_does_not_use_paddle(receipt_pdf):
    native = ("电子发票", "开票日期 2026年07月08日", "价税合计 ￥9.20")
    service, stored, engine = receipt_pdf(native)

    parsed = await service.recognize_file(stored, reference_year=2026)

    assert engine.calls == 0
    assert parsed.category.value == "other"
    assert str(parsed.amount) == "9.20"


@pytest.mark.parametrize(
    ("native_amount", "expected"), [("21.00", "21.00"), ("650.00", None)],
)
async def test_pdf_without_image_resources_uses_same_fallback_after_purpose_is_set(
    receipt_pdf, native_amount, expected,
):
    native = ("Customer copy", "Date: 2026-11-13", f"Grand Total: {native_amount}")
    scan = ("Invoice", "Date: 2026-11-13", "Grand Total: 21.00")
    service, stored, engine = receipt_pdf(native, scan)

    initial = await service.recognize_material_file(stored, reference_year=2026)
    retry = await service.recognize_file(stored, reference_year=2026)

    assert engine.calls == 2
    assert initial["_materialClassification"]["kind"] == "expense"
    retry_amount = str(retry.amount) if retry.amount is not None else None
    assert initial["amount"] == retry_amount == expected


@pytest.mark.parametrize(
    ("native_total", "expected"),
    [("合计 21.00", "21.00"), ("合计 650.00", None), ("", "21.00")],
)
async def test_itinerary_retries_and_first_reads_compare_native_and_scanned_totals(
    receipt_pdf, native_total, expected,
):
    header = (
        "滴滴出行行程单", "行程日期 2026-11-13 至 2026-11-13", "上车时间  起点  终点  金额",
    )
    scanned = (*header, "2026-11-13  测试甲  测试乙  21.00", "合计 21.00")
    service, stored, engine = receipt_pdf((*header, native_total), scanned)

    initial = await service.recognize_material_file(stored, reference_year=2026)
    retry = await service.recognize_itinerary_file(stored, reference_year=2026)

    assert engine.calls == 2
    assert initial["_materialClassification"]["kind"] == "itinerary"
    assert initial["summary"] == retry["summary"]
    assert retry["summary"]["amount"] == expected
    assert initial["trips"] == retry["trips"]
    assert len(retry["trips"]) == 1
    assert ("ITINERARY_TOTAL_CONFLICT" in retry["warnings"]) is (expected is None)
    assert initial["complete"] == retry["complete"] == (expected is not None)


@pytest.mark.parametrize(("extension", "media_type"), [("jpg", "image/jpeg"), ("png", "image/png")])
async def test_retry_preserves_photo_layout_evidence(
    settings_factory, tmp_path, monkeypatch, in_process_ocr_runner, extension, media_type,
):
    class LayoutOcr:
        is_fake = False
        calls = 0

        def recognize_itinerary(self, image, *, include_receipt_fields):
            self.calls += 1
            assert include_receipt_fields
            text = (
                "电子发票\n旅客运输服务\n出发地\n到达地\n交通工具类型\n"
                + "其他字段\n" * 20 + "出租车\n价税合计12.30元"
            )
            layout = (
                "出行日期    出发地    到达地    等级    交通工具类型\n"
                "2026-09-03    测试起点    测试终点    无    出租车"
            )
            return [OcrLine(line, 0.99) for line in text.splitlines()], layout

    image = LayoutOcr()
    monkeypatch.setattr("app.ocr.itinerary_worker.cached_ocr_engine", lambda _: image)
    path = tmp_path / f"synthetic.{extension}"
    with Image.new("RGB", (72, 72), "white") as photo:
        photo.save(path)
    stored = StoredFile("synthetic", path, extension, media_type, path.stat().st_size, path.name)
    settings = settings_factory(
        ocr_enabled=True, ocr_detection_model_dir=tmp_path / "det",
        ocr_recognition_model_dir=tmp_path / "rec",
    )
    service = OcrService(settings, None, in_process_ocr_runner)

    initial = await service.recognize_material_file(stored, reference_year=2026)
    retry = await service.recognize_file(stored, reference_year=2026)

    assert image.calls == 2
    assert initial["_materialClassification"]["kind"] == "expense"
    assert initial["categoryId"] == retry.category.value == "local_transport"
    assert initial["transportType"] == retry.transport_type == "taxi"
    assert initial["date"] == retry.date.isoformat() == "2026-09-03"
    assert initial["amount"] == str(retry.amount) == "12.30"


def test_production_rejects_fake_and_missing_models(
    settings_factory,
    tmp_path: Path,
    monkeypatch,
) -> None:
    database_engine_created = False

    def unexpected_database_engine(_database_url: str):
        nonlocal database_engine_created
        database_engine_created = True
        raise AssertionError("production fake OCR must fail before resources are created")

    monkeypatch.setattr("app.main.create_database_engine", unexpected_database_engine)
    with pytest.raises(ValueError, match="fake OCR"):
        from app.main import create_app

        create_app(
            settings_factory(
                app_env="production",
                auth_mock_enabled=False,
                ocr_enabled=False,
                session_cookie_secure=True,
            ),
            ocr_engine=FakeOcrEngine(),
        )
    assert database_engine_created is False

    settings = settings_factory(
        ocr_enabled=True,
        ocr_detection_model_dir=tmp_path / "missing-det",
        ocr_recognition_model_dir=tmp_path / "missing-rec",
    )
    with pytest.raises(OcrRuntimeError, match="模型目录不可用"):
        PaddleLocalOcrEngine(settings).ensure_ready()


@pytest.mark.parametrize("memory_profile", ["standard", "low"])
def test_onnx_runtime_selects_cpu_and_honors_memory_profile(
    monkeypatch,
    settings_factory,
    tmp_path: Path,
    memory_profile: str,
) -> None:
    received: dict[str, object] = {}

    class FakePaddleOcr:
        def __init__(self, **kwargs: object) -> None:
            received.update(kwargs)

    fake_module = ModuleType("paddleocr")
    fake_module.PaddleOCR = FakePaddleOcr  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "paddleocr", fake_module)
    monkeypatch.setattr(engine_module, "model_directory_ready", lambda *_args: True)
    monkeypatch.setattr(
        engine_module.metadata,
        "version",
        lambda package: {"paddleocr": "3.7.0", "onnxruntime": "1.23.2"}[package],
    )

    PaddleLocalOcrEngine(
        settings_factory(
            ocr_detection_model_dir=tmp_path / "det",
            ocr_recognition_model_dir=tmp_path / "rec",
            ocr_cpu_threads=3,
            ocr_memory_profile=memory_profile,
        )
    ).ensure_ready()

    assert received["engine"] == "onnxruntime"
    expected = {
        "providers": ["CPUExecutionProvider"],
        "intra_op_num_threads": 3,
        "execution_mode": "sequential",
    }
    if memory_profile == "low":
        expected.update(enable_cpu_mem_arena=False, enable_mem_pattern=False)
        assert received["text_recognition_batch_size"] == 1
        assert received["text_det_limit_side_len"] == 1280
        assert received["text_det_limit_type"] == "max"
    else:
        assert "text_recognition_batch_size" not in received
        assert "text_det_limit_side_len" not in received
    assert received["engine_config"] == expected


def test_paddle_result_contract_rejects_mismatch_without_runtime(
    settings_factory,
) -> None:
    class Result:
        json = {"res": {"rec_texts": ["文字"], "rec_scores": []}}

    class Pipeline:
        def predict(self, _path: str) -> list[Result]:
            return [Result()]

    engine = PaddleLocalOcrEngine(settings_factory())
    engine._pipeline = Pipeline()
    with pytest.raises(OcrRuntimeError, match="数量不一致"):
        engine.recognize("not-opened-by-fake-pipeline.png")


@pytest.mark.parametrize("preserve_layout", [False, True])
def test_paddle_recovers_passenger_route_from_separate_header_guided_cell_crops(
    settings_factory, preserve_layout,
) -> None:
    texts = [
        "出行人",
        "有效身份证件号",
        "出行日期",
        "出发地",
        "到达地",
        "等级",
        "交通工具类型",
        "测试用户",
        "2026-07-01",
        "甲方园区(北乙方酒店(南",
        "无",
        "出租车",
        "门)",
        "门)",
    ]
    boxes = [
        [50, 100, 110, 120],
        [170, 100, 300, 120],
        [390, 100, 470, 120],
        [570, 100, 630, 120],
        [790, 100, 850, 120],
        [950, 100, 1010, 120],
        [1040, 100, 1150, 120],
        [50, 122, 110, 144],
        [380, 122, 470, 144],
        [500, 122, 930, 144],
        [950, 122, 990, 144],
        [1060, 122, 1120, 144],
        [570, 146, 620, 166],
        [800, 146, 850, 166],
    ]

    class PageImage:
        shape = (1000, 1200, 3)

    class Result(dict):
        json = {
            "res": {
                "rec_texts": texts,
                "rec_scores": [0.99] * len(texts),
                "rec_boxes": boxes,
            }
        }

        def __init__(self) -> None:
            super().__init__({"doc_preprocessor_res": {"output_img": PageImage()}})

    class Pipeline:
        def __init__(self) -> None:
            self.calls = 0

        def predict(self, value: object) -> list[Result]:
            assert value == "passenger-invoice.png"
            self.calls += 1
            return [Result()]

    pipeline = Pipeline()
    engine = PaddleLocalOcrEngine(settings_factory())
    engine._pipeline = pipeline
    crop_regions: list[tuple[int, int, int, int]] = []

    def recognize_region(
        _page_image: object,
        region: tuple[int, int, int, int],
    ) -> list[OcrLine]:
        crop_regions.append(region)
        if len(crop_regions) == 1:
            return [OcrLine("甲方园区(北", 0.98), OcrLine("门)", 0.97)]
        return [OcrLine("乙方酒店(南", 0.98), OcrLine("门)", 0.97)]

    engine._recognize_region = recognize_region  # type: ignore[attr-defined,method-assign]

    if preserve_layout:
        lines, layout = engine.recognize_itinerary(
            "passenger-invoice.png", include_receipt_fields=True,
        )
        assert "出发地" in layout
    else:
        lines = engine.recognize("passenger-invoice.png")

    assert pipeline.calls == 1
    assert len(crop_regions) == 2
    assert OcrLine("行程路线：甲方园区(北门)-乙方酒店(南门)", 0.97) in lines


async def test_invoice_pdf_reads_labeled_total_without_inspecting_currency(receipt_pdf):
    native = ("Hotel invoice", "入住日期：2026-04-18", "Total $108.00")
    service, stored, engine = receipt_pdf(native)

    parsed = await service.recognize_file(stored, reference_year=2026)

    assert engine.calls == 0
    assert str(parsed.amount) == "108.00"
    assert parsed.date.isoformat() == "2026-04-18"
