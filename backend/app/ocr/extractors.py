from __future__ import annotations

import re
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from datetime import date
from decimal import Decimal, InvalidOperation
from unicodedata import normalize

from app.domain.categories import ExpenseCategory
from app.domain.money import MAX_REIMBURSEMENT_AMOUNT, quantize_money
from app.ocr.keyword_defaults import DEFAULT_RECEIPT_KEYWORD_RULES
from app.ocr.types import OcrLine

_FULL_DATE = re.compile(
    r"(?<!\d)(?P<year>20\d{2})\s*[年./-]\s*(?P<month>0?[1-9]|1[0-2])\s*[月./-]\s*"
    r"(?P<day>0?[1-9]|[12]\d|3[01])\s*日?(?!\d)"
)
# PDF text layers sometimes concatenate the masked ID, date, and first route
# cell without spaces. Layout extraction may therefore see ``...5162026-07-01``;
# the row context makes that formatted date safe even though a digit precedes it.
_LAYOUT_FULL_DATE = re.compile(
    r"(?P<year>20\d{2})\s*[年./-]\s*(?P<month>0?[1-9]|1[0-2])\s*[月./-]\s*"
    r"(?P<day>0?[1-9]|[12]\d|3[01])\s*日?(?!\d)"
)
_SHORT_DATE = re.compile(
    r"(?<!\d)(?P<month>0?[1-9]|1[0-2])\s*月\s*(?P<day>0?[1-9]|[12]\d|3[01])\s*日(?!\d)"
)
_TRAIN_DEPARTURE_TIME = re.compile(r"(?<!\d)(?:[01]\d|2[0-3])\s*[:：]\s*[0-5]\d\s*开")
_MONEY_UNIT = (
    r"(?:(?-i:(?!(?:QTY|TAX|VAT)(?![A-Za-z]))[A-Z]{3})"
    r"|人民币|[港美欧日澳新加台]元|[港台澳]币|[元圆円])"
)
_MONEY_SYMBOL = r"[¥￥$€£₩₫฿₹₱₽₺]"
_AMOUNT_PREFIX = rf"(?:{_MONEY_UNIT}[ \t]*)?{_MONEY_SYMBOL}?[ \t]*"
_AMOUNT_START = re.compile(rf"[+−-]?{_AMOUNT_PREFIX}[+−-]?[ \t]*\d")
_FIELD_UNIT_NAME = rf"(?:单位\s*[:：]\s*)?(?:人民币\s*元|{_MONEY_UNIT})"
_AMOUNT_FIELD_UNIT = rf"(?:\(\s*{_FIELD_UNIT_NAME}\s*\)|\[\s*{_FIELD_UNIT_NAME}\s*\])"
_AMOUNT_CONTINUATION = re.compile(
    rf"^[/、|+~～][ \t]*(?:{_AMOUNT_START.pattern}|[负零壹贰叁肆伍陆柒捌玖拾])"
)
_COUNT_FIELD = re.compile(
    r"(?:共[ \t]*)?\d+[ \t]*(?:(?:rooms?|nights?|guests?|items?|persons?|people)\b|[笔项次件单])",
    re.I,
)
_AMOUNT_INTEGER = r"\d{1,3}(?:,\d{3})+|\d{1,3}(?: \d{3})+|\d{1,12}"
_AMOUNT_FRACTION = r"[ ]*\.[ ]*\d{1,2}"
_AMOUNT_SUFFIX = rf"[ \t]*{_MONEY_SYMBOL}?(?:[ \t]*{_MONEY_UNIT})?"
_DEDUCTED_AMOUNT_NOTE = r"不含(?:附加费|保险费)|已减免优惠金额|优惠已扣减"
_AMOUNT_NOTE_SUFFIX = re.compile(
    rf"(?:[ \t]*\((?:人民币(?:元)?|含税|{_DEDUCTED_AMOUNT_NOTE})"
    rf"(?:[、,][ \t]*(?:{_DEDUCTED_AMOUNT_NOTE}))*\)|(?<=[元圆])整)$"
)
PRINTED_AMOUNT = rf"{_AMOUNT_PREFIX}({_AMOUNT_INTEGER})({_AMOUNT_FRACTION})?{_AMOUNT_SUFFIX}"
_SPACED_DIGITS = re.compile(
    rf"{_AMOUNT_PREFIX}(\d(?: \d)+)({_AMOUNT_FRACTION}){_AMOUNT_SUFFIX}",
)
_SIGNED_AMOUNT = (
    rf"[+−-]?{_AMOUNT_PREFIX}[+−-]?[ \t]*(?:{_AMOUNT_INTEGER})"
    rf"(?:{_AMOUNT_FRACTION})?{_AMOUNT_SUFFIX}"
)
_UNLABELED_AMOUNT_LINE = re.compile(rf"{_SIGNED_AMOUNT}(?:[ \t]*[/、|+~～][ \t]*{_SIGNED_AMOUNT})*")
_EXPLICIT_TOTAL = re.compile(
    r"^(?P<total>(?:grand|invoice)[ \t]+total|total[ \t]+(?:amount|payable)|領収金額"
    rf"|total(?=[ \t]*(?:[:：]|$|{_AMOUNT_FIELD_UNIT}|{_AMOUNT_PREFIX}\d)))(?![A-Za-z])"
    rf"[ \t]*(?:{_AMOUNT_FIELD_UNIT})?", re.I
)
_PAYMENT_TOTAL = r"^amount[ \t]+(?:due|paid)"
_CHINESE_DIGITS = r"[零〇壹贰叁肆伍陆柒捌玖]"
_CHINESE_MONEY = re.compile(
    rf"[零〇壹贰叁肆伍陆柒捌玖拾佰仟万亿]+[元圆]"
    rf"(?:{_CHINESE_DIGITS}角)?(?:[零〇]?{_CHINESE_DIGITS}分)?[整正]?"
)
_ROUTE = re.compile(
    r"([\u4e00-\u9fff]{2,12}(?:站|南|北|东|西)?)\s*(?:[-—–→至])\s*"
    r"([\u4e00-\u9fff]{2,12}(?:站|南|北|东|西)?)"
)
_TRAIN_NUMBER = re.compile(r"^[GDCZTK]\d{1,6}$", re.IGNORECASE)
_PINYIN_STATION = re.compile(r"^[A-Za-z][A-Za-z\s]{3,60}$")
PASSENGER_ROUTE_PREFIX = "行程路线："
PASSENGER_OCCURRENCE_DATE_PREFIX = "发生日期："
_LAYOUT_COLUMN_GAP = re.compile(r"\s{4,}")
_ROUTE_FORBIDDEN_TEXT = ("价税合计", "开票日期", "发票号码", "项目名称")
_PASSENGER_ROW_HEADERS = ("出行日期", "出发地", "到达地", "交通工具类型")
_PASSENGER_TRANSPORT_VALUES = tuple(
    rule.keyword
    for rule in DEFAULT_RECEIPT_KEYWORD_RULES
    if rule.category
    in {ExpenseCategory.AIRFARE, ExpenseCategory.RAIL_FARE, ExpenseCategory.LOCAL_TRANSPORT}
)
# Validate a flattened table's vehicle cell, without assigning an expense category.
_PASSENGER_VEHICLE_VALUE = re.compile(
    r"航空|飞机|民航|铁路|火车|高铁|动车(?:组)?|(?:网络预约)?出租汽车|出租车|网约车"
    r"|道路旅客运输|公路客运|汽车客运"
)
_TRANSPORT_TAX_ITEM = re.compile(r"[*＊]\s*交通运输服务\s*[*＊]")
_PASSENGER_ROW_NON_LOCATIONS = frozenset(
    {
        "无",
        "惠选",
        "其他",
        "出租车",
        "出租汽车",
        "网约车",
        "铁路",
        "飞机",
    }
)
_ROUTE_PAREN_CONTINUATION = re.compile(r"[\u4e00-\u9fffA-Za-z0-9·-]{1,12}[)）]")


