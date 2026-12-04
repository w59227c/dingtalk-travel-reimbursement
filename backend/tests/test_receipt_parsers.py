from __future__ import annotations

from datetime import date
from decimal import Decimal

import pytest

from app.domain.categories import ExpenseCategory
from app.ocr.extractors import (
    PASSENGER_OCCURRENCE_DATE_PREFIX,
    PASSENGER_ROUTE_PREFIX,
    extract_amount,
    extract_date,
    extract_passenger_occurrence_date,
    extract_passenger_occurrence_date_from_layout,
    extract_passenger_route_from_layout,
    extract_route,
)
from app.ocr.keyword_defaults import DEFAULT_RECEIPT_KEYWORD_RULES
from app.ocr.parsers import GenericInvoiceParser, ReceiptParserRegistry, TrainTicketParser
from app.ocr.special_receipts import PhysicalTaxiReceiptParser
from app.ocr.types import InvoiceQrEvidence, OcrLine, ParseContext, ReceiptKeywordRule


def lines(*values: str, confidence: float = 0.95) -> list[OcrLine]:
    return [OcrLine(value, confidence) for value in values]


def test_amount_date_route_helpers_are_strict_and_contextual() -> None:
    values = lines(
        "发票号码 12345678901234567890",
        "手机号 13800138000",
        "开票日期 2026年06月30日",
        "价税合计（小写） ￥44.89",
        "北京南-合肥南",
    )
    assert extract_amount(values, ("价税合计（小写）",)) == Decimal("44.89")
    assert extract_date(values, 2030, ("开票日期",)) == date(2026, 6, 30)
    assert extract_route(values) == "北京南-合肥南"
    assert extract_date(lines("乘车日期 6月30日"), 2027) == date(2027, 6, 30)


@pytest.mark.parametrize(
    ("layout_text", "expected_date", "expected_route"),
    [
        (
            "测  试  员        证件号        2026-07-06      "
            "示  例 · 测  试 产 业  园 店 东  侧      "
            "示 例 存 储 公 司 东 一 门        惠选        出 租 车",
            date(2026, 7, 6),
            "示例·测试产业园店东侧-示例存储公司东一门",
        ),
        (
            "姓名        证件号        2026-07-01        示例存储技术有限公司(东        "
            "示例酒店(示例城区国际机        无        出租车\n"
            "大门)        场店)",
            date(2026, 7, 1),
            "示例存储技术有限公司(东大门)-示例酒店(示例城区国际机场店)",
        ),
        (
            "姓名        证件号        2026-07-06  示例存储技术有限公司(东        "
            "示例·测试产业园店        出租车\n"
            "门)",
            date(2026, 7, 6),
            "示例存储技术有限公司(东门)-示例·测试产业园店",
        ),
        (
            "  测试员        000000********0000  2026-07-02    "
            "示例服务中心-西5门        示例存储技术有限公司-东            无         出租车\n"
            "                                                                         大门",
            date(2026, 7, 2),
            "示例服务中心-西5门-示例存储技术有限公司-东大门",
        ),
        (
            "    测试员               000000********0000               2026-07-03          "
            "示例酒店(示例城区国际                      示例区|示例存储技术有          "
            "                                出租车\n"
            "                                                                                    "
            "机场店)                          限公司-东1门",
            date(2026, 7, 3),
            "示例酒店(示例城区国际机场店)-示例区示例存储技术有限公司-东1门",
        ),
        (
            "  测试员     000************0002026-07-01示例酒店(示例城区国际     "
            "示例存储技术有限公司-东大        其他       其他\n"
            "                                            机场店)               门",
            date(2026, 7, 1),
            "示例酒店(示例城区国际机场店)-示例存储技术有限公司-东大门",
        ),
    ],
)
def test_passenger_route_is_extracted_from_pdf_layout(
    layout_text: str,
    expected_date: date,
    expected_route: str,
) -> None:
    assert extract_passenger_occurrence_date_from_layout(layout_text) == expected_date
    assert extract_passenger_route_from_layout(layout_text) == expected_route
    assert extract_route(lines(f"{PASSENGER_ROUTE_PREFIX}{expected_route}")) == expected_route
    assert (
        extract_passenger_occurrence_date(
            lines(f"{PASSENGER_OCCURRENCE_DATE_PREFIX}{expected_date.isoformat()}"),
            2000,
        )
        == expected_date
    )


def test_date_label_priority_is_independent_of_ocr_line_order() -> None:
    values = lines(
        "开票日期 2026年07月02日",
        "无标签日期 2026年07月03日",
        "出行日期 2026年06月30日",
    )
    assert extract_date(values, 2026, ("出行日期", "乘车日期", "开票日期")) == date(2026, 6, 30)


def test_train_and_invoice_parsers_use_travel_date_before_invoice_date() -> None:
    train = TrainTicketParser().parse(
        lines(
            "铁路电子客票 G1234 二等座",
            "开票日期 2026年07月02日",
            "乘车日期 2026年06月30日",
            "票价 ￥454.00",
            "北京南-合肥南",
        ),
        ParseContext(2026),
    )
    invoice = GenericInvoiceParser().parse(
        lines(
            "电子发票 旅客运输服务",
            "交通工具类型 铁路",
            "开票日期 2026年07月02日",
            "出行日期 2026年06月30日",
            "价税合计 ￥454.00",
        ),
        ParseContext(2026),
    )
    assert train.date == date(2026, 6, 30)
    assert invoice.date == date(2026, 6, 30)


