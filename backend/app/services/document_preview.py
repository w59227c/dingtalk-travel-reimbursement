from __future__ import annotations

import asyncio
import os
import re
import signal
import subprocess
from collections.abc import Awaitable, Callable
from copy import copy
from functools import partial
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock
from typing import TypeVar

import anyio
from openpyxl import load_workbook
from openpyxl.cell.cell import Cell

from app.core.errors import ApiError
from app.excel.template_contract import EXCEL_TEMPLATE
from app.services.materials.temp_files import WORKBOOK_PREVIEW_PREFIX

_preview_slot = Lock()
_workbook_timeout = 25
_workbook_pdf_max_bytes = 20 * 1024 * 1024
_preview_font = "Noto Sans CJK SC"
_full_date = re.compile(r"\d{4}[/\-]\d{1,2}[/\-]\d{1,2}")
_PreviewResult = TypeVar("_PreviewResult")


async def generate_document_preview(build: Callable[[], Awaitable[bytes]]) -> bytes:
    """Bound concurrent PDF generation independently of OCR and page rendering."""
    if not _preview_slot.acquire(blocking=False):
        raise ApiError("DOCUMENT_PREVIEW_BUSY", "文档预览正在生成，请稍后重试", 429)
    try:
        return await build()
    finally:
        _preview_slot.release()


async def _wait_for_preview_work(work: Awaitable[_PreviewResult]) -> _PreviewResult:
    task = asyncio.ensure_future(work)
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # Keep the workspace and its slot until owned work has actually stopped.
        with anyio.CancelScope(shield=True):
            while not task.done():
                try:
                    await asyncio.wait((task,))
                except asyncio.CancelledError:
                    continue
            if not task.cancelled():
                task.exception()
        raise


async def run_preview_workbook_step(write: Callable[[], _PreviewResult]) -> _PreviewResult:
    await anyio.lowlevel.checkpoint()
    result = await _wait_for_preview_work(asyncio.to_thread(write))
    await anyio.lowlevel.checkpoint()
    return result


def _fit_preview_text(cell: Cell) -> None:
    alignment = copy(cell.alignment)
    alignment.wrap_text = False
    alignment.shrink_to_fit = True
    cell.alignment = alignment


def _write_preview_workbook(workbook: bytes, path: Path) -> None:
    preview = load_workbook(BytesIO(workbook))
    try:
        sheet = preview[EXCEL_TEMPLATE.sheet_name]
        sheet.sheet_properties.pageSetUpPr.fitToPage = True
        sheet.page_setup.fitToWidth = 1
        sheet.page_setup.fitToHeight = 0

        # Use the same installed face for Chinese and numerals, retaining the template's weights.
        for row in sheet.iter_rows():
            for cell in row:
                if cell.value is not None:
                    font = copy(cell.font)
                    font.name = _preview_font
                    font.scheme = None
                    cell.font = font

        if sheet["F2"].value == "报销项目":
            sheet["F2"] = "报销\n项目"
        _fit_preview_text(sheet["C3"])
        for cell in sheet[EXCEL_TEMPLATE.date_column][EXCEL_TEMPLATE.detail_start_row - 1:]:
            if isinstance(cell.value, str) and _full_date.fullmatch(cell.value):
                _fit_preview_text(cell)
        for cell in sheet[EXCEL_TEMPLATE.currency_column]:
            if cell.value == "人民币":
                _fit_preview_text(cell)

        # The total moves when detail rows expand. The last numeric amount is
        # always the total, including on a subsidy-only sheet.
        amounts = [
            cell for cell in sheet[EXCEL_TEMPLATE.amount_column]
            if cell.row >= EXCEL_TEMPLATE.detail_start_row and isinstance(cell.value, (int, float))
        ]
        for cell in amounts:
            if abs(cell.value) < 1_000_000:
                continue
            cell.number_format = '"¥"0.00' if cell is amounts[-1] else "0.00"
            _fit_preview_text(cell)
            font = copy(cell.font)
            font.sz = 8
            cell.font = font
        preview.save(path)
    finally:
        preview.close()


async def render_workbook_pdf(workbook: bytes, spool: Path) -> bytes:
    """Render a preview copy with every column on the same page."""
    with TemporaryDirectory(prefix=WORKBOOK_PREVIEW_PREFIX, dir=spool) as directory:
        root = Path(directory)
        source = root / "reimbursement.xlsx"
        converter_env = {
            key: os.environ[key]
            for key in ("PATH", "LANG", "LC_ALL", "FONTCONFIG_FILE")
            if key in os.environ
        }
        converter_env["TMPDIR"] = directory
        try:
            await run_preview_workbook_step(partial(_write_preview_workbook, workbook, source))
            # Once started, both the launcher and its children belong to this request.
            with anyio.CancelScope(shield=True):
                converter = await anyio.open_process(
                    [
                        "soffice", f"-env:UserInstallation={(root / 'profile').as_uri()}",
                        "--headless", "--convert-to", "pdf:calc_pdf_Export",
                        "--outdir", directory, str(source),
                    ],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    env=converter_env,
                    start_new_session=True,
                )
            finished = False
            try:
                with anyio.fail_after(_workbook_timeout):
                    returncode = await converter.wait()
                    finished = True
            except TimeoutError:
                raise ApiError(
                    "WORKBOOK_PREVIEW_TIMEOUT", "报销单预览生成超时，可以重试或下载原件", 504
                ) from None
            finally:
                if not finished:
                    try:
                        os.killpg(converter.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                await _wait_for_preview_work(converter.aclose())
            output = source.with_suffix(".pdf")
            if returncode == 0 and output.stat().st_size <= _workbook_pdf_max_bytes:
                content = output.read_bytes()
                if content.startswith(b"%PDF-"):
                    return content
        except OSError:
            pass
    raise ApiError("WORKBOOK_PREVIEW_UNAVAILABLE", "报销单暂时无法预览，可以重试或下载原件", 503)
