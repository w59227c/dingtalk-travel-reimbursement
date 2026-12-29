from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from datetime import date
from decimal import Decimal
from io import BytesIO
from types import SimpleNamespace

import pytest
from PIL import Image
from pypdf import PdfReader, PdfWriter

from app.core.errors import ApiError
from app.domain.material_classification import material_classification
from app.models.reimbursement import ReimbursementDraft, ReimbursementDraftFile
from app.ocr.engine import FakeOcrEngine, OcrRuntimeError
from app.ocr.itinerary import ItineraryPage
from app.ocr.materials import classify_material
from app.ocr.parsers import ReceiptParserRegistry
from app.ocr.types import InvoiceQrEvidence, OcrLine, ParseContext
from app.ocr.waybills import waybill_details
from app.schemas.reimbursements import ReimbursementDraftInput
from app.services.materials.reimbursement_evidence import validate_draft_file_references
from app.services.materials.reimbursement_files import recognize_draft_file
from app.services.reimbursement.reimbursement_drafts import DraftActor
from tests.conftest import mock_login
from tests.helpers.materials import insert_draft, material_draft_input, upload_file
from tests.helpers.receipts import named_image_bytes, upload_image_bytes
from tests.ocr.test_itinerary_ocr import _digital_pdf

ITINERARY = (
    "出行行程单\n行程金额合计：12.30元\n乘车日期：2026-09-03\n"
    "起点：测试起点\n终点：测试终点\n订单号：ORDER-00123"
)
INVOICE = "电子发票\n开票日期：2026-09-03\n价税合计：12.30\n旅客运输服务"
PAYMENT = "付款成功\n支付金额：512.30元\n收款方：测试商户\n2026-09-03"


def _pages(text: str) -> list[ItineraryPage]:
    return [
        ItineraryPage(1, tuple(OcrLine(line, 1) for line in text.splitlines()), text, "pdf_text")
    ]


def _text_and_image_pdf(tmp_path, *, image_size=(200, 100)):
    stored = _digital_pdf(tmp_path / "native.pdf", ("Invoice\n2026-11-13\nGrand Total: 650.00",))
    writer = PdfWriter(clone_from=stored.path)
    with Image.new("RGB", image_size, "white") as image, BytesIO() as stream:
        image.save(stream, format="PDF")
        stream.seek(0)
        writer.pages[0].merge_page(PdfReader(stream).pages[0])
        with (tmp_path / "mixed-layer.pdf").open("wb") as output:
            writer.write(output)
    return tmp_path / "mixed-layer.pdf"


@pytest.mark.parametrize(
    "text,kind",
    [
        (INVOICE, "expense"),
        (ITINERARY, "itinerary"),
        (ITINERARY + "\n关联发票号码：12345678901234567890", "itinerary"),
        ("航空运输电子客票行程单\n起点：北京\n终点：上海\n合计：1230元", "expense"),
        ("铁路电子客票\n车次 G123\n票价 510元", "expense"),
        ("G123 2026-09-03 二等座 北京南 → 上海虹桥 ￥510.00", "expense"),
        ("Guest Invoice\nTotal: 97600000 VND", "expense"),
        (PAYMENT, "payment_proof"),
        ("Payment receipt\nAmount: 123.00 USD\nPayee: Example", "payment_proof"),
        ("金额：999\n2026-09-03\n起点：测试起点\n终点：测试终点", "unknown"),
        ("行程单\n请在出差后提交相关材料", "unknown"),
        (INVOICE + "\n备注：需要附行程单", "expense"),
        (ITINERARY + "\n" + INVOICE, "unknown"),
        (PAYMENT + "\n" + INVOICE, "unknown"),
    ],
)
def test_routing_uses_document_structure_not_keywords_alone(text, kind):
    assert classify_material(_pages(text), page_count=1)[0] == kind


@pytest.mark.parametrize(
    "numbers,reason",
    [
        ([None, None], "此 PDF 有多页，请上传单页发票原件。"),
        ([1, 1], "此 PDF 有多页，请上传单页发票原件。"),
        ([1, 2], "此文件包含多张发票，请将每张发票单独上传。"),
        ([1, 2, 3, 4], "此文件包含多张发票，请将每张发票单独上传。"),
    ],
)
def test_multi_page_invoice_guidance_requires_evidence_for_multiple_invoices(numbers, reason):
    pages = [
        replace(
            _pages(INVOICE + (f"\n发票号码：{number:020d}" if number is not None else ""))[0],
            number=index,
        )
        for index, number in enumerate(numbers, 1)
    ]
    assert classify_material(pages, page_count=len(pages)) == ("unknown", reason)
    raw = json.dumps({"_materialClassification": {
        "status": "needs_confirmation", "reason": reason,
    }})
    assert material_classification(raw)["reasonCode"] == "single_page_required"


def test_existing_multi_page_classification_keeps_split_guidance_on_readback():
    raw = json.dumps({"_materialClassification": {
        "status": "needs_confirmation", "pageCount": 2,
        "reason": "多页或混合票据请拆分为单张发票，或确认作为证明材料",
    }})
    result = material_classification(raw)
    assert result["reason"] == "此 PDF 有多页，请上传单页发票原件。"
    assert result["reasonCode"] == "single_page_required"


def test_photographed_meter_receipt_with_obscured_title_uses_one_ocr_pass(
    settings_factory, tmp_path, run_itinerary_in_process
):
    # The stamp obscures 机打 in the title; tilted OCR places the total before its label.
    text = (
        "通用发票\n发票代码：123456789012\n发票号码：12345678\n车号\n皖A\n工号\n"
        "2026-07-05\n日期\n22:07-22:42\n时间\n单价\n3.00元\n里程\n45.1km\n"
        "00:00.07\n等候\n除客户名称外手写无效\n128.60元\n金额\n卡原额\n余额发票专用章"
    )

    class CountingOcr(FakeOcrEngine):
        calls = 0

        def recognize(self, _path):
            self.calls += 1
            return [OcrLine(value, 0.95) for value in text.splitlines()]

    image = tmp_path / "unrelated-name.jpg"
    image.write_bytes(upload_image_bytes())
    engine = CountingOcr()
    settings = settings_factory()
    result = run_itinerary_in_process(
        str(image),
        "jpg",
        {},
        settings.pdf_limits,
        settings.ocr_worker_limits,
        2026,
        engine,
        "auto",
    )
    assert result["materialKind"] == "expense"
    parsed = result["expense"]
    assert parsed.receipt_type == "taxi_receipt"
    assert parsed.amount == Decimal("128.60")
    assert parsed.date == date(2026, 7, 5)
    assert parsed.transport_type == "taxi" and not parsed.requires_itinerary
    assert engine.calls == 1


