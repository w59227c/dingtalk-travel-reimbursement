from __future__ import annotations

import re

from app.schemas.common import ApiErrorEnvelope, ApiSuccess
from app.schemas.responses import AuthSessionData, DraftData, DraftFileMutationData
from app.services.excel_generator import XLSX_MEDIA_TYPE
from tests.helpers.materials import upload_file
from tests.paths import REPOSITORY_ROOT
from tests.reimbursement.test_reimbursement_workspaces import setup


def test_api_reference_lists_each_openapi_operation(client_factory):
    reference = (REPOSITORY_ROOT / "docs/API_REFERENCE.md").read_text()
    system_api = reference.split("## 本系统 API", 1)[1].split("\n## ", 1)[0]

    def route(path):
        return re.sub(r"\{[^}]+\}", "{}", path.partition("?")[0])

    documented = {
        (method, route(path))
        for methods, path in re.findall(r"^\| `([A-Z/]+) (/api/[^`]+)`", system_api, re.M)
        for method in methods.split("/")
    }
    schema = client_factory().app.openapi()
    operations = {
        (method.upper(), route(path))
        for path, methods in schema["paths"].items()
        for method in methods
        if method in {"get", "post", "put", "delete", "patch"}
    }
    assert operations == documented


def test_openapi_describes_reimbursement_responses_and_protocol_metadata(client_factory):
    client, csrf, draft = setup(client_factory)
    root = "/api/reimbursements/drafts"
    path = f"{root}/{draft['id']}"
    description = client.get("/api/openapi.json")
    assert description.status_code == 200
    spec = description.json()
    paths = spec["paths"]

    def json_schema(path, method, status):
        response = paths[path][method]["responses"][str(status)]
        return response["content"]["application/json"]["schema"]

    for url in (f"{root}/{{draft_id}}/files", "/api/admin/receipts/diagnose"):
        body = paths[url]["post"]["requestBody"]
        assert body["required"]
        multipart = body["content"]["multipart/form-data"]["schema"]
        assert multipart["required"] == ["files[]"]
        assert multipart["properties"]["files[]"] == {"type": "string", "format": "binary"}
        assert multipart["additionalProperties"] is False
    sync = "/api/admin/directory/departments/sync"
    assert json_schema(sync, "post", 202) == json_schema(sync, "post", 200)

    models = spec["components"]["schemas"]
    assert "HTTPValidationError" not in models
    for url, method, status, fields in (
        (root, "post", 201, {"id", "revision", "input", "totals"}),
        ("/api/auth/dingtalk", "post", 200, {"user", "csrfToken", "isAdmin"}),
        (f"{root}/{{draft_id}}/files", "post", 201, {"draftId", "revision", "file"}),
        (
            "/api/oa/reimbursements/{draft_id}/submit", "post", 202,
            {"draftId", "submissionId", "status"},
        ),
    ):
        envelope = models[json_schema(url, method, status)["$ref"].split("/")[-1]]
        assert envelope["properties"]["success"]["const"] is True
        data = models[envelope["properties"]["data"]["$ref"].split("/")[-1]]
        assert fields <= set(data["required"])

    for url, method, status in (
        ("/api/auth/dingtalk", "post", 422),
        (root, "post", 422),
        (f"{root}/{{draft_id}}", "put", 409),
        ("/api/me", "get", 401),
    ):
        assert json_schema(url, method, status)["$ref"] == "#/components/schemas/ApiErrorEnvelope"

    session = client.get("/api/me")
    assert session.status_code == 200
    ApiSuccess[AuthSessionData].model_validate(session.json())
    saved_draft = client.get(path)
    assert saved_draft.status_code == 200
    assert ApiSuccess[DraftData].model_validate(saved_draft.json()).data["id"] == draft["id"]
    uploaded = upload_file(client, csrf["X-CSRF-Token"], draft["id"], revision=draft["revision"])
    assert uploaded.status_code == 201, uploaded.text
    material = ApiSuccess[DraftFileMutationData].model_validate(uploaded.json()).data
    file_path = f"{path}/files/{material['file']['id']}/content"
    binary = client.get(file_path)
    assert binary.status_code == 200 and binary.headers["Content-Type"] == "image/png"
    previews = (
        (f"{root}/{{draft_id}}/files/{{file_id}}/content", "get", "image/png"),
        (
            f"{root}/{{draft_id}}/files/{{file_id}}/preview/pages/{{page_number}}",
            "get", "image/png",
        ),
        (f"{root}/{{draft_id}}/excel-preview", "post", XLSX_MEDIA_TYPE),
        (f"{root}/{{draft_id}}/excel-preview/native", "get", XLSX_MEDIA_TYPE),
    )
    for url, method, media in previews:
        content = paths[url][method]["responses"]["200"]["content"]
        assert "application/json" not in content
        assert content[media]["schema"] == {"type": "string", "format": "binary"}

    invalid = client.post("/api/auth/dingtalk", json={})
    assert invalid.status_code == 422
    assert ApiErrorEnvelope.model_validate(invalid.json()).error.code == "VALIDATION_ERROR"
    stale = client.put(
        path, headers=csrf, json={"expectedRevision": draft["revision"], "input": {"items": []}},
    )
    assert stale.status_code == 409
    conflict = ApiErrorEnvelope.model_validate(stale.json())
    assert conflict.error.code == "REIMBURSEMENT_DRAFT_REVISION_CONFLICT"
    wrong_method = client.post("/api/health")
    assert wrong_method.status_code == 405
    assert "GET" in wrong_method.headers["Allow"]
    error = ApiErrorEnvelope.model_validate(wrong_method.json())
    assert error.requestId == wrong_method.headers["X-Request-ID"]
