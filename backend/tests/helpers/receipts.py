"""Generate small synthetic PDF and image attachments in memory."""

from __future__ import annotations

import io

from PIL import Image
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject


def pdf_bytes(*labels: str) -> bytes:
    writer = PdfWriter()
    for label in labels:
        page = writer.add_blank_page(width=500, height=300)
        page[NameObject("/Resources")] = DictionaryObject(
            {
                NameObject("/Font"): DictionaryObject(
                    {
                        NameObject("/F1"): DictionaryObject(
                            {
                                NameObject("/Type"): NameObject("/Font"),
                                NameObject("/Subtype"): NameObject("/Type1"),
                                NameObject("/BaseFont"): NameObject("/Helvetica"),
                            }
                        ),
                    }
                ),
            }
        )
        stream = DecodedStreamObject()
        stream.set_data(f"BT /F1 18 Tf 20 150 Td ({label}) Tj ET".encode())
        page[NameObject("/Contents")] = writer._add_object(stream)
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue()


def image_bytes(
    *,
    size: tuple[int, int] = (200, 500),
    mode: str = "RGB",
    image_format: str = "PNG",
    color: str | tuple[int, int, int] = "white",
) -> bytes:
    image = Image.new(mode, size, color)
    output = io.BytesIO()
    image.save(output, format=image_format)
    return output.getvalue()


def upload_image_bytes(
    image_format: str = "PNG",
    color: str | tuple[int, int, int] = "white",
) -> bytes:
    return image_bytes(size=(40, 20), image_format=image_format, color=color)


def named_image_bytes(name: str) -> bytes:
    """Use deterministic pixels so retrying the same upload reproduces its bytes."""
    name_seed = sum(name.encode("utf-8")) % 256
    return upload_image_bytes(
        color=(name_seed, (name_seed * 3) % 256, (name_seed * 7) % 256),
    )