def test_meter_fields_without_invoice_evidence_still_require_material_confirmation():
    assert (
        classify_material(_pages("车号 A12345\n工号 123\n里程 45.1km\n单价 3元"), page_count=1)[0]
        == "unknown"
    )


@pytest.mark.parametrize("font_failure", [False, True])
def test_native_pdf_classifies_and_parses_in_one_extraction(
    settings_factory, tmp_path, monkeypatch, font_failure, run_itinerary_in_process
):
    if font_failure:
        from pypdf import PageObject
        from pypdf.errors import PdfReadError

        def failed_text(*args, **kwargs):
            raise PdfReadError("More than one /FontFile found")

        monkeypatch.setattr(PageObject, "extract_text", failed_text)

    class NoOcr(FakeOcrEngine):
        def recognize(self, _path):
            raise AssertionError("native text should not start OCR")

    settings = settings_factory()
    stored = _digital_pdf(
        tmp_path / "irrelevant-name.pdf",
        ("Guest Invoice\nDate: 2026-09-03\nTotal amount: 97600000 VND",),
    )
    result = run_itinerary_in_process(
        str(stored.path),
        "pdf",
        {},
        settings.pdf_limits,
        settings.ocr_worker_limits,
        2026,
        NoOcr(),
        "auto",
    )
    assert result["ok"] and result["materialKind"] == "expense"
    assert result["expense"].amount == Decimal("97600000.00")
    assert result["expense"].category.value == "lodging"


@pytest.mark.parametrize(
    "native,scanned,expected_amount,expected_description",
    [
        (
            "电子发票\n开票日期：2026-09-03\n乘车日期：2026-09-02\n"
            "旅客运输服务\n交通工具类型：出租车\n价税合计：12.30",
            "行程路线：测试起点-测试终点",
            Decimal("12.30"),
            "测试起点-测试终点",
        ),
    ],
)
def test_auto_pdf_recovers_missing_fields_once_and_keeps_native_evidence(
    settings_factory,
    tmp_path,
    monkeypatch,
    run_itinerary_in_process,
    native,
    scanned,
    expected_amount,
    expected_description,
):
    settings = settings_factory()
    stored = _digital_pdf(tmp_path / "partial.pdf", ("valid fixture",))
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.PdfReader",
        lambda *_args, **_kwargs: SimpleNamespace(
            pages=[SimpleNamespace(extract_text=lambda **_kwargs: native)]
        ),
    )

    class CountingOcr(FakeOcrEngine):
        calls = 0

        def recognize(self, _path):
            self.calls += 1
            return [OcrLine(line, 1) for line in scanned.splitlines()]

    engine = CountingOcr()
    result = run_itinerary_in_process(
        str(stored.path),
        "pdf",
        {},
        settings.pdf_limits,
        settings.ocr_worker_limits,
        2026,
        engine,
        "auto",
    )
    assert result["materialKind"] == "expense"
    parsed = result["expense"]
    assert parsed.amount == expected_amount
    assert parsed.date is not None
    if expected_description:
        assert parsed.description == expected_description
    assert engine.calls == 1


def test_auto_expense_requires_printed_label_even_with_qr_amount(
    settings_factory, tmp_path, monkeypatch, run_itinerary_in_process
):
    settings = settings_factory()
    stored = _digital_pdf(tmp_path / "invoice.pdf", ("valid fixture",))
    native = "电子发票\n开票日期：2026-09-03\n餐饮服务\n金额未能读取"
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.PdfReader",
        lambda *_args, **_kwargs: SimpleNamespace(
            pages=[SimpleNamespace(extract_text=lambda **_kwargs: native)]
        ),
    )
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.decode_invoice_qr",
        lambda *_args, **_kwargs: InvoiceQrEvidence(Decimal("123.45"), date(2026, 9, 3)),
        raising=False,
    )
    result = run_itinerary_in_process(
        str(stored.path),
        "pdf",
        {},
        settings.pdf_limits,
        settings.ocr_worker_limits,
        2026,
        FakeOcrEngine({"*": [OcrLine(native, 1)]}),
        "auto",
    )
    assert result["materialKind"] == "expense"
    assert result["expense"].amount is None
    assert "MISSING_AMOUNT" in result["expense"].warnings


@pytest.mark.parametrize("mode", ["auto", "expense"])
@pytest.mark.parametrize("small_image", [False, True])
def test_failed_supplemental_ocr_keeps_native_invoice_candidate(
    settings_factory,
    tmp_path,
    monkeypatch,
    run_itinerary_in_process,
    mode,
    small_image,
):
    settings = settings_factory()
    path = (
        _text_and_image_pdf(tmp_path, image_size=(25, 25)) if small_image
        else _digital_pdf(tmp_path / "invoice.pdf", ("valid fixture",)).path
    )
    native = "电子发票\n开票日期：2026-09-03\n旅客运输服务\n交通工具类型：出租车\n价税合计：12.30"
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.PdfReader",
        lambda *_args, **_kwargs: SimpleNamespace(
            pages=[SimpleNamespace(extract_text=lambda **_kwargs: native)]
        ),
    )

    class FailedOcr(FakeOcrEngine):
        def recognize(self, _path):
            raise OcrRuntimeError("测试补读失败")

    result = run_itinerary_in_process(
        str(path),
        "pdf",
        {},
        settings.pdf_limits,
        settings.ocr_worker_limits,
        2026,
        FailedOcr(),
        mode,
    )
    assert result["materialKind"] == "expense"
    assert result["expense"].amount == Decimal("12.30")
    assert result["expense"].date == date(2026, 9, 3)


