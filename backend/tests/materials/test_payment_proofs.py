from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.models.reimbursement import ReimbursementDraft
from app.ocr.engine import FakeOcrEngine
from app.ocr.materials import classify_material
from app.ocr.payment_proofs import payment_proof_details
from app.ocr.types import OcrLine
from app.schemas.reimbursements import ReimbursementDraftInput
from tests.conftest import mock_login
from tests.helpers.materials import insert_draft
from tests.helpers.receipts import upload_image_bytes
from tests.materials.test_material_classification import _auto_upload, _pages, _recognize
from tests.ocr.test_itinerary_ocr import _digital_pdf

CARD_PAYMENT = (
    "付款凭证 电子回单\n转账金额\n￥50.00\n币种\n人民币\n收款账户\n1234 **** 6116\n"
    "付款账户\n1234 **** 5956\n附言\n制卡费\n业务日期\n2026-07-09 21:34:01"
)
EXPECTED = {
    "amount": "50.00",
    "date": "2026-07-09",
    "description": "制卡费",
    "categoryId": None,
}
BANK_PURCHASE = (
    "交易明细详情\n￥68.50\n卡号\n1234 *** 5678\n交易时间\n2026/09/03 12:30\n"
    "交易国家/地区\n中国\n交易描述\n测试支付-消费-测试商户\n结算金额\n￥68.50\n"
    "记账时间\n2026/09/04"
)
BANK_PURCHASE_JOINED_TIME = BANK_PURCHASE.replace("2026/09/03 12:30", "2026/09/0312:30")


@pytest.mark.parametrize(
    "text",
    [
        BANK_PURCHASE,
        BANK_PURCHASE_JOINED_TIME,
        BANK_PURCHASE_JOINED_TIME.replace("2026/09/04", "2026/09/0409:45:01"),
    ],
)
def test_posted_bank_purchase_is_payment_proof_with_optional_manual_entry_hints(
    text, settings_factory, tmp_path, run_itinerary_in_process
):
    class CountingOcr(FakeOcrEngine):
        calls = 0

        def recognize(self, _path):
            self.calls += 1
            return [OcrLine(line, 0.95) for line in text.splitlines()]

    path = tmp_path / "unrelated-name.jpg"
    path.write_bytes(upload_image_bytes())
    settings = settings_factory()
    engine = CountingOcr()
    result = run_itinerary_in_process(
        str(path),
        "jpg",
        {},
        settings.pdf_limits,
        settings.ocr_worker_limits,
        2026,
        engine,
        "auto",
    )
    assert result["ok"] and result["materialKind"] == "payment_proof"
    assert result["paymentDetails"] == {
        "amount": "68.50",
        "date": "2026-09-03",
        "description": "测试支付-消费-测试商户",
        "categoryId": None,
    }
    assert "expense" not in result
    assert engine.calls == 1


@pytest.mark.parametrize(
    "text",
    [
        BANK_PURCHASE.replace("记账时间\n2026/09/04", "待入账"),
        BANK_PURCHASE.replace("记账时间\n2026/09/04", "记账时间\n--"),
        BANK_PURCHASE.replace("消费", "退款"),
        BANK_PURCHASE.replace("消费", "收入"),
        BANK_PURCHASE.replace("￥68.50", "-68.50元"),
        BANK_PURCHASE.replace("卡号\n1234 *** 5678\n", ""),
        BANK_PURCHASE.replace("交易时间\n2026/09/03 12:30\n", ""),
        BANK_PURCHASE.replace("结算金额\n￥68.50\n", ""),
        BANK_PURCHASE.replace("交易明细详情\n", ""),
        BANK_PURCHASE + "\n结算金额\n￥80.00",
        BANK_PURCHASE + "\n交易失败",
        BANK_PURCHASE + "\n已撤销",
        BANK_PURCHASE + "\n预授权",
        BANK_PURCHASE.replace("2026/09/04", "2026/09/02"),
        BANK_PURCHASE.replace("￥68.50", "￥0.00"),
        BANK_PURCHASE_JOINED_TIME.replace("结算金额\n￥68.50\n", ""),
        BANK_PURCHASE_JOINED_TIME.replace("2026/09/0312:30", "2026/09/0325:30"),
        BANK_PURCHASE_JOINED_TIME.replace("2026/09/0312:30", "2026/09/3112:30"),
        BANK_PURCHASE_JOINED_TIME.replace("2026/09/04", "2026/09/0211:30"),
        BANK_PURCHASE_JOINED_TIME + "\n交易时间\n2026/09/0211:30",
    ],
)
def test_bank_transaction_requires_posted_purchase_evidence(text):
    assert classify_material(_pages(text), page_count=1)[0] == "unknown"
    assert payment_proof_details(_pages(text), reference_year=2026)["amount"] is None


