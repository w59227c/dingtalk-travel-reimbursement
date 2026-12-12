from __future__ import annotations

from typing import Any, Generic, Literal, TypeVar

from pydantic import BaseModel


class ApiProblem(BaseModel):
    code: str
    message: str


class ApiErrorEnvelope(BaseModel):
    success: Literal[False]
    error: ApiProblem
    requestId: str


ResponseData = TypeVar("ResponseData")


class ApiSuccess(BaseModel, Generic[ResponseData]):
    success: Literal[True]
    data: ResponseData


def json_responses(code: int, data: type, *errors: int) -> dict:
    return {code: {"model": ApiSuccess[data]}, **error_responses(*errors)}


def error_responses(*statuses: int) -> dict:
    return {status: {"model": ApiErrorEnvelope} for status in statuses}


def single_file_upload() -> dict:
    """Document the streaming parser without buffering the body in FastAPI."""
    return {"requestBody": {
        "required": True,
        "content": {"multipart/form-data": {"schema": {
            "type": "object",
            "required": ["files[]"],
            "properties": {"files[]": {"type": "string", "format": "binary"}},
            "additionalProperties": False,
        }}},
    }}


def binary_responses(*media_types: str) -> dict:
    return {
        200: {"content": {
            media_type: {"schema": {"type": "string", "format": "binary"}}
            for media_type in media_types
        }},
        **error_responses(401, 403, 404, 409),
    }


def success(data: Any) -> dict[str, Any]:
    return {"success": True, "data": data}