@pytest.mark.parametrize("mode", ["auto", "expense"])
@pytest.mark.parametrize("image_size", [(25, 25), (200, 100)])
def test_complete_native_receipt_requires_model_only_for_document_images(
    settings_factory, tmp_path, monkeypatch, run_itinerary_in_process, mode, image_size,
):
    settings = settings_factory()
    path = _text_and_image_pdf(tmp_path, image_size=image_size)
    native = "电子发票\n开票日期：2026-09-03\n办公用品\n价税合计：12.30"
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.PdfReader",
        lambda *_args, **_kwargs: SimpleNamespace(
            pages=[SimpleNamespace(extract_text=lambda **_kwargs: native)]
        ),
    )

    class UnavailableOcr(FakeOcrEngine):
        calls = 0

        def recognize(self, _path):
            self.calls += 1
            raise OcrRuntimeError("测试模型不可用")

    ocr = UnavailableOcr()
    result = run_itinerary_in_process(
        str(path), "pdf", {}, settings.pdf_limits, settings.ocr_worker_limits, 2026, ocr, mode,
    )
    if image_size == (25, 25):
        assert ocr.calls == 0
        assert result["materialKind"] == "expense"
        assert result["expense"].amount == Decimal("12.30")
        assert result["expense"].date == date(2026, 9, 3)
    else:
        assert ocr.calls == 1
        if mode == "auto":
            assert result["materialKind"] == "unknown"
            assert "expense" not in result
        else:
            assert result["code"] == "OCR_FAILED"


def test_auto_scan_cap_and_all_page_safety_are_retained(
    settings_factory, tmp_path, run_itinerary_in_process
):
    settings = settings_factory()
    engine = FakeOcrEngine({"*": [OcrLine(line, 1) for line in ITINERARY.splitlines()]})
    stored = _digital_pdf(tmp_path / "scan.pdf", ("",) * 6)
    result = run_itinerary_in_process(
        str(stored.path),
        "pdf",
        {},
        settings.pdf_limits,
        settings.ocr_worker_limits,
        2026,
        engine,
        "auto",
    )
    assert result["materialKind"] == "unknown"
    writer = PdfWriter()
    writer.add_blank_page(width=595, height=842)
    writer.add_blank_page(width=100000, height=100000)
    with stored.path.open("wb") as handle:
        writer.write(handle)
    result = run_itinerary_in_process(
        str(stored.path),
        "pdf",
        {},
        settings.pdf_limits,
        settings.ocr_worker_limits,
        2026,
        engine,
        "auto",
    )
    assert result["ok"] is False and result["code"] == "PDF_PAGE_TOO_LARGE"


def _auto_upload(client, csrf, draft_id, *, content=None, name="material.png", revision=1):
    if content is None:
        content = named_image_bytes(name)
    response = client.post(
        f"/api/reimbursements/drafts/{draft_id}/files",
        params={"expectedRevision": revision, "role": "ATTACHMENT_ONLY", "autoClassify": True},
        headers={"X-CSRF-Token": csrf},
        files=[("files[]", (name, content, "application/octet-stream"))],
    )
    assert response.status_code == 201, response.text
    return response.json()["data"]


WAYBILL = """合成物流电子发票 — 运单明细
#  运单号码  寄件时间  寄方  寄件地  收方  收件地  运单金额(元)
1    SF90000000000012026/11/13 09:42    测试寄方    示范甲市    测试收方    示范乙市    18.20
2    SF9000000000002 2026/11/14    模拟寄方    示范丙市    模拟收方    示范丁市    21.80
开票时间 发票号码
2026/11/15 99000000000000123456
发票总金额(元)
40.00"""


def test_waybill_statement_uses_table_structure_and_separates_touching_columns():
    pages = _pages(WAYBILL)
    assert classify_material(pages, page_count=1) == ("waybill", None)
    details = waybill_details(pages)
    assert details["invoiceDate"] == "2026-11-15"
    assert details["invoiceNumber"] == "99000000000000123456"
    assert details["total"] == "40.00"
    assert details["shipments"] == [
        {
            "number": "SF9000000000001", "date": "2026-11-13", "time": "09:42",
            "sender": "测试寄方", "senderCity": "示范甲市",
            "recipient": "测试收方", "recipientCity": "示范乙市", "amount": "18.20",
        },
        {
            "number": "SF9000000000002", "date": "2026-11-14", "time": None,
            "sender": "模拟寄方", "senderCity": "示范丙市",
            "recipient": "模拟收方", "recipientCity": "示范丁市", "amount": "21.80",
        },
    ]
    assert classify_material(_pages("电子发票\n备注：详见运单明细"), page_count=1)[0] == "expense"


@pytest.mark.parametrize(
    "invoice",
    [
        "电子发票（普通发票）\n发票号码：99000000000000123456\n开票日期：2026-11-13\n合计：¥24.00",
        "电子发票（详见运单明细）\n发票号码：99000000000000123456\n开票日期：2026-11-13\n合计：¥24.00",
        "航空运输电子客票行程单\n起点：测试站\n终点：示范站\n合计：¥24.00",
        "Guest Invoice\nTotal: 24.00",
        "铁路火车票\n车次 G123\n票价 ¥510.00\n2026-11-13",
    ],
)
def test_invoice_pages_do_not_become_optional_waybill_attachments(invoice):
    assert classify_material(_pages(invoice), page_count=1)[0] == "expense"
    for texts in ((invoice, WAYBILL), (WAYBILL, invoice)):
        pages = [replace(_pages(text)[0], number=index) for index, text in enumerate(texts, 1)]
        assert classify_material(pages, page_count=2) == (
            "unknown", "材料同时包含运单和票据，请拆分文件或确认用途",
        )


@pytest.mark.parametrize("summary", ["100.00 / 720.00", "100.00\n发票总金额(元) 720.00"])
def test_waybill_ambiguous_total_preserves_shipment_rows(summary):
    details = waybill_details(_pages(WAYBILL.removesuffix("40.00") + summary))
    assert details["total"] is None
    assert len(details["shipments"]) == 2


@pytest.mark.parametrize(
    "amount",
    [
        "100.00 / 720.00", "100.00/720.00", "100.00  720.00", "18.20 / 21.80 元",
        "¥18.20 + ¥21.80", "¥18.20 / USD 21.80", "无法辨认",
    ],
)
def test_waybill_ambiguous_shipment_amount_keeps_the_row_and_route(amount):
    text = WAYBILL.replace("18.20", amount)
    details = waybill_details(_pages(text))
    first, second = details["shipments"]
    assert first["number"] == "SF9000000000001"
    assert first["senderCity"] == "示范甲市" and first["recipientCity"] == "示范乙市"
    assert first["amount"] is None
    assert second["amount"] == "21.80"