def normalized_lines(lines: list[OcrLine]) -> list[OcrLine]:
    result: list[OcrLine] = []
    for line in lines:
        text = " ".join(line.text.replace("\x00", " ").split()).strip()
        if text:
            result.append(OcrLine(text=text[:1000], confidence=max(0.0, min(1.0, line.confidence))))
    return result


def average_confidence(lines: list[OcrLine]) -> float:
    values = [line.confidence for line in lines if line.text.strip()]
    return sum(values) / len(values) if values else 0.0


def _date_from_match(match: re.Match[str], reference_year: int) -> date | None:
    try:
        return date(
            int(match.groupdict().get("year") or reference_year),
            int(match.group("month")),
            int(match.group("day")),
        )
    except ValueError:
        return None


def _dates_in_text(text: str, reference_year: int) -> list[date]:
    result: list[date] = []
    for pattern in (_FULL_DATE, _SHORT_DATE):
        for match in pattern.finditer(text):
            parsed = _date_from_match(match, reference_year)
            if parsed is not None:
                result.append(parsed)
    return result


def extract_date(
    lines: list[OcrLine],
    reference_year: int,
    preferred_labels: tuple[str, ...] = (),
) -> date | None:
    # Labels are a semantic priority list, not merely a hint that a line is
    # preferred. OCR line order must not make an invoice date win over a later
    # travel/boarding date.
    for label in preferred_labels:
        for line in lines:
            if label not in line.text:
                continue
            dates = _dates_in_text(line.text, reference_year)
            if dates:
                return dates[0]

    # Only after every labeled priority has been exhausted may an unlabeled
    # date be used as a fallback.
    for line in lines:
        if any(label in line.text for label in preferred_labels):
            continue
        dates = _dates_in_text(line.text, reference_year)
        if dates:
            return dates[0]
    return None


def extract_train_travel_date(lines: list[OcrLine], reference_year: int) -> date | None:
    """Extract a train's occurrence date without mistaking the invoice date for travel."""

    travel_labels = ("出行日期", "乘车日期", "开车时间")
    for label in travel_labels:
        for line in lines:
            if label not in line.text:
                continue
            dates = _dates_in_text(line.text, reference_year)
            if dates:
                return dates[0]

    non_invoice_lines = [line for line in lines if "开票日期" not in line.text]
    for line in non_invoice_lines:
        if not _TRAIN_DEPARTURE_TIME.search(line.text):
            continue
        dates = _dates_in_text(line.text, reference_year)
        if dates:
            return dates[0]

    # Text-layer extraction often separates the boarding date from its time and
    # label. A single distinct non-invoice date is still unambiguous on a train
    # ticket; multiple candidates are left for manual review rather than guessed.
    candidates = {
        parsed for line in non_invoice_lines for parsed in _dates_in_text(line.text, reference_year)
    }
    if len(candidates) == 1:
        return next(iter(candidates))
    if candidates:
        return None

    # Some ticket images expose only their invoice date. Keep that as a final
    # fallback so OCR still supplies an editable date instead of inventing one.
    return extract_date(lines, reference_year, ("开票日期",))


