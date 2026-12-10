from __future__ import annotations

import os
import signal
import subprocess
from collections.abc import Awaitable, Callable
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock

import anyio
from openpyxl import load_workbook

from app.core.errors import ApiError
from app.excel.template_contract import EXCEL_TEMPLATE
from app.services.temp_files import WORKBOOK_PREVIEW_PREFIX

_preview_slot = Lock()
_workbook_timeout = 25
_workbook_pdf_max_bytes = 20 * 1024 * 1024


async def generate_document_preview(build: Callable[[], Awaitable[bytes]]) -> bytes:
    """Bound concurrent PDF generation independently of OCR and page rendering."""
    if not _preview_slot.acquire(blocking=False):
        raise ApiError("DOCUMENT_PREVIEW_BUSY", "文档预览正在生成，请稍后重试", 429)
    try:
        return await build()
    finally:
        _preview_slot.release()


def _write_preview_workbook(workbook: bytes, path: Path) -> None:
    preview = load_workbook(BytesIO(workbook))
    try:
        sheet = preview[EXCEL_TEMPLATE.sheet_name]
        sheet.sheet_properties.pageSetUpPr.fitToPage = True
        sheet.page_setup.fitToWidth = 1
        sheet.page_setup.fitToHeight = 0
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
            await anyio.to_thread.run_sync(_write_preview_workbook, workbook, source)
            await anyio.lowlevel.checkpoint()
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
                with anyio.CancelScope(shield=True):
                    await converter.aclose()
            output = source.with_suffix(".pdf")
            if returncode == 0 and output.stat().st_size <= _workbook_pdf_max_bytes:
                content = output.read_bytes()
                if content.startswith(b"%PDF-"):
                    return content
        except OSError:
            pass
    raise ApiError("WORKBOOK_PREVIEW_UNAVAILABLE", "报销单暂时无法预览，可以重试或下载原件", 503)