@pytest.mark.parametrize("separator", ["\n", "一"])
def test_waybill_heading_variants_do_not_hide_separate_receipt_evidence(separator):
    statement = WAYBILL.replace(" — ", separator)
    assert classify_material(_pages(statement), page_count=1) == ("waybill", None)
    assert classify_material(_pages(statement + "\n价税合计：¥24.00"), page_count=1)[0] == "unknown"


def test_waybill_layout_without_row_numbers_with_pdf_compatibility_glyphs():
    text = (
        "合成物流电⼦发票 — 运单明细\n"
        "运单号码 寄件时间 寄⽅ 寄件地 收⽅ 收件地 运单⾦额(元)\n"
        "SF0000000012345 2026/11/12 09:15 测试寄件⼈ 示例城 测试收件⼈ 示例港 20.00\n"
        "开票时间 2026/11/13\n发票号码 00000000000000000001\n发票总⾦额(元) 20.00"
    )
    pages = _pages(text)
    assert classify_material(pages, page_count=1) == ("waybill", None)
    details = waybill_details(pages)
    assert details["invoiceDate"] == "2026-11-13"
    assert details["invoiceNumber"] == "00000000000000000001"
    assert details["total"] == "20.00"
    assert details["shipments"] == [{
        "number": "SF0000000012345", "date": "2026-11-12", "time": "09:15",
        "sender": "测试寄件人", "senderCity": "示例城",
        "recipient": "测试收件人", "recipientCity": "示例港", "amount": "20.00",
    }]


@pytest.mark.parametrize(
    "missing_rows",
    ["none", "first_page", "wrapped_heading", "separate_invoice", "continuation", "scan_failed"],
)
def test_waybill_supplements_only_pages_missing_native_rows(
    settings_factory, monkeypatch, run_itinerary_in_process, missing_rows,
):
    settings = settings_factory()
    continuation = "3 SF9000000000003 2026/11/15 测试寄方 甲市 测试收方 乙市 10.00"
    first = "\n".join(
        line
        for line in WAYBILL.splitlines()
        if missing_rows in {"none", "continuation"} or not line.startswith(("1 ", "2 "))
    )
    if missing_rows in {"wrapped_heading", "separate_invoice"}:
        first = first.replace(" — ", "\n")
    second = WAYBILL.splitlines()[1] if missing_rows == "continuation" else continuation
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.inspect_single_page_pdf",
        lambda *_args, **_kwargs: SimpleNamespace(page_has_images=(False, False)),
    )
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.PdfReader",
        lambda *_args, **_kwargs: SimpleNamespace(
            pages=[
                SimpleNamespace(extract_text=lambda text=text, **_kwargs: text)
                for text in (first, second)
            ]
        ),
    )

    class PageModel(FakeOcrEngine):
        calls = 0

        def recognize(self, _path):
            self.calls += 1
            if missing_rows == "scan_failed":
                raise OcrRuntimeError("无法读取运单表格")
            text = continuation if missing_rows == "continuation" else "\n".join(
                WAYBILL.splitlines()[2:4],
            )
            if missing_rows in {"wrapped_heading", "separate_invoice"}:
                text = "示例快递电子发票\n运单明细\n" + text
            if missing_rows == "separate_invoice":
                text += "\n" + INVOICE
            return [OcrLine(line, 1) for line in text.splitlines()]

    model = PageModel()
    result = run_itinerary_in_process(
        "waybill.pdf", "pdf", {}, settings.pdf_limits, settings.ocr_worker_limits,
        2026, model, "auto",
    )
    assert model.calls == (0 if missing_rows == "none" else 1)
    if missing_rows == "scan_failed":
        assert result["materialKind"] == "unknown"
        assert "未完整识别" in result["reason"]
        return
    if missing_rows == "separate_invoice":
        assert result["materialKind"] == "unknown"
        assert "同时包含运单和票据" in result["reason"]
        return
    assert result["materialKind"] == "waybill"
    details = result["waybillDetails"]
    assert details["total"] == "40.00"
    assert [row["number"] for row in details["shipments"]] == [
        "SF9000000000001", "SF9000000000002", "SF9000000000003",
    ]


@pytest.mark.parametrize("invoice_first", [True, False])
@pytest.mark.parametrize(
    "invoice",
    [
        "电子发票（普通发票）\n发票号码：99000000000000123456\n开票日期：2026-11-13\n合计：¥24.00",
        "铁路火车票\n车次 G123\n票价 ¥510.00",
    ],
)
def test_native_mixed_pdf_keeps_invoice_evidence_without_replacing_it_with_ocr(
    settings_factory, tmp_path, monkeypatch, run_itinerary_in_process, invoice_first, invoice,
):
    settings = settings_factory()
    stored = _digital_pdf(tmp_path / "mixed.pdf", ("first", "second"))
    texts = (invoice, WAYBILL) if invoice_first else (WAYBILL, invoice)
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.PdfReader",
        lambda *_args, **_kwargs: SimpleNamespace(
            pages=[
                SimpleNamespace(extract_text=lambda text=text, **_kwargs: text)
                for text in texts
            ]
        ),
    )

    class NoModel(FakeOcrEngine):
        def recognize(self, _path):
            raise AssertionError("native mixed-document evidence should be retained")

    result = run_itinerary_in_process(
        str(stored.path), "pdf", {}, settings.pdf_limits, settings.ocr_worker_limits,
        2026, NoModel(), "auto",
    )
    assert result["materialKind"] == "unknown"
    assert "拆分" in result["reason"]
    assert "waybillDetails" not in result


