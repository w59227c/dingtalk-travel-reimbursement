"""Generate small synthetic PDF and image attachments in memory."""

from __future__ import annotations

import io

from PIL import Image
from pypdf import PdfWriter
from pypdf.generic import (
    ArrayObject,
    DecodedStreamObject,
    DictionaryObject,
    NameObject,
    NumberObject,
    TextStringObject,
)


def pdf_bytes(*labels: str, unembedded_invoice_font: bool = False) -> bytes:
    writer = PdfWriter()
    for index, label in enumerate(labels):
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
        content = f"BT /F1 18 Tf 20 150 Td ({label}) Tj ET"
        if unembedded_invoice_font and index == 0:
            font_name = NameObject("/STSong-Light")
            descriptor = DictionaryObject({
                NameObject("/Type"): NameObject("/FontDescriptor"),
                NameObject("/FontName"): font_name,
            })
            cid_font = DictionaryObject({
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/CIDFontType0"),
                NameObject("/BaseFont"): font_name,
                NameObject("/CIDSystemInfo"): DictionaryObject({
                    NameObject("/Registry"): TextStringObject("Adobe"),
                    NameObject("/Ordering"): TextStringObject("GB1"),
                    NameObject("/Supplement"): NumberObject(4),
                }),
                NameObject("/FontDescriptor"): writer._add_object(descriptor),
            })
            invoice_font = DictionaryObject({
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type0"),
                NameObject("/BaseFont"): NameObject("/STSong-Light-UniGB-UCS2-H"),
                NameObject("/Encoding"): NameObject("/UniGB-UCS2-H"),
                NameObject("/DescendantFonts"): ArrayObject([writer._add_object(cid_font)]),
            })
            page["/Resources"]["/Font"][NameObject("/F2")] = writer._add_object(invoice_font)
            amount = "合成金额 123.45 元".encode("utf-16-be").hex()
            content += f"\nBT /F2 24 Tf 20 220 Td <{amount}> Tj ET"
        stream.set_data(content.encode())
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