def extract_passenger_occurrence_date(lines: list[OcrLine], reference_year: int) -> date | None:
    """Extract when passenger transport happened, using the invoice date only as fallback."""

    occurrence_labels = (
        PASSENGER_OCCURRENCE_DATE_PREFIX.removesuffix("："),
        "出行日期",
        "乘车日期",
    )
    for label in occurrence_labels:
        for line in lines:
            if label not in line.text:
                continue
            dates = _dates_in_text(line.text, reference_year)
            if dates:
                return dates[0]

    invoice_dates = {
        parsed
        for line in lines
        if "开票日期" in line.text
        for parsed in _dates_in_text(line.text, reference_year)
    }
    # Passenger-invoice text layers and OCR output commonly separate the table
    # heading from its data row. If there is exactly one date outside the
    # opening-date line, it is the only safe occurrence-date candidate. A PDF
    # text layer may also emit the same opening date again as an unlabeled line,
    # so exclude dates already established by labeled image OCR evidence.
    non_invoice_dates = {
        parsed
        for line in lines
        if "开票日期" not in line.text
        for parsed in _dates_in_text(line.text, reference_year)
        if parsed not in invoice_dates
    }
    if len(non_invoice_dates) == 1:
        return next(iter(non_invoice_dates))
    if non_invoice_dates:
        return None

    # Some invoices expose no trip date. Preserve the editable invoice date as
    # a final fallback instead of manufacturing an occurrence date.
    return extract_date(lines, reference_year, ("开票日期",))


def uses_invoice_date_as_occurrence(
    lines: list[OcrLine],
    reference_year: int,
    parsed_date: date | None,
    occurrence_labels: tuple[str, ...],
) -> bool:
    """Report when a transport date is only an editable invoice-date fallback."""

    if parsed_date is None:
        return False
    invoice_date: date | None = None
    for line in lines:
        if "开票日期" not in line.text:
            continue
        dates = _dates_in_text(line.text, reference_year)
        if dates:
            invoice_date = dates[0]
            break
    if invoice_date is None and any("开票日期" in line.text for line in lines):
        # Some PDF text layers emit all labels first, then their values. With
        # only one date and no explicit travel evidence below, provenance is
        # uncertain: flag it for review instead of treating it as confirmed travel.
        candidates = {
            value for line in lines for value in _dates_in_text(line.text, reference_year)
        }
        if len(candidates) == 1:
            invoice_date = next(iter(candidates))
    if invoice_date != parsed_date:
        return False
    for line in lines:
        if any(label in line.text for label in occurrence_labels):
            if _dates_in_text(line.text, reference_year):
                return False
        # A train ticket usually prints the boarding date beside a departure
        # time ending in "开", without a separate "乘车日期" label. When that
        # date happens to equal the invoice date, value comparison alone cannot
        # establish provenance; the departure-time pattern is explicit travel
        # evidence and must win over the invoice fallback warning.
        if (
            "开票日期" not in line.text
            and _TRAIN_DEPARTURE_TIME.search(line.text)
            and parsed_date in _dates_in_text(line.text, reference_year)
        ):
            return False
        if "开票日期" not in line.text and any(
            candidate != invoice_date for candidate in _dates_in_text(line.text, reference_year)
        ):
            return False
    return True


def _decimal(raw: str) -> Decimal | None:
    try:
        value = Decimal(raw.replace(",", "").replace(" ", ""))
        if not value.is_finite() or value < 0 or value > MAX_REIMBURSEMENT_AMOUNT:
            return None
        return quantize_money(value)
    except (InvalidOperation, ValueError):
        return None


def parse_printed_amount(value: str) -> Decimal | None:
    text = _AMOUNT_NOTE_SUFFIX.sub("", normalize("NFKC", value).strip())
    match = re.fullmatch(PRINTED_AMOUNT, text) or _SPACED_DIGITS.fullmatch(text)
    return _decimal(match[1] + (match[2] or "")) if match else None


@dataclass(frozen=True, slots=True)
class AmountEvidence:
    """Distinguish missing evidence from conflicting or unreadable values."""

    amount: Decimal | None
    has_candidates: bool

    @classmethod
    def from_candidates(cls, values: Iterable[Decimal | None]) -> AmountEvidence:
        amounts = set(values)
        return cls(next(iter(amounts)) if len(amounts) == 1 else None, bool(amounts))

    @classmethod
    def from_printed(cls, values: Iterable[str]) -> AmountEvidence:
        return cls.from_candidates(parse_printed_amount(value) for value in values)

    @classmethod
    def combine(cls, fields: Iterable[AmountEvidence]) -> AmountEvidence:
        return cls.from_candidates(field.amount for field in fields if field.has_candidates)


def _amount_field_regions(
    text: str, pattern: re.Pattern[str], *,
    allow_bare_integer_continuation: bool = True,
    include_additional_values: bool = True,
) -> Iterator[tuple[str, str]]:
    lines = [line.strip() for line in normalize("NFKC", text).splitlines() if line.strip()]
    for index, line in enumerate(lines):
        matches = list(pattern.finditer(line))
        for position, match in enumerate(matches):
            if match.lastgroup is None:
                continue
            last = position == len(matches) - 1
            end = len(line) if last else matches[position + 1].start()
            raw = line[match.end():end].strip(" \t:：")
            if not last:
                yield match.lastgroup, raw.rstrip(",，、;； \t")
                continue
            next_index = index + 1
            if not raw and next_index < len(lines):
                next_line = lines[next_index].strip(" \t:：")
                next_field = pattern.search(next_line)
                if next_field is None:
                    raw = next_line
                    next_index += 1
                elif next_field.start() > 0:
                    yield match.lastgroup, next_line[:next_field.start()].rstrip(" ,，、;；\t")
                    continue
            # Adjacent value-only lines may be two OCR cells from the same
            # printed field. Keep each until a new field or unrelated line.
            parts = [raw]
            while raw and not _COUNT_FIELD.match(raw) and next_index < len(lines):
                continuation = lines[next_index]
                if not allow_bare_integer_continuation and continuation.isdecimal():
                    break
                if _AMOUNT_CONTINUATION.match(continuation):
                    parts.append(continuation)
                elif (
                    _UNLABELED_AMOUNT_LINE.fullmatch(continuation)
                    or _SPACED_DIGITS.fullmatch(continuation)
                    or _CHINESE_MONEY.fullmatch(
                        "".join(continuation.split()).removeprefix("人民币").lstrip("¥￥负-−")
                    )
                ):
                    if not include_additional_values:
                        break
                    yield match.lastgroup, " ".join(parts)
                    raw = continuation
                    parts = [raw]
                else:
                    break
                next_index += 1
            yield match.lastgroup, " ".join(parts)