@pytest.mark.parametrize("header_only", [False, True])
@pytest.mark.parametrize(("native_receipt", "receipt"), [
    (False, INVOICE),
    (True, INVOICE),
    (False, "交易明细\n卡号：****1234\n交易描述：消费\n结算金额：15.00\n"
            "交易日期：2026-11-13\n记账日期：2026-11-14"),
])
def test_mixed_pdf_checks_independent_receipt_and_waybill_in_either_layer(
    settings_factory, monkeypatch, run_itinerary_in_process, header_only, native_receipt, receipt,
):
    settings = settings_factory()
    waybill = WAYBILL
    if header_only:
        waybill = "\n".join(
            line for line in WAYBILL.splitlines() if not line.startswith(("1 ", "2 "))
        )
    native, scan = (receipt, waybill) if native_receipt else (waybill, receipt)
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.PdfReader",
        lambda *_args, **_kwargs: SimpleNamespace(
            pages=[SimpleNamespace(extract_text=lambda **_kwargs: native)],
        ),
    )
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.inspect_single_page_pdf",
        lambda *_args, **_kwargs: SimpleNamespace(
            page_has_images=(True,), page_has_document_images=(True,),
        ),
    )
    result = run_itinerary_in_process(
        "mixed-layer.pdf", "pdf", {}, settings.pdf_limits, settings.ocr_worker_limits,
        2026, FakeOcrEngine({"*": [OcrLine(line, 1) for line in scan.splitlines()]}), "auto",
    )
    assert result["materialKind"] == "unknown"
    assert "同时包含运单和票据" in result["reason"]
    assert "expense" not in result


@pytest.mark.parametrize("image_kind", ["waybill", "empty", "invoice", "payment", "itinerary"])
def test_automatic_classification_checks_real_pdf_image_resources(
    settings_factory, tmp_path, run_itinerary_in_process, image_kind,
):
    settings = settings_factory()
    path = _text_and_image_pdf(tmp_path)
    image_text = {
        "waybill": WAYBILL, "empty": "", "invoice": "Grand Total: 650.00",
        "payment": PAYMENT, "itinerary": ITINERARY,
    }[image_kind]
    engine = FakeOcrEngine({"*": [OcrLine(line, 1) for line in image_text.splitlines()]})
    result = run_itinerary_in_process(
        str(path), "pdf", {}, settings.pdf_limits, settings.ocr_worker_limits, 2026, engine, "auto",
    )
    if image_kind == "invoice":
        assert result["materialKind"] == "expense"
        assert result["expense"].amount == Decimal("650.00")
    else:
        assert result["materialKind"] == "unknown"
        expected_reason = "同时包含发票和证明" if image_kind in {"payment", "itinerary"} else "拆分"
        assert expected_reason in result["reason"]
        assert "expense" not in result


@pytest.mark.parametrize(
    ("scan_amount", "expected"),
    [("18.2", "18.20"), ("19.20", None), ("18.20 / 21.80", None), ("", "18.20")],
)
def test_waybill_pdf_merges_agreeing_rows_and_leaves_conflicts_blank(
    settings_factory, tmp_path, monkeypatch, run_itinerary_in_process, scan_amount, expected,
):
    settings = settings_factory()
    stored = _digital_pdf(tmp_path / "waybill-layers.pdf", ("synthetic",))
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.PdfReader",
        lambda *_args, **_kwargs: SimpleNamespace(
            pages=[SimpleNamespace(extract_text=lambda **_kwargs: WAYBILL)],
        ),
    )
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.inspect_single_page_pdf",
        lambda *_args, **_kwargs: SimpleNamespace(
            page_has_images=(True,), page_has_document_images=(True,),
        ),
    )
    scan = (
        f"sf9000000000001 2026/11/13 09:42 测试寄方 示范甲市 测试收方 示范乙市 {scan_amount}\n"
        "SF9000000000003 2026/11/15 新寄方 示例城 新收方 示例港 10.00"
    )
    result = run_itinerary_in_process(
        str(stored.path), "pdf", {}, settings.pdf_limits, settings.ocr_worker_limits,
        2026, FakeOcrEngine({"*": [OcrLine(line, 1) for line in scan.splitlines()]}), "auto",
    )
    assert result["materialKind"] == "waybill"
    shipments = result["waybillDetails"]["shipments"]
    assert [row["number"] for row in shipments] == [
        "SF9000000000001", "SF9000000000002", "SF9000000000003",
    ]
    assert shipments[0]["amount"] == expected
    assert shipments[0]["senderCity"] == "示范甲市"


@pytest.mark.parametrize("has_image", [False, True])
def test_auto_pdf_fallback_preserves_native_amount_conflict(
    settings_factory, tmp_path, monkeypatch, run_itinerary_in_process, has_image,
):
    settings = settings_factory()
    stored = _digital_pdf(tmp_path / "invoice-layers.pdf", ("synthetic",))
    native = (
        "电子发票\n开票日期 2026-11-13\n*住宿服务*住宿费\n"
        "价税合计（小写）\n¥21.00\n¥650.00"
    )
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.PdfReader",
        lambda *_args, **_kwargs: SimpleNamespace(
            pages=[SimpleNamespace(extract_text=lambda **_kwargs: native)],
        ),
    )
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.inspect_single_page_pdf",
        lambda *_args, **_kwargs: SimpleNamespace(
            page_has_images=(has_image,), page_has_document_images=(has_image,),
        ),
    )
    engine = FakeOcrEngine({"*": [OcrLine(line, 1) for line in ("价税合计（小写）", "¥21.00")]})
    result = run_itinerary_in_process(
        str(stored.path), "pdf", {}, settings.pdf_limits, settings.ocr_worker_limits,
        2026, engine, "auto",
    )
    assert result["materialKind"] == "expense"
    assert result["expense"].amount is None
    assert "MISSING_AMOUNT" in result["expense"].warnings


@pytest.mark.parametrize(
    "change",
    [
        lambda text: text.replace("SF9000000000001", "YT9000000000001").replace(
            "测试寄方", "高铁站",
        ),
        lambda text: text + "\n备注：请与电子发票一同使用",
        lambda text: text.replace("测试寄方", "电子发票服务点"),
    ],
)
def test_waybill_ignores_receipt_words_from_address_tracking_number_and_notes(change):
    assert classify_material(_pages(change(WAYBILL)), page_count=1) == ("waybill", None)


@pytest.mark.parametrize(
    ("layout_amount", "expected"), [("", "18.20"), ("19.20", None), ("18.20", "18.20")],
)
def test_waybill_checks_matching_rows_from_plain_text_and_layout(layout_amount, expected):
    page = replace(_pages(WAYBILL)[0], layout_text=WAYBILL.replace("18.20", layout_amount))
    assert waybill_details([page])["shipments"][0]["amount"] == expected