@pytest.mark.parametrize(
    "travel_line",
    [
        "2026年06月30日 10:35开",
        "2026年06月30日",
    ],
)
def test_train_parser_uses_unlabeled_boarding_date_before_invoice_date(
    travel_line: str,
) -> None:
    parsed = TrainTicketParser().parse(
        lines(
            "铁路电子客票 G1234 二等座",
            "开票日期 2026年07月07日",
            travel_line,
            "票价 ￥473.50",
            "合肥南-北京南",
        ),
        ParseContext(2026),
    )

    assert parsed.date == date(2026, 6, 30)


def test_invoice_parser_uses_invoice_date_when_no_travel_date_exists() -> None:
    parsed = GenericInvoiceParser().parse(
        lines(
            "电子发票",
            "交通工具类型 铁路",
            "开票日期 2026年07月02日",
            "价税合计 ￥100.00",
        ),
        ParseContext(2026),
    )
    assert parsed.date == date(2026, 7, 2)
    assert "INVOICE_DATE_USED_AS_OCCURRENCE" in parsed.warnings


def test_train_parser_marks_invoice_date_fallback_but_not_explicit_same_day_travel() -> None:
    fallback = TrainTicketParser().parse(
        lines(
            "铁路电子客票 G1234 二等座",
            "开票日期 2026年07月02日",
            "票价 ￥100.00",
            "北京南-合肥南",
        ),
        ParseContext(2026),
    )
    explicit = TrainTicketParser().parse(
        lines(
            "铁路电子客票 G1234 二等座",
            "开票日期 2026年07月02日",
            "乘车日期 2026年07月02日",
            "票价 ￥100.00",
            "北京南-合肥南",
        ),
        ParseContext(2026),
    )

    assert "INVOICE_DATE_USED_AS_OCCURRENCE" in fallback.warnings
    assert "INVOICE_DATE_USED_AS_OCCURRENCE" not in explicit.warnings


def test_train_parser_does_not_mark_same_day_departure_time_as_invoice_fallback() -> None:
    parsed = TrainTicketParser().parse(
        lines(
            "铁路电子客票 G2564 二等座",
            "开票日期:2026年07月07日",
            "2026年07月07日 13:30开",
            "票价 ￥473.50",
            "合肥南站-北京南站",
        ),
        ParseContext(2026),
    )

    assert parsed.date == date(2026, 7, 7)
    assert "INVOICE_DATE_USED_AS_OCCURRENCE" not in parsed.warnings


def test_train_parser_uses_pinyin_station_pair_when_linux_pdf_rendering_loses_chinese() -> None:
    parsed = TrainTicketParser().parse(
        lines(
            ":26119110010006210485",
            ":2026 07 07",
            "G963",
            "Bei j i ngnan",
            "Hef ei bei cheng",
            "2026 06 30",
            "10. 35",
            "07 16C",
            ":￥454.00",
            "12306",
        ),
        ParseContext(2026),
    )

    assert parsed.description == "Beijingnan-Hefeibeicheng"
    assert "MISSING_ROUTE" not in parsed.warnings


@pytest.mark.parametrize(
    ("evidence", "expected"),
    [
        ("交通工具类型 铁路", ExpenseCategory.RAIL_FARE),
        ("交通工具类型 航空", ExpenseCategory.AIRFARE),
        ("交通工具类型 出租汽车", ExpenseCategory.LOCAL_TRANSPORT),
        ("酒店住宿 房费", ExpenseCategory.LODGING),
    ],
)
def test_generic_invoice_requires_explicit_category_evidence(
    evidence: str, expected: ExpenseCategory
) -> None:
    document_heading = (
        "电子发票 旅客运输服务" if expected is not ExpenseCategory.LODGING else "电子发票"
    )
    parsed = GenericInvoiceParser().parse(
        lines(document_heading, evidence, "开票日期 2026-07-01", "价税合计 ￥100.00"),
        ParseContext(2026),
    )
    assert parsed.category is expected
    assert "MANUAL_REVIEW_REQUIRED" not in parsed.warnings


def test_taxi_transport_type_wins_over_hotel_name_in_destination() -> None:
    parsed = GenericInvoiceParser().parse(
        lines(
            "电子发票 旅客运输服务",
            "出行人 出行日期 出发地 到达地 等级 交通工具类型",
            "2026-07-01 项目地 全季酒店 无 出租车",
            "价税合计 ￥16.90",
        ),
        ParseContext(2026),
    )

    assert parsed.category is ExpenseCategory.LOCAL_TRANSPORT
    assert "MANUAL_REVIEW_REQUIRED" not in parsed.warnings


def test_unknown_passenger_transport_type_does_not_classify_from_route_name() -> None:
    parsed = ReceiptParserRegistry().parse(
        lines(
            "电子发票 旅客运输服务",
            "出行日期 出发地 到达地 交通工具类型",
            "2026-07-01 项目地 航空大酒店 未知",
            "价税合计 ￥100.00",
        ),
        ParseContext(2026),
    )

    assert parsed.category is ExpenseCategory.OTHER
    assert "MANUAL_REVIEW_REQUIRED" in parsed.warnings


