from __future__ import annotations

import io
import math
from collections.abc import Iterable
from dataclasses import dataclass
from typing import TYPE_CHECKING

from PIL import Image, ImageOps
from pypdf import PdfReader, PdfWriter, Transformation

from app.core.exceptions import ApiError
from app.ocr.worker_limits import apply_worker_limits
from app.services.materials.reimbursement_file_errors import (
    AttachmentContext,
    attachment_read_error,
)
from app.services.materials.reimbursement_staging import (
    ReimbursementStaging,
    ReimbursementStagingError,
)

if TYPE_CHECKING:
    from app.services.oa.oa_reimbursement_payload import SnapshotOriginalFile

_A4 = (595.2756, 841.8898)
_MARGIN = 18.0
_MAX_BUNDLE_PAGES = 500


@dataclass(frozen=True, slots=True)
class ReceiptBundleSource:
    file_name: str
    file_type: str
    content: bytes


@dataclass(frozen=True, slots=True, kw_only=True)
class ReceiptBundleEntry:
    file_name: str
    file_type: str
    storage_key: str
    size_bytes: int
    sha256: str

    @classmethod
    def from_snapshot(cls, source: SnapshotOriginalFile) -> ReceiptBundleEntry:
        return cls(
            file_name=source.file_name,
            file_type=source.file_type,
            storage_key=source.storage_key,
            size_bytes=source.size_bytes,
            sha256=source.sha256,
        )


BUNDLE_TIMEOUT_SECONDS = 25


def render_receipt_bundle(
    manifest: list[ReceiptBundleEntry],
    staging: ReimbursementStaging,
    worker_limits: dict[str, int],
    context: AttachmentContext = "submission",
) -> bytes | tuple[str, str, int]:
    """Verify every staged source in the isolated preview or submission worker."""

    def sources():
        for entry in manifest:
            content = staging.read_bytes(
                entry.storage_key, expected_size=entry.size_bytes, expected_sha256=entry.sha256
            )
            yield ReceiptBundleSource(entry.file_name, entry.file_type, content)

    try:
        apply_worker_limits(worker_limits)
        return generate_receipt_bundle(sources(), max_bytes=staging.max_object_bytes)
    except (ReimbursementStagingError, OSError) as exc:
        error = attachment_read_error(exc, context=context)
        return error.code, error.message, error.status_code
    except ApiError as exc:
        return exc.code, exc.message, exc.status_code


class _BundleOutput(io.BytesIO):
    def __init__(self, max_bytes: int) -> None:
        super().__init__()
        self._max_bytes = max_bytes

    def write(self, data: bytes, /) -> int:
        if self.tell() + len(data) > self._max_bytes:
            raise ApiError(
                "REIMBURSEMENT_BUNDLE_TOO_LARGE",
                "票据汇总 PDF 超过附件大小限制，请压缩上传图片后重试",
                413,
            )
        return super().write(data)


def generate_receipt_bundle(sources: Iterable[ReceiptBundleSource], *, max_bytes: int) -> bytes:
    """Merge ordered evidence once, preserving PDF vectors and whole image bounds.

    Source ordering is decided from the immutable reimbursement snapshot. That
    snapshot includes each uploaded file ID once even when multiple rows refer
    to it. Distinct uploaded files are retained even if their bytes match.
    Page content is never rebuilt from OCR text.
    """

    writer = PdfWriter()
    try:
        for source in sources:
            try:
                if source.file_type.lower().removeprefix(".") == "pdf":
                    reader = PdfReader(io.BytesIO(source.content), strict=True)
                    if reader.is_encrypted or not reader.pages:
                        raise ValueError("encrypted or empty PDF")
                    if len(writer.pages) + len(reader.pages) > _MAX_BUNDLE_PAGES:
                        raise _too_many_pages()
                    for page in reader.pages:
                        dimensions = (float(page.mediabox.width), float(page.mediabox.height))
                        if any(not math.isfinite(value) or value <= 0 for value in dimensions):
                            raise ValueError("invalid PDF page dimensions")
                        # Preserve content streams, page dimensions and rotation. This
                        # also retains stamps/QR codes without rendering to an image.
                        writer.add_page(page)
                elif source.file_type.lower().removeprefix(".") in {"png", "jpg", "jpeg"}:
                    if len(writer.pages) >= _MAX_BUNDLE_PAGES:
                        raise _too_many_pages()
                    _append_image(writer, source.content)
                else:
                    raise ValueError("unsupported source format")
            except (ApiError, MemoryError):
                raise
            except Exception as exc:
                raise ApiError(
                    "REIMBURSEMENT_BUNDLE_SOURCE_INVALID",
                    f"附件“{source.file_name}”无法合并为 PDF，请重新上传",
                    422,
                ) from exc
        if not writer.pages:
            raise ApiError("REIMBURSEMENT_BUNDLE_EMPTY", "请先上传票据或证明材料", 422)
        output = _BundleOutput(max_bytes)
        writer.write(output)
        return output.getvalue()
    except MemoryError as exc:
        raise ApiError(
            "REIMBURSEMENT_BUNDLE_RESOURCE_LIMIT",
            "票据汇总超过处理资源限制，请压缩较大的材料后重试",
            422,
        ) from exc
    finally:
        writer.close()


def _append_image(writer: PdfWriter, content: bytes) -> None:
    with Image.open(io.BytesIO(content)) as original:
        ImageOps.exif_transpose(original, in_place=True)
        if original.mode in {"RGBA", "LA"} or "transparency" in original.info:
            rgba = original if original.mode == "RGBA" else original.convert("RGBA")
            image = Image.new("RGB", rgba.size, "white")
            image.paste(rgba, mask=rgba)
        else:
            image = original if original.mode == "RGB" else original.convert("RGB")
        image_pdf = io.BytesIO()
        image.save(image_pdf, format="PDF", resolution=144.0, quality=95, subsampling=0)
        reader = PdfReader(io.BytesIO(image_pdf.getvalue()))
        source = reader.pages[0]
        width, height = _A4 if image.height >= image.width else tuple(reversed(_A4))
        scale = min(
            (width - 2 * _MARGIN) / float(source.mediabox.width),
            (height - 2 * _MARGIN) / float(source.mediabox.height),
        )
        x = (width - float(source.mediabox.width) * scale) / 2
        y = (height - float(source.mediabox.height) * scale) / 2
        target = writer.add_blank_page(width=width, height=height)
        target.merge_transformed_page(source, Transformation().scale(scale).translate(x, y))


def _too_many_pages() -> ApiError:
    return ApiError(
        "REIMBURSEMENT_BUNDLE_TOO_MANY_PAGES",
        f"票据汇总最多支持 {_MAX_BUNDLE_PAGES} 页，请减少附件页数",
        422,
    )