def test_small_images_do_not_consume_waybill_ocr_slots(
    settings_factory, tmp_path, monkeypatch, run_itinerary_in_process,
):
    stored = _digital_pdf(tmp_path / "statement.pdf", ("Synthetic shipment statement",) * 6)
    writer = PdfWriter(clone_from=stored.path)
    with Image.new("RGB", (40, 30), "white") as image, BytesIO() as stream:
        image.save(stream, format="PDF")
        stream.seek(0)
        image_page = PdfReader(stream).pages[0]
        for page in writer.pages:
            page.merge_page(image_page)
        writer.write(stored.path)
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.PdfReader",
        lambda *_args, **_kwargs: SimpleNamespace(
            pages=[
                SimpleNamespace(extract_text=lambda **_kwargs: WAYBILL) for _ in range(6)
            ],
        ),
    )

    class NoOcr(FakeOcrEngine):
        def recognize(self, _path):
            raise AssertionError("A readable waybill page with a small icon can use native text")

    settings = settings_factory()
    result = run_itinerary_in_process(
        str(stored.path), "pdf", {}, settings.pdf_limits, settings.ocr_worker_limits,
        2026, NoOcr(), "auto", None, True,
    )
    assert result["materialKind"] == "waybill"
    assert result["diagnostic"]["complete"] is True
    assert len(result["diagnostic"]["extractions"]) == 6


def _recognize(client, csrf, draft_id, file_id, revision):
    response = client.post(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}/ocr",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": revision, "tripYear": 2026},
    )
    assert response.status_code == 200, response.text
    return response.json()["data"]


@pytest.mark.parametrize(
    "text,role,kind,result_kind",
    [
        (INVOICE, "EXPENSE_SOURCE", "other", "expense"),
        (ITINERARY, "ATTACHMENT_ONLY", "itinerary", "itinerary"),
        (PAYMENT, "ATTACHMENT_ONLY", "payment_proof", "payment_proof"),
        ("unknown amount 1000", "ATTACHMENT_ONLY", "other", "unknown"),
    ],
)
def test_auto_upload_persists_purpose_and_only_invoices_return_expense(
    client_factory,
    text,
    role,
    kind,
    result_kind,
):
    client = client_factory(
        auth_mock_enabled=True,
        ocr_enabled=True,
        ocr_engine=FakeOcrEngine({"*": [OcrLine(text, 1)]}),
    )
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = _auto_upload(client, csrf, draft_id)
    file_id = uploaded["file"]["id"]
    assert uploaded["file"]["materialClassification"]["status"] == "pending"
    with client.app.state.database_session_factory() as database:
        with pytest.raises(ApiError, match="确认所有待确认材料"):
            validate_draft_file_references(
                database,
                draft_id=draft_id,
                draft_input=ReimbursementDraftInput.model_validate(material_draft_input()),
                require_submission_proofs=True,
            )
    recognized = _recognize(client, csrf, draft_id, file_id, uploaded["revision"])
    file = recognized["file"]
    assert (file["role"], file["attachmentKind"]) == (role, kind)
    assert file["materialClassification"]["kind"] == result_kind
    if result_kind in {"unknown", "payment_proof"}:
        assert file["ocrResult"] is None
    else:
        assert file["ocrResult"]["status"] == "recognized"
    listed = client.get(f"/api/reimbursements/drafts/{draft_id}/files").json()["data"]
    assert listed["items"][0] == file


def test_failed_auto_classification_keeps_the_actionable_ocr_error(
    client_factory,
    monkeypatch,
):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = _auto_upload(client, csrf, draft_id, name="高铁1.png")

    async def timed_out(*_args, **_kwargs):
        raise ApiError("OCR_TIMEOUT", "材料识别超时，请重试或确认用途", 504)

    monkeypatch.setattr(client.app.state.ocr_service, "recognize_material_file", timed_out)
    response = client.post(
        f"/api/reimbursements/drafts/{draft_id}/files/{uploaded['file']['id']}/ocr",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": uploaded["revision"], "tripYear": 2026},
    )
    assert response.status_code == 200, response.text

    file = response.json()["data"]["file"]
    assert file["ocrStatus"] == "FAILED"
    assert file["ocrResult"] is None
    assert file["materialClassification"] == {
        "status": "needs_confirmation",
        "kind": "unknown",
        "reason": "材料识别超时，请重试或确认用途",
        "pageCount": 1,
        "error": {
            "code": "OCR_TIMEOUT",
            "message": "材料识别超时，请重试或确认用途",
            "requestId": response.headers["X-Request-ID"],
        },
    }


def test_manual_confirmation_same_other_value_clears_pending_and_prevents_reclassification(
    client_factory,
):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = _auto_upload(client, csrf, draft_id)
    file_id = uploaded["file"]["id"]
    patched = client.patch(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 2, "role": "ATTACHMENT_ONLY", "attachmentKind": "other"},
    )
    assert patched.status_code == 200
    assert patched.json()["data"]["file"]["materialClassification"]["status"] == "confirmed"
    with client.app.state.database_session_factory() as database:
        validate_draft_file_references(
            database,
            draft_id=draft_id,
            draft_input=ReimbursementDraftInput.model_validate(material_draft_input()),
            require_submission_proofs=True,
        )
    retry = client.post(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}/ocr",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 3},
    )
    assert retry.status_code == 409


@pytest.mark.parametrize("kind", ["auto", "payment_proof", "other"])
def test_multi_page_material_cannot_be_manually_promoted_to_expense(client_factory, tmp_path, kind):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    stored = _digital_pdf(tmp_path / "multi.pdf", ("", ""))
    response = upload_file(
        client,
        csrf,
        draft_id,
        revision=1,
        content=stored.path.read_bytes(),
        name="multi.pdf",
        role="ATTACHMENT_ONLY",
        auto_classify=kind == "auto",
        attachment_kind="other" if kind == "auto" else kind,
        upload_operation_id=None if kind == "auto" else "b" * 32,
    )
    assert response.status_code == 201, response.text
    uploaded = response.json()["data"]["file"]
    file_id = uploaded["id"]
    classification = uploaded["materialClassification"]
    assert classification["pageCount"] == 2
    if kind != "auto":
        assert classification["status"] == "confirmed"
        assert classification["kind"] == kind
        assert uploaded["ocrStatus"] == "NOT_REQUESTED"
    listed = client.get(f"/api/reimbursements/drafts/{draft_id}/files")
    assert listed.json()["data"]["items"] == [uploaded]
    response = client.patch(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 2, "role": "EXPENSE_SOURCE"},
    )
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "MULTI_PAGE_PDF_UNSUPPORTED"