@pytest.mark.parametrize(
    ("amount_lines", "expected"),
    [
        (("合计 ￥100.00", "税额 ￥6.00"), Decimal("106.00")),
        (("合计 ￥100.00 税额 ￥6.00",), Decimal("106.00")),
        (("金额 税率 税额", "合 计 6.89¥ 0.21¥"), Decimal("7.10")),
        (("价税合计（小写）", "¥650.00", "合计 ¥20.00", "税额 ¥1.00"), Decimal("650.00")),
        (("价税合计（单位：元）：¥650.00", "合计 ¥20.00", "税额 ¥1.00"), Decimal("650.00")),
        (("价税合计（小写，元）：650.00",), Decimal("650.00")),
        (("合计 21.00 税额 6.00 合计 21.00",), Decimal("27.00")),
        (("价税合计（大写） 壹佰零陆元整",), Decimal("106.00")),
        (("价税合计（大写） 壹亿零贰万叁仟零肆元伍角陆分",), Decimal("100023004.56")),
        (("价税合计（大写） 拾元整",), Decimal("10.00")),
        (("价税合计（大写） 壹佰贰叁元整",), None),
        (("价税合计（大写） 壹拾贰拾元整",), None),
        (("价税合计（大写） 万元整",), None),
        (("价税合计（大写） 壹佰贰叁元整", "（小写）¥106.00"), Decimal("106.00")),
        (("价税合计（小写）", "¥106.00 开票人：合成"), Decimal("106.00")),
        (("价税合计 大写 壹佰零陆圆整 小写 ￥106.00",), Decimal("106.00")),
        (("价 税 合 计 ( 大 写 ) ( 小 写 ) 106.00¥壹佰零陆圆整",), Decimal("106.00")),
        (("价税合计（大写）", "此前未读到中文金额", "(小写)¥106.00"), Decimal("106.00")),
        (("价税合计（大写）壹佰零捌圆伍角整", "(小写)¥108.50"), Decimal("108.50")),
        (("价税合计（小写） ¥106.00", "100.00", "税额 ¥6.00"), Decimal("106.00")),
        (("金额 税率/征收率 税额", "合计 ¥100.00 ¥6.00"), Decimal("106.00")),
        (("合计 ￥100.00",), None),
    ],
)
def test_invoice_total_uses_price_tax_semantics(
    amount_lines: tuple[str, ...], expected: Decimal | None
) -> None:
    parsed = GenericInvoiceParser().parse(
        lines("电子发票", "开票日期 2026-07-01", *amount_lines),
        ParseContext(2026),
    )

    assert parsed.amount == expected


@pytest.mark.parametrize(
    "amount_lines",
    [
        ("价税合计：¥21.00 / ¥650.00",),
        ("价 税 合 计（小 写）¥21.00 ¥650.00",),
        ("价税合计：¥21.00", "价税合计（小写）：¥650.00"),
        ("价税合计：¥21.00", "价税合计（大写） 陆佰伍拾元整"),
        ("合计：¥21.00 / ¥650.00",),
        ("价税合计（小写）", "¥12.30 / 650.00"),
        ("价税合计 21 税额 6 价税合计650",),
        ("合 计 100.00¥ 720.00¥",),
        ("价税合计（单位：元） ¥21.00 / 650.00",),
        ("价税合计（大写）：贰拾壹元整 / 陆佰伍拾元整",),
        ("价税合计（大写）", "负陆佰伍拾元整", "（小写）￥-650.00"),
        ("价税合计（小写）", "¥650.00", "/ ¥21.00"),
        ("价税合计（小写）", "¥21.00", "¥650.00"),
        ("价税合计（小写）：¥21.00", "¥650.00"),
        ("价税合计（小写）：¥21.00", "¥21.0", "", "650.00元"),
        ("价税合计（小写）：¥21.00", "¥650.00 / ¥1060.00"),
        ("价税合计（小写）：¥21.00", "¥650"),
        ("价税合计（小写）：¥21.00", "100.00", "税额 ¥6.00"),
        ("价税合计（小写）：¥106.00", "¥100.00", "税额 ¥6.00"),
        ("价税合计（小写）：¥106.00", "价税合计（小写）100.00", "税额 ¥6.00"),
        ("价税合计（大写）（小写）21.00¥陆佰伍拾圆整",),
        ("价税合计：未识别", "合计 ¥20.00", "税额 ¥1.00"),
    ],
)
def test_ambiguous_invoice_total_stays_blank_even_with_one_qr_candidate(amount_lines):
    parsed = GenericInvoiceParser().parse(
        lines("电子发票", "开票日期 2026-11-26", "*住宿服务*住宿费", *amount_lines),
        ParseContext(2026, invoice_qr=InvoiceQrEvidence(amount=Decimal("21.00"))),
    )
    assert parsed.amount is None
    assert "MISSING_AMOUNT" in parsed.warnings


def test_duplicate_invoice_total_evidence_agrees():
    parsed = GenericInvoiceParser().parse(
        lines("电子发票", "价 税 合 计（小 写）", "¥21.00", "¥21.0", "发票号码", "12345678"),
        ParseContext(2026),
    )
    assert parsed.amount == Decimal("21.00")


@pytest.mark.parametrize(
    ("amount_lines", "expected"),
    [
        (("票价 ¥650.00 / ¥21.00", "金额 ¥21.00"), None),
        (("票价 ¥650.00 检票口 21",), Decimal("650.00")),
        (("票价 ¥650.00 票价 ¥21.00",), None),
        (("票价", "¥650.00"), Decimal("650.00")),
        (("票价 ¥650.00", "3", "电子客票号：0000000000000"), Decimal("650.00")),
        (("票价 ¥650.00 电子客票号：0000000000000",), Decimal("650.00")),
        (("¥650.00", "¥21.00"), None),
    ],
)
def test_train_uses_only_a_reliable_fare(amount_lines, expected):
    parsed = ReceiptParserRegistry().parse(
        lines(
            "铁路火车票", "车次 K123", "乘车日期：2026-11-13", "测试甲站→示例乙站", *amount_lines,
        ),
        ParseContext(2026),
    )
    assert parsed.receipt_type == "train"
    assert parsed.amount == expected
    assert ("MISSING_AMOUNT" in parsed.warnings) is (expected is None)