def printed_amount_field(
    text: str, labels: str, *, end_labels: str = "", label_is_evidence: bool = False,
    allow_bare_integer_continuation: bool = True,
) -> AmountEvidence:
    """Resolve the amount within the boundaries of its original labeled field."""
    label = rf"(?<![A-Za-z])(?P<amount>{labels})(?![A-Za-z])[ \t]*(?:{_AMOUNT_FIELD_UNIT})?"
    if end_labels:
        label += rf"|(?:{end_labels})"
    pattern = re.compile(label, re.I)
    values = (
        raw for _, raw in _amount_field_regions(
            text, pattern, allow_bare_integer_continuation=allow_bare_integer_continuation,
        )
        if not _COUNT_FIELD.match(raw) and (label_is_evidence or _AMOUNT_START.match(raw))
    )
    return AmountEvidence.from_printed(values)


def extract_amount(
    lines: list[OcrLine],
    preferred_labels: tuple[str, ...],
    *,
    end_labels: str = "",
    amount_layers: tuple[tuple[OcrLine, ...], ...] = (),
) -> Decimal | None:
    labels = "|".join(
        (r"(?<![\u4e00-\u9fff])" if label == "金额" else "") + re.sub(
            r"(?<=[\u4e00-\u9fff])(?=[\u4e00-\u9fff])",
            lambda _: r"[ \t]*",
            re.escape(normalize("NFKC", label)),
        )
        for label in preferred_labels
    )
    sources = amount_layers or (lines,)
    evidence = AmountEvidence.combine(
        printed_amount_field(
            "\n".join(line.text for line in source), labels, end_labels=end_labels,
            allow_bare_integer_continuation=False,
        )
        for source in sources
    )
    return evidence.amount


_PRICE_TAX_LABEL = r"价\s*税\s*合\s*计"
_SMALL_PRINT = (
    rf"(?:\(\s*小\s*写(?:\s*[,、]\s*{_FIELD_UNIT_NAME})?\s*\)|小[ \t]*写(?=[ \t]*[:¥\d]))"
)
_LARGE_PRINT = r"(?:\(\s*大\s*写\s*\)|大[ \t]*写(?=[ \t:]*[人民币零〇壹贰叁肆伍陆柒捌玖拾]))"
_OPTIONAL_FIELD_UNIT = rf"[ \t]*(?:{_AMOUNT_FIELD_UNIT})?"
_INVOICE_TAX_COLUMNS = (
    r"(?<![总合计])金[ \t]*额[ \t]*"
    r"(?:税[ \t]*率(?:[ \t]*/[ \t]*征[ \t]*收[ \t]*率)?[ \t]*)?税[ \t]*额"
)
_INVOICE_AMOUNT_FIELDS = re.compile(
    rf"(?P<columns>{_INVOICE_TAX_COLUMNS})"
    r"|(?:未税|不含税)[ \t]*(?:发票金额|开票金额)"
    rf"|(?P<upper>{_PRICE_TAX_LABEL}[ \t]*{_LARGE_PRINT}|{_LARGE_PRINT})"
    rf"|(?P<total>{_PRICE_TAX_LABEL}(?:[ \t]*{_SMALL_PRINT})?|{_SMALL_PRINT}"
    rf"|(?<![\u4e00-\u9fff])(?:总金额|发票金额|开票金额|实收金额|总计)"
    rf"(?![\u4e00-\u9fff])(?:[ \t]*{_SMALL_PRINT})?){_OPTIONAL_FIELD_UNIT}"
    rf"|(?P<subtotal>合[ \t]*计(?:[ \t]*金[ \t]*额)?){_OPTIONAL_FIELD_UNIT}"
    rf"|(?P<tax>税[ \t]*额){_OPTIONAL_FIELD_UNIT}"
    r"|开票日期|打印日期|发票号码|发票代码|开票人|购买方|销售方|旅客运输服务|(?:项目|商品|服务)名称"
    r"|备注|复核|收款人"
)
_INVOICE_ALIGNED_TOTALS = re.compile(
    r"(?P<subtotal>(?:[¥￥][ \t]*\d[\d,.]*|\d[\d,.]*[ \t]*[¥￥]))[ \t]+"
    r"(?P<tax>(?:[¥￥][ \t]*\d[\d,.]*|\d[\d,.]*[ \t]*[¥￥]))"
)
_UPPERCASE_CELL = r"[负−-]?(?:[\u3400-\u9fff][ \t]*){1,25}[元圆](?:[ \t]*[\u3400-\u9fff]){0,12}"
_INVOICE_TOTAL_PAIRS = (
    re.compile(rf"(?P<digits>{PRINTED_AMOUNT})[ \t]*(?P<upper>{_UPPERCASE_CELL})"),
    re.compile(rf"(?P<upper>{_UPPERCASE_CELL})[ \t]*(?P<digits>{PRINTED_AMOUNT})"),
)