@pytest.mark.asyncio
async def test_cancelled_auto_classification_remains_blocked_and_can_retry(client_factory):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = _auto_upload(client, csrf, draft_id)
    file_id = uploaded["file"]["id"]
    started = asyncio.Event()

    class BlockingOcr:
        async def recognize_material_file(self, *_args, **_kwargs):
            started.set()
            await asyncio.Event().wait()

    task = asyncio.create_task(
        recognize_draft_file(
            actor=DraftActor("corp-fixed", "mock-user", "100", "测试部门"),
            draft_id=draft_id,
            file_id=file_id,
            expected_revision=2,
            reference_year=2026,
            settings=client.app.state.settings,
            session_factory=client.app.state.database_session_factory,
            staging=client.app.state.reimbursement_staging,
            ocr_service=BlockingOcr(),
        )
    )
    await asyncio.wait_for(started.wait(), timeout=5)
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        assert material_classification(file.ocr_result_json)["status"] == "pending"
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        assert file.ocr_status == "FAILED"
        assert material_classification(file.ocr_result_json)["status"] == "needs_confirmation"
        with pytest.raises(ApiError):
            validate_draft_file_references(
                database,
                draft_id=draft_id,
                draft_input=ReimbursementDraftInput.model_validate(material_draft_input()),
                require_submission_proofs=True,
            )
        assert json.loads(database.get(ReimbursementDraft, draft_id).input_json)["items"]
    assert not list((client.app.state.settings.temp_dir / ".spool").glob("ocr-*"))


def _classified_file(client, csrf, draft_id, kind):
    uploaded = _auto_upload(client, csrf, draft_id)
    file_id = uploaded["file"]["id"]
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        file.processing_role = "EXPENSE_SOURCE" if kind == "expense" else "ATTACHMENT_ONLY"
        file.attachment_kind = "other" if kind == "expense" else kind
        file.ocr_status = "COMPLETE"
        file.ocr_result_json = json.dumps(
            {
                "_materialClassification": {
                    "status": "classified",
                    "kind": kind,
                    "reason": None,
                    "pageCount": 1,
                }
            }
        )
        draft = database.get(ReimbursementDraft, draft_id)
        value = json.loads(draft.input_json)
        value["items"][0]["description"] = "员工已手工修改的说明"
        if kind == "expense":
            value["items"][0]["sourceFileId"] = file_id
        elif kind == "itinerary":
            value["items"][0]["itineraryFileIds"] = [file_id]
        draft.input_json = json.dumps(value, ensure_ascii=False)
        unchanged_input = draft.input_json
        database.commit()
    return file_id, unchanged_input


@pytest.mark.parametrize(
    ("kind", "edits"),
    [
        ("itinerary", {"trips": [{"time": "08:30", "amount": "18.20", "origin": None}]}),
        ("hotel_bill", {"guest": None, "total": "320.00"}),
        ("payment_proof", {}),
        ("waybill", {"shipments": [{"number": "SF9000000000001", "date": None}]}),
    ],
)
def test_optional_material_edits_are_revision_checked_and_read_back(client_factory, kind, edits):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    file_id, unchanged_input = _classified_file(client, csrf, draft_id, kind)
    path = f"/api/reimbursements/drafts/{draft_id}/files"
    revision = client.get(path).json()["data"]["revision"]
    change = {"expectedRevision": revision, "materialEdits": {"kind": kind, **edits}}
    assert client.patch(f"{path}/{file_id}", json=change).status_code == 403
    saved = client.patch(f"{path}/{file_id}", headers={"X-CSRF-Token": csrf}, json=change)
    assert saved.status_code == 200
    assert saved.json()["data"]["file"]["materialEdits"] == change["materialEdits"]
    stale = client.patch(f"{path}/{file_id}", headers={"X-CSRF-Token": csrf}, json=change)
    assert stale.status_code == 409
    file = client.get(path).json()["data"]["items"][0]
    assert file["materialEdits"] == change["materialEdits"]
    assert file["ocrResult"] is None
    assert file["attachmentKind"] == kind
    with client.app.state.database_session_factory() as database:
        assert database.get(ReimbursementDraft, draft_id).input_json == unchanged_input


def test_waybill_classification_and_manual_change_survive_recognition(client_factory):
    client = client_factory(
        auth_mock_enabled=True,
        ocr_enabled=True,
        ocr_engine=FakeOcrEngine({"*": [OcrLine(line, 1) for line in WAYBILL.splitlines()]}),
    )
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = _auto_upload(client, csrf, draft_id)
    file_id = uploaded["file"]["id"]
    recognized = _recognize(client, csrf, draft_id, file_id, uploaded["revision"])
    file = recognized["file"]
    assert file["attachmentKind"] == file["materialClassification"]["kind"] == "waybill"
    assert file["role"] == "ATTACHMENT_ONLY"
    assert file["ocrResult"] is None
    assert len(file["waybillDetails"]["shipments"]) == 2
    edits = {"kind": "waybill", "total": "40.20", "invoiceNumber": None}
    saved = client.patch(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": recognized["revision"], "materialEdits": edits},
    )
    assert saved.status_code == 200
    retried = _recognize(client, csrf, draft_id, file_id, saved.json()["data"]["revision"])
    assert retried["file"]["waybillDetails"] == file["waybillDetails"]
    assert retried["file"]["materialEdits"] == edits