def test_taxi_invoice_uses_unlabeled_occurrence_date_before_invoice_date() -> None:
    parsed = GenericInvoiceParser().parse(
        lines(
            "电子发票 旅客运输服务",
            "开票日期 2026年07月08日",
            "出行人 出行日期 出发地 到达地 等级 交通工具类型",
            "测试员工 2026-07-01 项目地 全季酒店 无 出租车",
            "价税合计 ￥16.90",
        ),
        ParseContext(2026),
    )

    assert parsed.date == date(2026, 7, 1)


@pytest.mark.parametrize(
    ("row_values", "expected_route"),
    [
        (
            (
                "2026-07-06",
                "示例·测试产业园店东侧",
                "示例存储公司东一门",
                "惠选",
                "出租车",
            ),
            "示例·测试产业园店东侧-示例存储公司东一门",
        ),
        (
            (
                "2026-07-06",
                "示例存储技术有限公司(东",
                "示例·测试产业园店",
                "其他",
                "出租车",
                "门)",
            ),
            "示例存储技术有限公司(东门)-示例·测试产业园店",
        ),
        (
            (
                "2026-07-02",
                "示例服务中心-西5门",
                "示例存储技术有限公司-东",
                "无",
                "出租车",
                "大门",
            ),
            "示例服务中心-西5门-示例存储技术有限公司-东大门",
        ),
        (
            (
                "2026-06-30",
                "合肥北城站-进站口",
                "示例存储技术有限公司-东大",
                "其他",
                "其他",
                "门",
            ),
            "合肥北城站-进站口-示例存储技术有限公司-东大门",
        ),
        (
            (
                "2026-07-03",
                "示例酒店(示例城区国际",
                "示例区示例存储技术有",
                "出租车",
                "机场店)",
                "限公司-东1门",
            ),
            "示例酒店(示例城区国际机场店)-示例区示例存储技术有限公司-东1门",
        ),
        (
            (
                "2026-07-07",
                "示例存储技术有限公司(东1",
                "门)",
                "合肥南站(东进站口)",
                "无",
                "出租车",
            ),
            "示例存储技术有限公司(东1门)-合肥南站(东进站口)",
        ),
    ],
)
def test_taxi_route_is_extracted_from_flattened_ocr_passenger_row(
    row_values: tuple[str, ...],
    expected_route: str,
) -> None:
    values = lines(
        "电子发票 旅客运输服务",
        "出行人",
        "有效身份证件号",
        "出行日期",
        "出发地",
        "到达地",
        "等级",
        "交通工具类型",
        *row_values,
        "价税合计（小写） ￥10.13",
    )

    assert extract_route(values) == expected_route


def test_passenger_service_fee_is_local_transport_without_transport_type() -> None:
    parsed = GenericInvoiceParser().parse(
        lines(
            "电子发票 旅客运输服务",
            "*交通运输服务*客运服务费",
            "开票日期 2026-07-08",
            "价税合计 ￥9.20",
        ),
        ParseContext(2026),
    )

    assert parsed.category is ExpenseCategory.LOCAL_TRANSPORT
    assert "MANUAL_REVIEW_REQUIRED" not in parsed.warnings


def test_ambiguous_passenger_transport_and_conflicting_evidence_require_review() -> None:
    parser = GenericInvoiceParser()
    for evidence in ("旅客运输服务", "交通工具类型 航空 铁路"):
        parsed = parser.parse(
            lines("电子发票", evidence, "开票日期 2026-07-01", "价税合计 ￥100.00"),
            ParseContext(2026),
        )
        assert parsed.category is ExpenseCategory.OTHER
        assert "MANUAL_REVIEW_REQUIRED" in parsed.warnings


def test_itinerary_phrase_does_not_enable_airfare_classification() -> None:
    parsed = GenericInvoiceParser().parse(
        lines(
            "电子发票 电子客票行程单",
            "开票日期 2026-07-01",
            "价税合计 ￥100.00",
        ),
        ParseContext(2026),
    )

    assert parsed.category is ExpenseCategory.OTHER
    assert "MANUAL_REVIEW_REQUIRED" in parsed.warnings


def test_registry_fallback_missing_fields_never_invents_values() -> None:
    parsed = ReceiptParserRegistry().parse(
        lines("无法识别的普通文字", confidence=0.4),
        ParseContext(2026),
    )
    assert parsed.category is ExpenseCategory.OTHER
    assert parsed.amount is None
    assert parsed.date is None
    assert parsed.description is None
    assert set(parsed.warnings) >= {
        "MANUAL_REVIEW_REQUIRED",
        "MISSING_AMOUNT",
        "MISSING_DATE",
        "LOW_OCR_CONFIDENCE",
    }


def test_conflicting_qr_and_printed_total_stays_blank() -> None:
    parsed = GenericInvoiceParser().parse(
        lines(
            "电子发票",
            "开票日期 2026-07-01",
            "价税合计（小写） ￥500.00",
            "税额 ￥14.56",
        ),
        ParseContext(
            2026,
            invoice_qr=InvoiceQrEvidence(
                amount=Decimal("400.00"),
                issue_date=date(2026, 7, 1),
            ),
        ),
    )

    assert parsed.amount is None
    assert "QR_AMOUNT_MISMATCH" in parsed.warnings