@pytest.mark.parametrize("state", ["待入账", "退款成功", "交易失败", "预授权", "贷方", "已撤销"])
def test_success_banner_does_not_override_conflicting_bank_state(state):
    text = BANK_PURCHASE + "\n交易成功\n" + state
    assert classify_material(_pages(text), page_count=1)[0] == "unknown"
    assert payment_proof_details(_pages(text), reference_year=2026)["amount"] is None


def test_unsupported_bank_document_cannot_bypass_state_guard_by_adding_a_page():
    pages = _pages(BANK_PURCHASE + "\n交易成功\n待入账") + _pages("其他说明")
    assert classify_material(pages, page_count=2)[0] == "unknown"


def test_transfer_hints_are_labeled_and_do_not_use_account_numbers():
    assert payment_proof_details(_pages(CARD_PAYMENT), reference_year=2026) == EXPECTED


def test_joined_bank_timestamp_rule_does_not_apply_to_transfer_receipts():
    pages = _pages(CARD_PAYMENT.replace("2026-07-09 21:34:01", "2026-07-0921:34:01"))
    assert payment_proof_details(pages, reference_year=2026) == {**EXPECTED, "date": None}


@pytest.mark.parametrize(
    "text",
    [
        "付款成功\n收款账户 999999\n交易单号 50000000\n余额 ￥10000.00",
        "付款成功\n支付金额 -50.00元\n收款方 测试商户",
        "付款成功\n支付金额 0.00元\n收款方 测试商户",
        "付款成功\n支付金额 50.00元\n支付金额 80.00元\n收款方 测试商户",
        "付款成功\n支付金额\n交易单号\n50000000\n收款方 测试商户",
        "付款失败\n支付金额 ￥50.00\n收款方 测试商户",
        "退款成功\n支付金额 ￥50.00\n收款方 测试商户",
        "付款成功\n支付金额 ￥50.00\n支付金额 ￥80.00\n收款方 测试商户",
        "付款成功\n支付金额 ￥100.00元\n退款成功\n退款金额 ￥100.00元",
        "付款成功\n付款金额 ¥21.00\n支付金额 ¥100.00 / ¥650.00\n收款方 测试商户",
        "付款成功\n付款金额\n¥21.00\n¥650.00\n收款方 测试商户",
        "付款成功\n付款金额 ¥21.00\n/ ¥650.00\n收款方 测试商户",
    ],
)
def test_uncertain_amounts_stay_empty_for_manual_confirmation(text):
    result = payment_proof_details(_pages(text), reference_year=2026)
    assert result["amount"] is None
    assert result["categoryId"] is None


def test_payment_reads_longer_amount_label_and_rejects_ambiguous_bank_amount():
    transfer = _pages("付款成功\n实付金额 ¥50.00\n实付 ¥50.00")
    details = payment_proof_details(transfer, reference_year=2026)
    assert details["amount"] == "50.00"
    pages = _pages(BANK_PURCHASE + "\n结算金额 ￥68.50 / ￥89.00")
    assert classify_material(pages, page_count=1)[0] == "unknown"
    assert payment_proof_details(pages, reference_year=2026)["amount"] is None


