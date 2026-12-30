"""Bound a whole material operation inside the 360s client and proxy windows."""

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Literal

from app.core.config import MATERIAL_PROCESSING_SECONDS as PROCESSING_SECONDS
from app.core.errors import ApiError


@asynccontextmanager
async def material_deadline(
    operation: Literal["upload", "ocr", "diagnosis"],
) -> AsyncIterator[None]:
    # Leave room to settle durable state, clean temporary files and send the response.
    deadline = asyncio.timeout(PROCESSING_SECONDS)
    try:
        async with deadline:
            yield
    except TimeoutError:
        if not deadline.expired():
            raise
        if operation == "upload":
            raise ApiError(
                "UPLOAD_PROCESSING_TIMEOUT", "上传处理超时，请核对材料列表后重试", 504
            ) from None
        message = "票据诊断超时，请稍后重试" if operation == "diagnosis" else "票据识别超时，请重试"
        raise ApiError("OCR_TIMEOUT", message, 504) from None