def test_tax_exclusive_qr_amount_can_confirm_visible_price_tax_total() -> None:
    parsed = GenericInvoiceParser().parse(
        lines(
            "电子发票",
            "开票日期 2026-07-01",
            "价税合计 ￥113.00",
            "税额 ￥13.00",
        ),
        ParseContext(2026, invoice_qr=InvoiceQrEvidence(amount=Decimal("100.00"))),
    )

    assert parsed.amount == Decimal("113.00")
    assert "QR_AMOUNT_MISMATCH" not in parsed.warnings


def test_qr_only_amount_cannot_replace_missing_printed_label() -> None:
    parsed = GenericInvoiceParser().parse(
        lines("电子发票 发票号码 12345678"),
        ParseContext(
            2026,
            invoice_qr=InvoiceQrEvidence(
                amount=Decimal("139.00"),
                issue_date=date(2020, 12, 9),
            ),
        ),
    )

    assert parsed.amount is None
    assert parsed.date == date(2020, 12, 9)
    assert set(parsed.warnings) >= {
        "MISSING_AMOUNT",
        "QR_ISSUE_DATE_USED",
        "MANUAL_REVIEW_REQUIRED",
    }


def test_admin_keywords_classify_only_other_and_conflicts_remain_other() -> None:
    invoice_lines = lines(
        "电子发票",
        "开票日期 2026-07-01",
        "*办公用品*文具",
        "价税合计 ￥56.43",
    )
    office_rule = ReceiptKeywordRule("文具", ExpenseCategory.OFFICE)
    classified = ReceiptParserRegistry(keyword_rules=(office_rule,)).parse(
        invoice_lines,
        ParseContext(2026),
    )
    conflicting = ReceiptParserRegistry(
        keyword_rules=(
            office_rule,
            ReceiptKeywordRule("办公用品", ExpenseCategory.HOSPITALITY),
        )
    ).parse(invoice_lines, ParseContext(2026))

    assert classified.category is ExpenseCategory.OFFICE
    assert "MANUAL_REVIEW_REQUIRED" not in classified.warnings
    assert conflicting.category is ExpenseCategory.OTHER
    assert "MANUAL_REVIEW_REQUIRED" in conflicting.warnings


def test_admin_keyword_does_not_override_clear_builtin_transport_category() -> None:
    parsed = ReceiptParserRegistry(
        keyword_rules=(
            *DEFAULT_RECEIPT_KEYWORD_RULES,
            ReceiptKeywordRule("全季酒店", ExpenseCategory.LODGING),
        )
    ).parse(
        lines(
            "电子发票 旅客运输服务",
            "2026-07-01 项目地 全季酒店 交通工具类型 出租车",
            "价税合计 ￥16.90",
        ),
        ParseContext(2026),
    )

    assert parsed.category is ExpenseCategory.LOCAL_TRANSPORT


def test_builtin_category_keywords_can_be_removed_from_the_active_rules() -> None:
    invoice_lines = lines(
        "电子发票",
        "开票日期 2026-07-01",
        "全季酒店 住宿服务",
        "价税合计 ￥399.00",
    )

    default_result = GenericInvoiceParser().parse(invoice_lines, ParseContext(2026))
    removed_result = GenericInvoiceParser(keyword_rules=()).parse(
        invoice_lines,
        ParseContext(2026),
    )

    assert default_result.category is ExpenseCategory.LODGING
    assert removed_result.category is ExpenseCategory.OTHER


@pytest.mark.parametrize("amount_lines", [
    ("金额 115.10元",), ("金额", "115.10元"),
    ("附加费金额：¥3.00 金额：¥115.10",),
    ("燃油费金额：¥3.00", "金额：¥115.10"),
])
def test_physical_taxi_meter_ticket_reads_total_not_unit_price(
    amount_lines: tuple[str, ...],
) -> None:
    parsed = ReceiptParserRegistry().parse(
        lines(
            "安徽通用机打发票",
            "车号 皖A12345",
            "工号 000000",
            "日期 2026-07-13",
            "单价 3.00元",
            "里程 40.6Km",
            "等候 00:00:11",
            *amount_lines,
        ),
        ParseContext(2026),
    )
    assert parsed.receipt_type == "taxi_receipt"
    assert parsed.category is ExpenseCategory.LOCAL_TRANSPORT
    assert parsed.amount == Decimal("115.10")
    assert parsed.date == date(2026, 7, 13)
    assert parsed.transport_type == "taxi"
    assert not parsed.requires_itinerary


@pytest.mark.parametrize(
    "amount_lines",
    [
        (),
        ("金额", "单价 3.00元"),
        ("金额", "里程 115.10km"),
        ("等候", "00:00.00", "金额", "00元"),
        ("附加费金额：¥3.00",),
        ("余额金额", "3.00元"),
        ("3.00元", "附加费金额"),
        ("实收金额 ¥650.00 / ¥21.00", "合计金额 ¥21.00"),
        ("实收金额", "¥650.00 / ¥21.00", "合计金额 ¥21.00"),
        ("实收金额", "¥21.00", "¥650.00"),
        ("实收金额 ¥21.00", "¥650.00"),
        ("实收金额", "¥21.00", "/ ¥650.00"),
    ],
)
def test_physical_taxi_missing_total_never_uses_meter_or_unit_price(
    amount_lines: tuple[str, ...],
) -> None:
    parsed = ReceiptParserRegistry().parse(
        lines(
            "出租车发票", "车号 A12345", "工号 123456", "里程 40.6Km", "单价 ￥3.00", *amount_lines
        ),
        ParseContext(2026),
    )
    assert parsed.amount is None
    assert "MISSING_AMOUNT" in parsed.warnings