def test_conflicting_dates_descriptions_or_multiple_pages_are_not_prefilled():
    text = CARD_PAYMENT + "\n业务日期 2026-07-10\n备注 其他费用"
    result = payment_proof_details(_pages(text), reference_year=2026)
    assert result["date"] is None and result["description"] is None
    assert payment_proof_details(_pages(text) * 2, reference_year=2026) == {
        "amount": None,
        "date": None,
        "description": None,
        "categoryId": None,
    }


def test_electronic_payment_receipt_uses_native_text_and_never_returns_expense(
    settings_factory, tmp_path, monkeypatch, run_itinerary_in_process
):
    path = tmp_path / "payment.pdf"
    _digital_pdf(path, ("valid fixture",))
    monkeypatch.setattr(
        "app.ocr.itinerary_worker.PdfReader",
        lambda *_args, **_kwargs: SimpleNamespace(
            pages=[SimpleNamespace(extract_text=lambda **_kwargs: CARD_PAYMENT)]
        ),
    )

    class NeverOcr(FakeOcrEngine):
        def recognize(self, _path):
            raise AssertionError("An electronic payment receipt must not invoke image OCR")

    settings = settings_factory()
    result = run_itinerary_in_process(
        str(path),
        "pdf",
        {},
        settings.pdf_limits,
        settings.ocr_worker_limits,
        2026,
        NeverOcr(),
        "auto",
    )
    assert result["ok"]
    assert result["materialKind"] == "payment_proof"
    assert result["paymentDetails"] == EXPECTED
    assert "expense" not in result


def test_photographed_payment_receipt_uses_only_one_ocr_pass(
    settings_factory, tmp_path, run_itinerary_in_process
):
    class CountingOcr(FakeOcrEngine):
        calls = 0

        def recognize(self, _path):
            self.calls += 1
            return [OcrLine(text, 0.95) for text in CARD_PAYMENT.splitlines()]

    path = tmp_path / "payment.jpg"
    path.write_bytes(upload_image_bytes())
    settings = settings_factory()
    engine = CountingOcr()
    result = run_itinerary_in_process(
        str(path),
        "jpg",
        {},
        settings.pdf_limits,
        settings.ocr_worker_limits,
        2026,
        engine,
        "auto",
    )
    assert result["paymentDetails"] == EXPECTED
    assert result["materialKind"] == "payment_proof"
    assert "expense" not in result
    assert engine.calls == 1


def test_payment_details_survive_reload_without_creating_or_hydrating_expense(client_factory):
    client = client_factory(
        auth_mock_enabled=True,
        ocr_enabled=True,
        ocr_engine=FakeOcrEngine({"*": [OcrLine(text, 1) for text in CARD_PAYMENT.splitlines()]}),
    )
    csrf = str(mock_login(client)["csrfToken"])
    draft_id = insert_draft(client)
    with client.app.state.database_session_factory() as database:
        before = database.get(ReimbursementDraft, draft_id).input_json
    uploaded = _auto_upload(client, csrf, draft_id)
    file_id = uploaded["file"]["id"]
    recognized = _recognize(client, csrf, draft_id, file_id, uploaded["revision"])
    file = recognized["file"]
    assert file["role"] == "ATTACHMENT_ONLY"
    assert file["attachmentKind"] == "payment_proof"
    assert file["ocrResult"] is None
    assert file["paymentDetails"] == EXPECTED
    listed = client.get(f"/api/reimbursements/drafts/{draft_id}/files").json()["data"]
    assert listed["items"][0] == file
    with client.app.state.database_session_factory() as database:
        after = database.get(ReimbursementDraft, draft_id).input_json
        assert ReimbursementDraftInput.model_validate_json(
            after
        ) == ReimbursementDraftInput.model_validate_json(before)

@pytest.mark.parametrize("amount", ["50.00", "50.00 USD", "50.00 CNY", "EUR 50.00"])
def test_payment_amount_is_independent_of_currency_and_description(amount):
    text = f"付款成功\n付款金额 {amount}\n摘要 Try Again 咖啡"
    assert payment_proof_details(_pages(text), reference_year=2026)["amount"] == "50.00"
