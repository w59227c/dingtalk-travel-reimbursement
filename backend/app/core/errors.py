from __future__ import annotations

import logging
from collections.abc import Mapping

from fastapi import FastAPI, Request, status
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.core.exceptions import ApiError as ApiError
from app.core.request_id import request_id_for
from app.schemas.common import ApiErrorEnvelope

logger = logging.getLogger(__name__)


def internal_api_error() -> ApiError:
    return ApiError("INTERNAL_ERROR", "服务暂时不可用", status.HTTP_500_INTERNAL_SERVER_ERROR)


def error_body(code: str, message: str, request_id: str) -> dict[str, object]:
    return {
        "success": False,
        "error": {"code": code, "message": message},
        "requestId": request_id,
    }


def error_response(
    request: Request, code: str, message: str, status_code: int, *,
    headers: Mapping[str, str] | None = None,
) -> JSONResponse:
    request_id = request_id_for(request)
    request.state.diagnostic_error_code = code
    return JSONResponse(
        status_code=status_code,
        content=error_body(code, message, request_id),
        headers={**(headers or {}), "X-Request-ID": request_id},
    )


def install_error_handlers(app: FastAPI) -> None:
    generate_openapi = app.openapi

    def openapi() -> dict:
        schema = generate_openapi()
        models = schema.get("components", {}).get("schemas", {})
        if "HTTPValidationError" not in models:
            return schema
        error_schema = ApiErrorEnvelope.model_json_schema(
            ref_template="#/components/schemas/{model}"
        )
        models.update(error_schema.pop("$defs", {}))
        models["ApiErrorEnvelope"] = error_schema
        validation_ref = "#/components/schemas/HTTPValidationError"
        for path in schema["paths"].values():
            for operation in path.values():
                if not isinstance(operation, dict):
                    continue
                response = operation.get("responses", {}).get("422", {})
                content = response.get("content", {}).get("application/json", {})
                if content.get("schema", {}).get("$ref") == validation_ref:
                    content["schema"]["$ref"] = "#/components/schemas/ApiErrorEnvelope"
                    response["description"] = "请求参数不正确"
        models.pop("HTTPValidationError")
        models.pop("ValidationError", None)
        return schema

    app.openapi = openapi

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
        protocol_headers = {
            key: value for key, value in (exc.headers or {}).items()
            if key.lower() in {"allow", "www-authenticate", "retry-after"}
        }
        return error_response(request, code, message, exc.status_code, headers=protocol_headers)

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