@pytest.mark.parametrize(
    ("evidence", "expected_type", "required"),
    [
        (("交通工具类型 网约车",), "ride_hailing", True),
        (("网约车服务",), "ride_hailing", True),
        (("滴滴出行", "旅客运输服务", "交通工具类型 出租车"), "ride_hailing", True),
        (("曹操出行 行程单",), "ride_hailing", True),
        (("交通工具类型 出租汽车",), "taxi", False),
        (("客运服务费",), None, False),
        (("滴滴出行广告推广",), None, False),
        (("滴滴出行广告推广服务",), None, False),
        (("滴滴出行广告推广发票",), None, False),
        (("交通工具类型 铁路",), "rail", False),
    ],
)
def test_itinerary_requirement_uses_transport_evidence_not_category_alone(
    evidence: tuple[str, ...],
    expected_type: str | None,
    required: bool,
) -> None:
    parsed = ReceiptParserRegistry().parse(
        lines("电子发票", "日期 2026-07-13", "价税合计 ￥20.00", *evidence),
        ParseContext(2026),
    )
    assert parsed.transport_type == expected_type
    assert parsed.requires_itinerary is required
    if required:
        assert parsed.category is ExpenseCategory.LOCAL_TRANSPORT


@pytest.mark.parametrize(
    "provider",
    [
        "合肥滴滴科技有限公司",
        "苏州市吉利优行电子科技有限公司",
        "示例南京领行科技分公司",
        "示例长燃智享分公司",
        "示例享道出行分公司",
        "示例郑州哈拜网络科技分公司",
        "示例杭州携华网络科技分公司",
    ],
)
def test_passenger_invoice_recognizes_operator_company_names_and_wrapped_service(provider):
    parsed = ReceiptParserRegistry().parse(
        lines(
            "电子发票（普通发票）",
            "旅客运输服务",
            "开票日期 2026-09-01",
            provider,
            "*交通运输服务*客运服",
            "务费",
            "出行日期 出发地 到达地 交通工具类型",
            "价税合计（小写） ¥24.90",
        ),
        ParseContext(2026),
    )
    assert parsed.category is ExpenseCategory.LOCAL_TRANSPORT
    assert parsed.transport_type == "ride_hailing" and parsed.requires_itinerary
    assert parsed.amount == Decimal("24.90")
    assert parsed.description is None
    assert "INVOICE_DATE_USED_AS_OCCURRENCE" in parsed.warnings


def test_wrapped_passenger_service_without_provider_does_not_assume_ride_hailing():
    parsed = ReceiptParserRegistry().parse(
        lines("电子发票", "旅客运输服务", "*交通运输服务*客运服", "务费", "价税合计 ¥24.90"),
        ParseContext(2026),
    )
    assert parsed.category is ExpenseCategory.LOCAL_TRANSPORT
    assert parsed.transport_type is None and not parsed.requires_itinerary


@pytest.mark.parametrize(
    ("service_lines", "expected"),
    [
        (("*交通运输服务*国内航空", "旅客运输服务", "次 1 90.00 9% 8.10"), ExpenseCategory.AIRFARE),
        (("*交通运输服务*客运服 48.54 1 48.54 3% 1.46", "务费"), ExpenseCategory.LOCAL_TRANSPORT),
        (("*交通运输服务*客运服 -4.85 3% -0.15", "务费"), ExpenseCategory.LOCAL_TRANSPORT),
        (("*交通运输服务*客运服务",), ExpenseCategory.LOCAL_TRANSPORT),
    ],
)
def test_passenger_tax_items_survive_wrapped_names_and_numeric_columns(service_lines, expected):
    parsed = ReceiptParserRegistry().parse(
        lines("电子发票", "旅客运输服务", *service_lines, "开票日期 2026-10-01", "价税合计 ¥50.00"),
        ParseContext(2026),
    )
    assert parsed.category is expected
    assert "MANUAL_REVIEW_REQUIRED" not in parsed.warnings


def test_passenger_service_keyword_configuration_remains_authoritative():
    document = lines(
        "电子发票 旅客运输服务",
        "*交通运输服务*客运服 48.54 3% 1.46",
        "务费",
        "价税合计 ¥50.00",
    )
    for rules, expected in (
        ((), ExpenseCategory.OTHER),
        ((ReceiptKeywordRule("客运服务费", ExpenseCategory.OFFICE),), ExpenseCategory.OFFICE),
        (
            (
                ReceiptKeywordRule("客运服务费", ExpenseCategory.OFFICE),
                ReceiptKeywordRule("客运服务", ExpenseCategory.LOCAL_TRANSPORT),
            ),
            ExpenseCategory.OTHER,
        ),
    ):
        assert (
            ReceiptParserRegistry(keyword_rules=rules).parse(document, ParseContext(2026)).category
            is expected
        )


def test_configured_operator_keywords_control_category_and_itinerary_requirement():
    document = lines(
        "电子发票 旅客运输服务",
        "示例出行服务公司",
        "开票日期 2026-10-01",
        "价税合计 ¥50.00",
    )
    for transport_type, required in (("ride_hailing", True), ("taxi", False)):
        rule = ReceiptKeywordRule(
            "示例出行", ExpenseCategory.LOCAL_TRANSPORT, transport_type=transport_type
        )
        parsed = ReceiptParserRegistry(keyword_rules=(rule,)).parse(document, ParseContext(2026))
        assert parsed.category is ExpenseCategory.LOCAL_TRANSPORT
        assert parsed.transport_type == transport_type
        assert parsed.requires_itinerary is required
    removed = ReceiptParserRegistry(keyword_rules=()).parse(document, ParseContext(2026))
    assert removed.category is ExpenseCategory.OTHER
    assert not removed.requires_itinerary


