from __future__ import annotations

import json

import pytest

from app.core.errors import ApiError
from app.models.reimbursement import ReimbursementDraft, ReimbursementDraftFile
from app.ocr.hotel_bills import hotel_bill_details
from app.ocr.materials import classify_material
from app.schemas.reimbursements import ReimbursementDraftInput
from app.services.materials.reimbursement_evidence import validate_draft_file_references
from app.services.reimbursement.reimbursement_drafts import detach_draft_files_from_input
from tests.materials.test_material_classification import _pages
from tests.materials.test_reimbursement_intake import _proof_setup
from tests.reimbursement.test_reimbursement_drafts import _input

HOTEL = (
    "测试酒店\n序号 房型 单价 姓名 入住时间 离店时间 间夜 价格\n"
    "1 大床 100 测试客人 2026-09-01 2026-09-03 2 200\n总合计需支付200"
)


def test_hotel_table_is_auxiliary_even_when_its_heading_has_no_bill_title():
    assert classify_material(_pages(HOTEL), page_count=1)[0] == "hotel_bill"
    assert classify_material(_pages(HOTEL + "\n电子发票 价税合计200"), page_count=1)[0] == "expense"
    assert (
        classify_material(_pages("酒店交易明细\n需支付200\n金额200"), page_count=1)[0] == "unknown"
    )
    assert (
        classify_material(
            _pages(
                "Guest Invoice\nGuest:A\nCheck in:2026-09-01\n"
                "Check out:2026-09-03\nRate100\nTotal 200"
            ),
            page_count=1,
        )[0]
        == "expense"
    )


def test_table_summary_recovers_stay_and_amounts():
    details = hotel_bill_details(_pages(HOTEL))
    assert details == {
        "guest": "测试客人",
        "checkIn": "2026-09-01",
        "checkOut": "2026-09-03",
        "nights": 2,
        "nightlyRate": "100.00",
        "total": "200.00",
        "warnings": ["HOTEL_BILL_REVIEW_REQUIRED"],
    }
    assert "HOTEL_BILL_INCOMPLETE" in hotel_bill_details(_pages("住宿明细"))["warnings"]


def test_hotel_summary_uses_labeled_amount_and_clears_reversed_dates():
    details = hotel_bill_details(_pages(
        "Hotel bill\n入住日期 2026-11-12\n离店日期 2026-11-10\nTotal $123.00"
    ))
    assert details["total"] == "123.00"
    assert details["checkIn"] is None and details["checkOut"] is None
    assert "HOTEL_BILL_INCOMPLETE" in details["warnings"]


def test_hotel_summary_leaves_amounts_above_the_limit_blank():
    details = hotel_bill_details(_pages("Hotel bill\nTotal ¥999999999999999"))
    assert details["total"] is None


@pytest.mark.parametrize(
    ("amount_fields", "expected"),
    [
        ("账单合计 280.00\n已支付 280.00\n需支付 0.00", "280.00"),
        ("账单合计 280.00 已支付 180.00 待付余额 100.00", "280.00"),
        ("已支付 180.00\n需支付 100.00", None),
        ("账单合计 280.00\n总金额 300.00\n需支付 0.00", None),
    ],
)
def test_hotel_total_does_not_include_payment_or_balance(amount_fields, expected):
    assert hotel_bill_details(_pages(f"酒店水单\n{amount_fields}"))["total"] == expected


@pytest.mark.parametrize(
    "ambiguous_total",
    ["账单合计：100.00 / 720.00", "账单合计：100.00\n账单合计：720.00"],
)
def test_hotel_ambiguous_summary_total_is_not_replaced_by_a_table_value(ambiguous_total):
    details = hotel_bill_details(_pages(HOTEL.replace("总合计需支付200", ambiguous_total)))
    assert details["total"] is None
    assert details["nightlyRate"] == "100.00"


@pytest.mark.parametrize("amount", ["0.00", "20.00", "500.00"])
def test_lodging_requires_hotel_bill_at_every_amount(client_factory, monkeypatch, amount):
    client, _, draft_id, _, support = _proof_setup(client_factory, monkeypatch)
    value = _input()
    value["items"][0].update(category="lodging", amount=amount)
    draft_input = ReimbursementDraftInput.model_validate(value)
    with client.app.state.database_session_factory() as database:
        with pytest.raises(ApiError, match="住宿明细"):
            validate_draft_file_references(
                database, draft_id=draft_id, draft_input=draft_input, require_submission_proofs=True
            )
        file = database.get(ReimbursementDraftFile, support)
        file.attachment_kind = "hotel_bill"
        file.ocr_status = "FAILED"
        file.ocr_result_json = json.dumps(
            {"_materialClassification": {"status": "confirmed", "kind": "hotel_bill"}}
        )
        database.commit()
        draft_input.items[0].hotel_bill_file_ids = [support]
        validate_draft_file_references(
            database, draft_id=draft_id, draft_input=draft_input, require_submission_proofs=True
        )


def test_hotel_bill_does_not_satisfy_independent_payment_requirement(client_factory, monkeypatch):
    client, _, draft_id, _, support = _proof_setup(client_factory, monkeypatch)
    value = _input()
    value["items"][0].update(category="lodging", amount="500.01", hotelBillFileIds=[support])
    with client.app.state.database_session_factory() as database:
        database.get(ReimbursementDraftFile, support).attachment_kind = "hotel_bill"
        database.commit()
        draft_input = ReimbursementDraftInput.model_validate(value)
        with pytest.raises(ApiError, match="付款凭证"):
            validate_draft_file_references(
                database, draft_id=draft_id, draft_input=draft_input, require_submission_proofs=True
            )
        draft_input.items[0].payment_proof_file_ids = [support]
        with pytest.raises(ApiError, match="票据文件无效"):
            validate_draft_file_references(
                database, draft_id=draft_id, draft_input=draft_input, require_submission_proofs=True
            )


def test_shared_hotel_bill_detach_preserves_both_manual_costs(client_factory, monkeypatch):
    client, _, draft_id, _, support = _proof_setup(client_factory, monkeypatch)
    value = _input()
    value["items"] = [
        {
            **value["items"][0],
            "category": "lodging",
            "amount": "100.00",
            "hotelBillFileIds": [support],
        }
        for _ in range(2)
    ]
    with client.app.state.database_session_factory() as database:
        database.get(ReimbursementDraftFile, support).attachment_kind = "hotel_bill"
        draft = database.get(ReimbursementDraft, draft_id)
        draft.input_json = json.dumps(value)
        database.commit()
        validate_draft_file_references(
            database,
            draft_id=draft_id,
            draft_input=ReimbursementDraftInput.model_validate(value),
            require_submission_proofs=True,
        )
        detached = detach_draft_files_from_input(database, draft=draft, file_ids={support})
        items = json.loads(detached.canonical_json)["items"]
        assert len(items) == 2
        assert all(item["amount"] == "100.00" and item["hotelBillFileIds"] == [] for item in items)