def test_explicit_waybill_without_extractable_fields_reports_incomplete_recognition(client_factory):
    client = client_factory(
        auth_mock_enabled=True,
        ocr_enabled=True,
        ocr_engine=FakeOcrEngine({"*": [OcrLine("合成文件，未包含可读的运单明细", 1)]}),
    )
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    path = f"/api/reimbursements/drafts/{draft_id}/files"
    uploaded = client.post(
        path,
        params={"expectedRevision": 1, "role": "ATTACHMENT_ONLY", "attachmentKind": "waybill"},
        headers={"X-CSRF-Token": csrf},
        files=[("files[]", ("sample.png", upload_image_bytes(), "image/png"))],
    ).json()["data"]
    recognized = _recognize(client, csrf, draft_id, uploaded["file"]["id"], uploaded["revision"])
    file = recognized["file"]
    assert file["status"] == "ACTIVE" and file["attachmentKind"] == "waybill"
    assert file["ocrStatus"] == "FAILED" and file["waybillDetails"] is None
    assert file["ocrResult"]["error"]["code"] == "WAYBILL_NOT_RECOGNIZED"


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["expense", "itinerary", "hotel_bill", "waybill"])
@pytest.mark.parametrize("outcome", ["success", "failed", "cancelled", "interrupted"])
async def test_classified_retry_keeps_purpose_and_employee_input(client_factory, kind, outcome):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    file_id, unchanged_input = _classified_file(client, csrf, draft_id, kind)
    started = asyncio.Event()
    calls = []
    proof_result = {
        "hotel_bill": {"hotelBillDetails": {"guest": "合成入住人"}},
        "waybill": {"waybillDetails": {"total": "40.00"}},
    }.get(kind)
    request_id = "synthetic-classified-retry"

    class DirectedOcr:
        async def recognize_material_file(self, *_args, **_kwargs):
            assert proof_result is not None
            return await self._recognize(kind)

        async def _recognize(self, requested):
            calls.append(requested)
            if outcome == "failed":
                raise ApiError("OCR_FAILED", "测试识别失败", 422)
            if outcome in {"cancelled", "interrupted"}:
                started.set()
                await asyncio.Event().wait()
            if requested == "expense":
                return ReceiptParserRegistry().parse(
                    [OcrLine(line, 1) for line in INVOICE.splitlines()],
                    ParseContext(reference_year=2026),
                )
            if proof_result is not None:
                return proof_result
            return {"fileId": file_id, "kind": "itinerary", "status": "recognized"}

        async def recognize_file(self, *_args, **_kwargs):
            return await self._recognize("expense")

        async def recognize_itinerary_file(self, *_args, **_kwargs):
            return await self._recognize("itinerary")

    task = asyncio.create_task(
        recognize_draft_file(
            actor=DraftActor("corp-fixed", "mock-user", "100", "测试部门"),
            draft_id=draft_id,
            file_id=file_id,
            expected_revision=2,
            reference_year=2026,
            settings=client.app.state.settings,
            session_factory=client.app.state.database_session_factory,
            staging=client.app.state.reimbursement_staging,
            ocr_service=DirectedOcr(),
            request_id=request_id,
        )
    )
    if outcome in {"cancelled", "interrupted"}:
        await asyncio.wait_for(started.wait(), timeout=5)
        if outcome == "interrupted":
            # Another edit forces the cancellation handler's conflict-recovery path.
            with client.app.state.database_session_factory() as database:
                draft = database.get(ReimbursementDraft, draft_id)
                draft.revision += 1
                database.commit()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        await task
    assert calls == [kind]
    with client.app.state.database_session_factory() as database:
        file = database.get(ReimbursementDraftFile, file_id)
        assert material_classification(file.ocr_result_json)["status"] == "classified"
        assert material_classification(file.ocr_result_json)["kind"] == kind
        assert file.processing_role == (
            "EXPENSE_SOURCE" if kind == "expense" else "ATTACHMENT_ONLY"
        )
        payload = json.loads(file.ocr_result_json)
        if outcome == "success":
            assert file.ocr_status == "COMPLETE"
            if proof_result is not None:
                assert all(payload[key] == value for key, value in proof_result.items())
            else:
                assert payload["status"] == "recognized"
        else:
            assert file.ocr_status == "FAILED" and payload["status"] == "failed"
            assert payload["error"]["code"] == {
                "failed": "OCR_FAILED",
                "cancelled": "OCR_CANCELLED",
                "interrupted": "OCR_RESULT_CONFLICT",
            }[outcome]
            assert payload["error"]["requestId"] == request_id
            if kind == "hotel_bill":
                warnings = ["HOTEL_BILL_INCOMPLETE", "HOTEL_BILL_REVIEW_REQUIRED"]
                assert payload["warnings"] == payload["hotelBillDetails"]["warnings"] == warnings
        if kind != "expense" and (proof_result is None or outcome != "success"):
            assert payload["kind"] == kind
        assert database.get(ReimbursementDraft, draft_id).input_json == unchanged_input


def test_classified_payment_proof_does_not_offer_ocr(client_factory):
    client = client_factory(auth_mock_enabled=True)
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    file_id, _ = _classified_file(client, csrf, draft_id, "payment_proof")
    response = client.post(
        f"/api/reimbursements/drafts/{draft_id}/files/{file_id}/ocr",
        headers={"X-CSRF-Token": csrf},
        json={"expectedRevision": 2},
    )
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "REIMBURSEMENT_FILE_OCR_NOT_ALLOWED"


def test_unknown_retry_may_classify_as_expense(client_factory, monkeypatch):
    from app.services.materials.ocr_service import parsed_expense_payload

    client = client_factory(
        auth_mock_enabled=True,
        ocr_enabled=True,
        ocr_engine=FakeOcrEngine({"*": [OcrLine("unreadable", 1)]}),
    )
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    uploaded = _auto_upload(client, csrf, draft_id)
    file_id = uploaded["file"]["id"]
    first = _recognize(client, csrf, draft_id, file_id, 2)
    assert first["file"]["materialClassification"]["status"] == "needs_confirmation"

    async def retry_classification(stored, **_kwargs):
        parsed = ReceiptParserRegistry().parse(
            [OcrLine(line, 1) for line in INVOICE.splitlines()],
            ParseContext(reference_year=2026),
        )
        payload = parsed_expense_payload(stored.temp_id, parsed)
        payload["_materialClassification"] = {
            "status": "classified",
            "kind": "expense",
            "reason": None,
            "pageCount": 1,
        }
        return payload

    monkeypatch.setattr(
        client.app.state.ocr_service, "recognize_material_file", retry_classification
    )
    second = _recognize(client, csrf, draft_id, file_id, first["revision"])
    assert second["file"]["role"] == "EXPENSE_SOURCE"
    assert second["file"]["ocrResult"]["status"] == "recognized"
    assert second["file"]["materialClassification"]["status"] == "classified"
