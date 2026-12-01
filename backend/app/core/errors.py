from __future__ import annotations

import logging

from fastapi import FastAPI, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.core.exceptions import ApiError as ApiError
from app.core.request_id import request_id_for

logger = logging.getLogger(__name__)


def internal_api_error() -> ApiError:
    return ApiError("INTERNAL_ERROR", "服务暂时不可用", status.HTTP_500_INTERNAL_SERVER_ERROR)


def error_body(code: str, message: str, request_id: str) -> dict[str, object]:
    return {
        "success": False,
        "error": {"code": code, "message": message},
        "requestId": request_id,
    }


def error_response(request: Request, code: str, message: str, status_code: int) -> JSONResponse:
    request_id = request_id_for(request)
    request.state.diagnostic_error_code = code
    return JSONResponse(
        status_code=status_code,
        content=error_body(code, message, request_id),
        headers={"X-Request-ID": request_id},
    )


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(ApiError)
    async def handle_api_error(request: Request, exc: ApiError) -> JSONResponse:
        upstream_code = getattr(exc, "upstream_code", None)
        upstream_subcode = getattr(exc, "upstream_subcode", None)
        upstream_request_id = getattr(exc, "upstream_request_id", None)
        failure_kind = getattr(exc, "failure_kind", None)
        if upstream_code or upstream_subcode or upstream_request_id or failure_kind:
            # Shared in-flight reads can return one upstream failure to multiple
            # waiting requests. Correlate the failure to each caller's number.
            logger.warning("DingTalk error returned to caller", extra={
                "request_id": request_id_for(request),
                "error_code": exc.code,
                "upstream_error_code": upstream_code,
                "upstream_subcode": upstream_subcode,
                "upstream_http_status": getattr(exc, "http_status", None),
                "upstream_request_id": upstream_request_id,
                "failure_kind": failure_kind,
            })
            request.state.diagnostic_upstream = {
                "upstreamErrorCode": upstream_code,
                "upstreamSubcode": upstream_subcode,
                "upstreamRequestId": upstream_request_id,
                "failureKind": failure_kind,
            }
        return error_response(request, exc.code, exc.message, exc.status_code)

    @app.exception_handler(StarletteHTTPException)
    async def handle_http_error(request: Request, exc: StarletteHTTPException) -> JSONResponse:
        code = "NOT_FOUND" if exc.status_code == status.HTTP_404_NOT_FOUND else "HTTP_ERROR"
        message = "请求的资源不存在" if exc.status_code == status.HTTP_404_NOT_FOUND else "请求失败"
        return error_response(request, code, message, exc.status_code)

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(
        request: Request, _exc: RequestValidationError
    ) -> JSONResponse:
        return error_response(
            request,
            "VALIDATION_ERROR",
            "请求参数不正确",
            status.HTTP_422_UNPROCESSABLE_CONTENT,
        )

    @app.exception_handler(Exception)
    async def handle_unexpected_error(request: Request, exc: Exception) -> JSONResponse:
        request_id = request_id_for(request)
        error = internal_api_error()
        logger.error(
            "Unexpected request error",
            extra={
                "exception_type": type(exc).__name__,
                "request_id": request_id,
                "error_code": error.code,
            },
        )
        return error_response(request, error.code, error.message, error.status_code)