def test_didi_changxing_uses_the_visible_ride_hailing_keyword():
    parsed = ReceiptParserRegistry().parse(
        lines(
            "电子发票 旅客运输服务",
            "上海滴滴畅行科技有限公司",
            "*交通运输服务*客运服 48.54 3% 1.46",
            "务费",
            "价税合计 ¥50.00",
        ),
        ParseContext(2026),
    )
    assert parsed.category is ExpenseCategory.LOCAL_TRANSPORT
    assert parsed.transport_type == "ride_hailing"
    assert parsed.requires_itinerary


def test_transport_keyword_conflicts_are_not_overridden_by_operator_detection():
    parsed = ReceiptParserRegistry(
        keyword_rules=(
            ReceiptKeywordRule(
                "示例出行", ExpenseCategory.LOCAL_TRANSPORT, transport_type="ride_hailing"
            ),
            ReceiptKeywordRule("航空", ExpenseCategory.AIRFARE),
        )
    ).parse(
        lines("电子发票 旅客运输服务", "示例出行公司", "*交通运输服务*国内航空旅客运输服务"),
        ParseContext(2026),
    )
    assert parsed.category is ExpenseCategory.OTHER
    assert "MANUAL_REVIEW_REQUIRED" in parsed.warnings


def test_separated_invoice_date_is_flagged_when_passenger_table_is_blank():
    parsed = ReceiptParserRegistry().parse(
        lines(
            "电子发票（普通发票）旅客运输服务",
            "开票日期：",
            "出行日期 出发地 到达地 交通工具类型",
            "价税合计（小写） ¥37.35",
            "2026年09月01日",
            "苏州市吉利优行电子科技有限公司",
            "客运服务费",
        ),
        ParseContext(2026),
    )
    assert parsed.date == date(2026, 9, 1)
    assert parsed.description is None
    assert "INVOICE_DATE_USED_AS_OCCURRENCE" in parsed.warnings


@pytest.mark.parametrize(
    "amount_lines,expected",
    [
        (("等候", "00:00.07", "128.60元", "金额"), Decimal("128.60")),
        (("等候", "00:00.07", "金额", "128.60元"), Decimal("128.60")),
        (("单价", "3.00元", "金额"), None),
        (("附加费", "5.00元", "金额"), None),
        (("附插费", "0.00元", "金额", "59.00元"), Decimal("59.00")),
        (("附插费", "5.00元", "金额"), None),
        (("等候", "00:00.07", "123456", "金额"), None),
        (("等候", "00:00.07", "128.60元", "金额", "118.60元"), None),
    ],
)
def test_taxi_total_label_can_follow_value_but_never_uses_unrelated_or_ambiguous_numbers(
    amount_lines, expected
):
    parsed = ReceiptParserRegistry().parse(
        lines(
            "通用发票",
            "车号 A12345",
            "工号 123456",
            "里程 45.1km",
            "日期 2026-07-05",
            *amount_lines,
        ),
        ParseContext(2026),
    )
    assert parsed.amount == expected
    if expected is None:
        assert "MISSING_AMOUNT" in parsed.warnings


@pytest.mark.parametrize(
    "total", ["Total 97,600,000 VND", "Total USD 97,600,000", "Total 97,600,000"]
)
def test_hotel_invoice_classification_ignores_printed_amount_unit(total: str) -> None:
    parsed = ReceiptParserRegistry().parse(
        lines("Hotel Example", "Guest Invoice", "2026-06-18", total), ParseContext(2026)
    )
    assert parsed.category is ExpenseCategory.LODGING
    assert parsed.transport_type == "hotel"
    assert parsed.amount == Decimal("97600000.00")
    assert parsed.date == date(2026, 6, 18)


@pytest.mark.parametrize("total", ["Total 12.34", "Total 12.34 KWD", "Total €12.34"])
def test_labeled_total_ignores_currency_without_guessing_subtotals(total: str) -> None:
    parsed = ReceiptParserRegistry().parse(
        lines("Invoice", "Subtotal 8.00", total), ParseContext(2026)
    )
    assert parsed.amount == Decimal("12.34")


@pytest.mark.parametrize(
    ("amount_lines", "expected"),
    [
        (("Total Rooms 2", "Amount paid: ¥650.00"), Decimal("650.00")),
        (("Total Rooms 2", "Total: ¥650.00"), Decimal("650.00")),
        (("Total QTY 2", "Total: ¥650.00"), Decimal("650.00")),
        (("Total 2 rooms", "Amount paid: ¥650.00"), Decimal("650.00")),
        (("Total Rooms 2",), None),
        (("Total 2 rooms",), None),
        (("Total: 12.34 / 65.00", "Amount paid: ¥65.00"), None),
        (("Grand Total: ¥650.00", "/ ¥21.00"), None),
        (("Amount paid: ¥650.00", "+ ¥21.00"), None),
        (("Grand Total", "¥21.00", "650.00"), None),
        (("Total", "¥21.00", "¥650.00"), None),
        (("Amount paid", "650.00", "650.0", "Invoice number", "12345678"), Decimal("650.00")),
        (("Total", "650.00", "Payment date", "2026-11-26"), Decimal("650.00")),
        (("Total (元)", "650.00", "2026.11.26"), Decimal("650.00")),
    ],
)
def test_invoice_total_ignores_counts_and_leaves_ambiguous_amounts_blank(
    amount_lines, expected,
):
    parsed = ReceiptParserRegistry().parse(
        lines("Guest Invoice", "Hotel Example", "2026-11-26", *amount_lines), ParseContext(2026)
    )
    assert parsed.amount == expected