def _invoice_amount_regions(
    sources: Iterable[Sequence[OcrLine]], *, include_additional_values: bool = True,
) -> dict[str, list[str]]:
    regions: dict[str, list[str]] = {}
    for source in sources:
        for field, value in _amount_field_regions(
            "\n".join(line.text for line in source), _INVOICE_AMOUNT_FIELDS,
            include_additional_values=include_additional_values,
        ):
            raw = re.sub(r"(?<=\d)[ \t]*\.[ \t]*(?=\d)", ".", value)
            if field in {"columns", "upper", "total"} or (
                _AMOUNT_START.match(raw) and not _COUNT_FIELD.match(raw)
            ):
                regions.setdefault(field, []).append(raw)
    return regions


_UPPER_DIGITS = {
    "零": 0,
    "〇": 0,
    "壹": 1,
    "贰": 2,
    "叁": 3,
    "肆": 4,
    "伍": 5,
    "陆": 6,
    "柒": 7,
    "捌": 8,
    "玖": 9,
}
_UPPER_SMALL_UNITS = {"拾": 10, "佰": 100, "仟": 1000}


def _uppercase_section(value: str) -> int | None:
    section = 0
    digit: int | None = None
    previous_unit = 10_000
    for character in value:
        if character in _UPPER_DIGITS:
            if digit not in (None, 0):
                return None
            digit = _UPPER_DIGITS[character]
        elif character in _UPPER_SMALL_UNITS:
            unit = _UPPER_SMALL_UNITS[character]
            if unit >= previous_unit or digit == 0:
                return None
            if digit is None and (section != 0 or unit != 10):
                return None
            section += (1 if digit is None else digit) * unit
            previous_unit = unit
            digit = None
        else:
            return None
    return section + (0 if digit is None else digit)


def _uppercase_integer(value: str) -> int | None:
    total = 0
    remainder = value
    if "亿" in remainder:
        billions, remainder = remainder.split("亿", 1)
        parsed = _uppercase_section(billions)
        if not parsed:
            return None
        total += parsed * 100_000_000
    if "万" in remainder:
        ten_thousands, remainder = remainder.split("万", 1)
        parsed = _uppercase_section(ten_thousands)
        if not parsed:
            return None
        total += parsed * 10_000
    parsed_remainder = _uppercase_section(remainder)
    return None if parsed_remainder is None else total + parsed_remainder


def _uppercase_money(value: str) -> Decimal | None:
    normalized = value.replace("圆", "元").replace("正", "整")
    if "元" not in normalized:
        return None
    integer_text, fraction_text = normalized.split("元", 1)
    integer = _uppercase_integer(integer_text) if integer_text else 0
    if integer is None:
        return None
    fraction = Decimal("0")
    angle = re.search(r"([零〇壹贰叁肆伍陆柒捌玖])角", fraction_text)
    cent = re.search(r"([零〇壹贰叁肆伍陆柒捌玖])分", fraction_text)
    if angle:
        fraction += Decimal(_UPPER_DIGITS[angle.group(1)]) / Decimal("10")
    if cent:
        fraction += Decimal(_UPPER_DIGITS[cent.group(1)]) / Decimal("100")
    return Decimal(integer) + fraction


def _uppercase_amount_candidates(raw: str) -> Iterator[Decimal | None]:
    value = "".join(raw.split()).removeprefix("人民币").lstrip("¥￥")
    if _CHINESE_MONEY.fullmatch(value):
        amount = _uppercase_money(value)
        if amount is not None:
            yield _decimal(str(amount))
    elif _CHINESE_MONEY.search(value) and (
        value.startswith(("负", "-", "−")) or re.search(r"[/、|+~～]", value)
    ):
        yield None


def _invoice_total_candidates(regions: dict[str, list[str]]) -> Iterator[Decimal | None]:
    for field in ("total", "upper"):
        for raw in regions.get(field, ()):
            pair = next(
                (match for pattern in _INVOICE_TOTAL_PAIRS if (match := pattern.fullmatch(raw))),
                None,
            )
            if pair is not None:
                # Text extraction can join the two printed total cells.
                yield parse_printed_amount(pair["digits"])
                yield from _uppercase_amount_candidates(pair["upper"])
            elif field == "total" and (_AMOUNT_START.match(raw) or raw == "未识别"):
                yield parse_printed_amount(raw)
            else:
                yield from _uppercase_amount_candidates(raw)


def _gross_amount_with_adjacent_subtotal(
    sources: Iterable[Sequence[OcrLine]], regions: dict[str, list[str]],
    candidates: set[Decimal | None], tax: Decimal | None,
) -> Decimal | None:
    if tax is None or tax <= 0 or None in candidates or len(candidates) != 2:
        return None
    labeled = _invoice_amount_regions(sources, include_additional_values=False)
    gross = AmountEvidence.from_candidates(_invoice_total_candidates(labeled)).amount
    if gross is None or gross - tax not in candidates:
        return None
    subtotal = gross - tax
    # OCR can place a bare tax-exclusive amount beside the gross total.
    # Reconcile it only when the printed subtotal and tax account for the
    # entire difference and no separate total label claims that amount.
    if not any(re.search(_MONEY_SYMBOL, value) for value in labeled.get("total", ())):
        return None
    adjacent = [
        value for value in regions.get("total", ()) if parse_printed_amount(value) == subtotal
    ]
    number_only = rf"(?:{_AMOUNT_INTEGER})(?:{_AMOUNT_FRACTION})?"
    if not adjacent or not all(re.fullmatch(number_only, value) for value in adjacent):
        return None
    return gross