def test_domestic_english_heading_and_rmb_do_not_trigger_foreign_conversion() -> None:
    parsed = ReceiptParserRegistry().parse(
        lines("电子发票 Invoice", "CNY", "价税合计 ￥108.00", "Total 108.00"),
        ParseContext(2026),
    )
    assert parsed.amount == Decimal("108.00")


@pytest.mark.parametrize(
    ("amount_lines", "expected"),
    [
        (("价税合计（小写）￥1 284 . 50",), Decimal("1284.50")),
        (("价税合计 ￥1 284.50", "Grand Total: ￥1284.50"), Decimal("1284.50")),
        (("价税合计 ￥1 284.50", "Grand Total: ￥1200.00"), None),
        (("价税合计 ￥1 284.50", "￥1200.00"), None),
        (("价税合计 ￥2  8.00",), None),
        (("￥1284.50",), None),
        (("合计金额：50.00元", "税额：3.00元"), Decimal("53.00")),
        (("合计金额：50.00元",), None),
        (("合计金额：50.00元", "税额：3.00元", "税额：5.00元"), None),
    ],
)
def test_invoice_only_fills_a_labeled_unambiguous_total(amount_lines, expected):
    parsed = GenericInvoiceParser().parse(
        lines("电子发票", "开票日期 2026-07-01", *amount_lines), ParseContext(2026),
    )
    assert parsed.amount == expected


@pytest.mark.parametrize(
    ("total_label", "expected"),
    [
        ("金额 2 8.00", Decimal("28.00")),
        ("¥28.00", None),
        ("附加费\n金额：¥3.00", None),
        ("附加费总金额：¥3.00", None),
        ("附加费\n金额：¥3.00\n金额：¥28.00", Decimal("28.00")),
        ("附加费：¥3.00\n金额：¥28.00", Decimal("28.00")),
        ("单价\n金额：¥28.00", Decimal("28.00")),
    ],
)
def test_taxi_requires_amount_label_but_accepts_spaced_digits(total_label, expected):
    parsed = ReceiptParserRegistry().parse(
        lines("出租车发票", "车号 A12345", "工号 123456", "里程 40.6Km", *total_label.splitlines()),
        ParseContext(2026),
    )
    assert parsed.amount == expected


def test_train_does_not_use_an_unlabeled_amount():
    parsed = TrainTicketParser().parse(
        lines("铁路电子客票 G1234 二等座", "2026-07-01", "¥128.50"), ParseContext(2026),
    )
    assert parsed.amount is None


@pytest.mark.parametrize(
    ("printed", "expected"),
    [
        ("价税合计（小写）￥1284.50 备注：运输服务", Decimal("1284.50")),
        ("价税合计（小写）￥1284.50 复核：测试员", Decimal("1284.50")),
        ("价税合计（小写）￥1284.50（人民币）", Decimal("1284.50")),
        ("价税合计（小写）￥1284.50元整", Decimal("1284.50")),
        ("发票金额 ¥1284.50", Decimal("1284.50")),
        ("总金额 ¥1284.50", Decimal("1284.50")),
        ("Invoice Total: ¥1284.50", Decimal("1284.50")),
        ("价税合计 ¥1284.50\n总金额 ¥1234.50", None),
        ("¥1284.50 备注：运输服务", None),
    ],
)
def test_invoice_recognizes_labeled_totals_with_adjacent_fields(printed, expected):
    parsed = GenericInvoiceParser().parse(
        lines("电子发票", "开票日期 2026-07-01", *printed.splitlines()), ParseContext(2026),
    )
    assert parsed.amount == expected


@pytest.mark.parametrize(
    ("printed", "expected"),
    [
        ("票 价：¥280.00", Decimal("280.00")),
        ("含税票价 ¥280.00", Decimal("280.00")),
        ("电子客票票价 ¥280.00", Decimal("280.00")),
        ("票价 ¥280.00\n保险金额 ¥20.00", Decimal("280.00")),
        ("票价 ¥280.00 保险金额 ¥20.00", Decimal("280.00")),
        ("保险金额 ¥20.00", None),
        ("票价 ¥280.00\n票面金额 ¥290.00\n保险金额 ¥20.00", None),
    ],
)
def test_train_compares_fares_without_treating_insurance_as_fare(printed, expected):
    parsed = TrainTicketParser().parse(
        lines("铁路电子客票", "2026-07-01", *printed.splitlines()), ParseContext(2026),
    )
    assert parsed.amount == expected


@pytest.mark.parametrize(
    ("scan", "expected"),
    [
        ("金额 ¥32.00", None),
        ("金额 ¥28.00", Decimal("28.00")),
        ("¥32.00", Decimal("28.00")),
        ("金额 ¥28.00 / ¥32.00", None),
    ],
)
def test_taxi_compares_the_best_labeled_total_from_each_pdf_layer(scan, expected):
    native = tuple(lines("出租车发票", "实收金额 ¥28.00", "应付金额 ¥32.00"))
    scanned = tuple(lines(scan))
    parsed = PhysicalTaxiReceiptParser().parse(
        list(native + scanned), ParseContext(2026, amount_layers=(native, scanned)),
    )
    assert parsed.amount == expected