def extract_invoice_amount(
    lines: list[OcrLine],
    qr_amount: Decimal | None = None,
    *,
    amount_layers: tuple[tuple[OcrLine, ...], ...] = (),
) -> tuple[Decimal | None, tuple[str, ...]]:
    """Choose a reimbursement total and reconcile supplemental QR evidence.

    A legacy invoice QR amount may be tax-exclusive. Visible ``价税合计`` is
    therefore authoritative; QR evidence may confirm it or help distinguish a
    weak ``合计`` from tax and untaxed amounts, but never silently overwrites a
    conflicting visible total. An amount without a printed label is not a candidate.
    """

    sources = amount_layers or (lines,)
    regions = _invoice_amount_regions(sources)
    tax_regions = regions.get("tax", [])
    tax = AmountEvidence.from_printed(tax_regions).amount
    strong_candidates = set(_invoice_total_candidates(regions))
    strong_evidence = AmountEvidence.from_candidates(strong_candidates)
    strong_total = strong_evidence.amount
    if strong_evidence.has_candidates and strong_total is None:
        strong_total = _gross_amount_with_adjacent_subtotal(
            sources, regions, strong_candidates, tax,
        )
        if strong_total is None:
            return None, ()
    explicit_totals = AmountEvidence.from_printed(
        raw for source in sources
        for _, raw in _amount_field_regions(
            "\n".join(line.text for line in source), _EXPLICIT_TOTAL,
        )
        if raw and not _COUNT_FIELD.match(raw)
    )
    if explicit_totals.has_candidates and (
        explicit_totals.amount is None
        or (strong_total is not None and explicit_totals.amount != strong_total)
    ):
        return None, ()
    visible = strong_total if strong_total is not None else explicit_totals.amount
    if visible is None and not ({"total", "upper"} & regions.keys()):
        weak_regions = regions.get("subtotal", [])
        weak_total = AmountEvidence.from_printed(weak_regions).amount
        if weak_regions and weak_total is None:
            # On the e-invoice subtotal row, two separately currency-marked
            # columns are the amount before tax and tax, in that order.
            row = _INVOICE_ALIGNED_TOTALS.fullmatch(weak_regions[0])
            if "columns" in regions and not tax_regions and len(set(weak_regions)) == 1 and row:
                weak_total, tax = map(parse_printed_amount, row.groups())
            if weak_total is None or tax is None:
                return None, ()
        if weak_total is not None and tax_regions and tax is None:
            return None, ()
        if weak_total is not None and tax is not None:
            try:
                visible = quantize_money(weak_total + tax)
            except ValueError:
                return None, ()
        elif not weak_regions and not tax_regions:
            visible = AmountEvidence.combine(
                printed_amount_field(
                    "\n".join(line.text for line in source), _PAYMENT_TOTAL,
                )
                for source in sources
            ).amount

    if qr_amount is None or visible is None:
        return visible, ()
    if visible == qr_amount:
        return visible, ()
    if tax is not None and qr_amount + tax == visible:
        return visible, ()
    return None, ("QR_AMOUNT_MISMATCH",)


def extract_passenger_service_keywords(lines: list[OcrLine], keywords: tuple[str, ...]) -> set[str]:
    """Match configured words inside service cells, including wrapped PDF cells.

    Numeric columns can interrupt a project name in plain PDF text. A following
    fragment is joined only when it completes the same configured word, never
    by concatenating an unrelated route, company, or next invoice item.
    """
    texts = [
        re.sub(r"^(?:项目|商品|服务)名称\s*[:：]?\s*", "", line.text.strip())
        for line in lines
        if line.text.strip()
    ]
    matched: set[str] = set()
    for index, text in enumerate(texts):
        tax_item = _TRANSPORT_TAX_ITEM.search(text)
        if tax_item:
            cell = text[tax_item.end() :]
        elif any(label in text for label in ("服务", "客运")) and not any(
            label in text for label in ("公司", "发票", "出发地", "到达地", "备注", "名称")
        ):
            cell = text
        else:
            continue
        head = "".join(re.split(r"[\d¥￥%*＊:：]", cell, maxsplit=1)[0].split()).rstrip("+-−")
        if not head:
            continue
        for keyword in keywords:
            word = "".join(keyword.casefold().split())
            if not word:
                continue
            if word in head.casefold():
                matched.add(keyword)
                continue
            for length in range(2, len(word)):
                if not head.casefold().endswith(word[:length]):
                    continue
                remaining = word[length:]
                for continuation in texts[index + 1 : index + 4]:
                    fragment = (
                        "".join(re.split(r"[\d¥￥%*＊:：]", continuation, maxsplit=1)[0].split())
                        .rstrip("+-−")
                        .casefold()
                    )
                    if not fragment:
                        break
                    if fragment.startswith(remaining):
                        matched.add(keyword)
                        break
                    if not remaining.startswith(fragment):
                        break
                    remaining = remaining[len(fragment) :]
                    if not remaining:
                        matched.add(keyword)
                        break
    return matched


def extract_passenger_transport_type(
    lines: list[OcrLine],
    values: tuple[str, ...] | None = None,
) -> str | None:
    """Extract transport evidence from the invoice field instead of route/company text."""

    texts = [line.text.strip() for line in lines if line.text.strip()]
    for index, text in enumerate(texts):
        if "交通工具类型" not in text:
            continue
        suffix = text.split("交通工具类型", 1)[1].strip(" ：:")
        explicit_suffix = bool(suffix)
        header = " ".join(texts[max(0, index - 8) : index + 1])
        table = all(label in header for label in ("出发地", "到达地"))
        search_values = (
            [suffix] if explicit_suffix else _passenger_table_transport_cells(texts, index)
            if table else texts[index + 1 : index + 2]
        )
        matches: list[str] = []
        for candidate in search_values:
            if any(stop in candidate for stop in ("价税合计", "开票日期", "开票人")):
                break
            candidates = [candidate]
            for value in _PASSENGER_TRANSPORT_VALUES if values is None else values:
                if (
                    any(
                        value in field if explicit_suffix else value == field
                        for field in candidates
                    )
                    and value not in matches
                ):
                    matches.append(value)
        if matches:
            return " ".join(matches)
        return None
    return None


def _passenger_table_transport_cells(texts: list[str], header_index: int) -> list[str]:
    """Read the final cell only when a dated row has every expected column."""
    header = " ".join(texts[max(0, header_index - 8) : header_index + 1])
    expected = 4 if "等级" in header else 3  # origin, destination, optional grade, vehicle
    cells: list[str] = []
    boundaries = ("价税合计", "合计", "开票日期", "开票人", "购买方", "销售方", "项目名称")
    for row_index in range(header_index + 1, min(len(texts), header_index + 10)):
        text = texts[row_index]
        if any(boundary in text for boundary in boundaries):
            break
        match = _FULL_DATE.search(text)
        if match is None:
            continue
        values = text[match.end() :].split()
        if not values:
            for following in texts[row_index + 1 : row_index + expected + 4]:
                if any(boundary in following for boundary in boundaries) or _FULL_DATE.search(
                    following
                ):
                    break
                values.extend(following.split())
        if len(values) == expected and _PASSENGER_VEHICLE_VALUE.fullmatch(values[-1]):
            cells.append(values[-1])
    return cells


def _compact_layout_value(value: str) -> str:
    return "".join(value.replace("\x00", " ").split()).replace("|", "").replace("｜", "").strip()


def _layout_cells(raw_line: str) -> list[tuple[str, int]]:
    """Split a layout-text row while retaining each visual column start."""

    result: list[tuple[str, int]] = []
    cursor = 0
    for gap in _LAYOUT_COLUMN_GAP.finditer(raw_line):
        raw_cell = raw_line[cursor : gap.start()]
        if raw_cell.strip():
            leading = len(raw_cell) - len(raw_cell.lstrip())
            result.append((raw_cell.strip(), cursor + leading))
        cursor = gap.end()
    raw_cell = raw_line[cursor:]
    if raw_cell.strip():
        leading = len(raw_cell) - len(raw_cell.lstrip())
        result.append((raw_cell.strip(), cursor + leading))
    return result


def _valid_route_continuation(value: str) -> bool:
    return (
        1 <= len(value) <= 40
        and bool(re.search(r"[\u4e00-\u9fff]", value))
        and value not in _PASSENGER_ROW_NON_LOCATIONS
        and not any(forbidden in value for forbidden in _ROUTE_FORBIDDEN_TEXT)
        and _FULL_DATE.search(value) is None
    )


def _unclosed_parenthesis(value: str) -> bool:
    return value.count("(") > value.count(")") or value.count("（") > value.count("）")


def _valid_route_location(value: str) -> bool:
    return (
        2 <= len(value) <= 100
        and bool(re.search(r"[\u4e00-\u9fff]", value))
        and not any(forbidden in value for forbidden in _ROUTE_FORBIDDEN_TEXT)
    )


def extract_passenger_fields_from_layout(layout_text: str) -> tuple[date | None, str | None]:
    """Recover occurrence date and route from one validated passenger-invoice row."""

    raw_lines = layout_text.splitlines()
    for line_index, raw_line in enumerate(raw_lines):
        cells = _layout_cells(raw_line)
        for date_index, (raw_cell, raw_cell_start) in enumerate(cells):
            date_match = _LAYOUT_FULL_DATE.search(raw_cell)
            if date_match is None:
                continue

            raw_remainder = raw_cell[date_match.end() :]
            remainder = _compact_layout_value(raw_remainder)
            if remainder:
                if date_index + 1 >= len(cells):
                    continue
                origin = remainder
                remainder_leading = len(raw_remainder) - len(raw_remainder.lstrip())
                origin_start = raw_cell_start + date_match.end() + remainder_leading
                destination_index = date_index + 1
                destination = _compact_layout_value(cells[destination_index][0])
                destination_start = cells[destination_index][1]
            else:
                if date_index + 2 >= len(cells):
                    continue
                origin_index = date_index + 1
                destination_index = date_index + 2
                origin = _compact_layout_value(cells[origin_index][0])
                destination = _compact_layout_value(cells[destination_index][0])
                origin_start = cells[origin_index][1]
                destination_start = cells[destination_index][1]

            # Wrapped cells keep their horizontal position in PDF layout text.
            # Use that position to attach bare fragments such as ``大门`` or
            # ``限公司-东1门`` even when no parenthesis signals a continuation.
            anchors: list[tuple[int, str | None]] = [
                (origin_start, "origin"),
                (destination_start, "destination"),
                *((start, None) for _, start in cells[destination_index + 1 :]),
            ]
            for continuation_line in raw_lines[line_index + 1 : line_index + 4]:
                continuation_cells = [
                    (_compact_layout_value(value), start)
                    for value, start in _layout_cells(continuation_line)
                ]
                continuation_cells = [
                    (value, start)
                    for value, start in continuation_cells
                    if _valid_route_continuation(value)
                ]
                if not continuation_cells:
                    if not continuation_line.strip():
                        break
                    continue

                consumed: set[int] = set()
                for continuation_index, (value, _start) in enumerate(continuation_cells):
                    if _unclosed_parenthesis(origin):
                        origin += value
                        consumed.add(continuation_index)
                    elif _unclosed_parenthesis(destination):
                        destination += value
                        consumed.add(continuation_index)
                    else:
                        break

                for continuation_index, (value, start) in enumerate(continuation_cells):
                    if continuation_index in consumed:
                        continue
                    _anchor_start, target = min(anchors, key=lambda anchor: abs(anchor[0] - start))
                    if target == "origin":
                        origin += value
                    elif target == "destination":
                        destination += value

            if (
                _valid_route_location(origin)
                and _valid_route_location(destination)
                and origin != destination
            ):
                return _date_from_match(date_match, 2000), f"{origin}-{destination}"
    return None, None


def extract_passenger_route_from_layout(layout_text: str) -> str | None:
    return extract_passenger_fields_from_layout(layout_text)[1]


def extract_passenger_transport_from_layout(layout_text: str) -> str | None:
    """Read an explicit vehicle cell after the dated route, never company names."""
    if not all(header in layout_text for header in _PASSENGER_ROW_HEADERS):
        return None
    candidates: set[str] = set()
    for raw in layout_text.splitlines():
        cells = _layout_cells(raw)
        for index, (value, _position) in enumerate(cells):
            match = _LAYOUT_FULL_DATE.search(value)
            if match is None or _date_from_match(match, 2000) is None:
                continue
            # Some native PDFs merge the date and first location into a cell.
            merged_origin = bool(_compact_layout_value(value[match.end() :]))
            after_route = index + (2 if merged_origin else 3)
            for candidate, _position in cells[after_route:]:
                compact = _compact_layout_value(candidate)
                if compact in _PASSENGER_TRANSPORT_VALUES:
                    candidates.add(compact)
    return candidates.pop() if len(candidates) == 1 else None


def extract_passenger_occurrence_date_from_layout(layout_text: str) -> date | None:
    return extract_passenger_fields_from_layout(layout_text)[0]


def _passenger_route_from_flattened_lines(lines: list[OcrLine]) -> str | None:
    """Recover two location cells from OCR that flattened a passenger table row."""

    texts = [line.text.strip() for line in lines if line.text.strip()]
    if not all(any(header in text for text in texts) for header in _PASSENGER_ROW_HEADERS):
        return None

    for date_index, text in enumerate(texts):
        if "开票日期" in text or _FULL_DATE.search(text) is None:
            continue
        locations: list[str] = []
        continuations: list[str] = []
        saw_row_marker = False
        for raw_value in texts[date_index + 1 : date_index + 12]:
            value = _compact_layout_value(raw_value)
            if any(
                marker in value
                for marker in (
                    "价税合计",
                    "开票人",
                    "电子发票",
                    "发票号码",
                    "购买方",
                    "销售方",
                )
            ) or value in {
                "备",
                "注",
                "备注",
            }:
                break
            if value in _PASSENGER_ROW_NON_LOCATIONS:
                saw_row_marker = True
                continue
            if _ROUTE_PAREN_CONTINUATION.fullmatch(value):
                continuations.append(value)
            elif saw_row_marker and _valid_route_continuation(value):
                continuations.append(value)
            elif not saw_row_marker and _valid_route_location(value):
                locations.append(value)

        if len(locations) < 2 or not saw_row_marker:
            continue
        origin, destination = locations[:2]
        for continuation in continuations:
            if _unclosed_parenthesis(origin):
                origin += continuation
            elif _unclosed_parenthesis(destination):
                destination += continuation
            elif len(continuation) <= 12:
                # Once grade/transport cells have been observed, subsequent
                # short text belongs to a visually wrapped route row. Without
                # coordinates, the only closed-cell case we can safely repair
                # is the trailing destination fragment.
                destination += continuation
        if (
            not _unclosed_parenthesis(origin)
            and not _unclosed_parenthesis(destination)
            and _valid_route_location(origin)
            and _valid_route_location(destination)
            and origin != destination
        ):
            return f"{origin}-{destination}"
    return None


def extract_route(lines: list[OcrLine]) -> str | None:
    for line in lines:
        if line.text.startswith(PASSENGER_ROUTE_PREFIX):
            route = line.text.removeprefix(PASSENGER_ROUTE_PREFIX).strip()
            if route:
                return route[:200]
    passenger_route = _passenger_route_from_flattened_lines(lines)
    if passenger_route is not None:
        return passenger_route
    joined = " ".join(line.text for line in lines)
    match = _ROUTE.search(joined)
    if match:
        return f"{match.group(1)}-{match.group(2)}"
    station_lines = [
        line.text.strip()
        for line in lines
        if re.fullmatch(r"[\u4e00-\u9fff]{2,10}(?:站|南|北|东|西)", line.text.strip())
    ]
    if len(station_lines) >= 2:
        return f"{station_lines[0]}-{station_lines[1]}"
    return None


def extract_train_route(lines: list[OcrLine]) -> str | None:
    """Extract a rail route, retaining pinyin as a Linux font-fallback safety net."""

    route = extract_route(lines)
    if route is not None:
        return route

    texts = [line.text.strip() for line in lines if line.text.strip()]
    for index, text in enumerate(texts):
        if _TRAIN_NUMBER.fullmatch("".join(text.split())) is None:
            continue
        candidates: list[str] = []
        for value in texts[index + 1 : index + 5]:
            if not _PINYIN_STATION.fullmatch(value):
                continue
            compact = "".join(value.split()).lower()
            if not 4 <= len(compact) <= 40:
                continue
            candidates.append(compact[0].upper() + compact[1:])
            if len(candidates) == 2:
                if candidates[0] != candidates[1]:
                    return f"{candidates[0]}-{candidates[1]}"
                break
    return None
