"""Build synthetic drafts and upload individual test materials through the API."""

from __future__ import annotations

import json
from datetime import timedelta

from app.models.reimbursement import ReimbursementDraft, utc_now
from tests.helpers.receipts import named_image_bytes


def material_draft_input(*, amount: str = "44.89") -> dict[str, object]:
    return {
        "ocrDispositionVersion": 1,
        "companyValue": "北京",
        "budgetCodeValue": "DEMO-001",
        "project": {"mode": "manual", "text": "P-001 示例项目"},
        "trip": {
            "tripType": "business",
            "startDate": "2026-09-01",
            "startTime": "09:00",
            "endDate": "2026-09-02",
            "endTime": "18:00",
        },
        "items": [
            {
                "category": "other",
                "date": "2026-09-01",
                "displayDate": "2026-09-01",
                "description": "打车费",
                "amount": amount,
                "receiptCount": 1,
            }
        ],
        "dismissedOcrFileIds": [],
    }


def insert_draft(
    client,
    *,
    revision: int = 1,
    amount: str = "44.89",
    legacy_subsidy: bool = False,
    owner_user_id: str = "mock-user",
    operator_user_id: str | None = None,
    department_id: str = "100",
    department_name: str = "测试部门",
) -> str:
    data = material_draft_input(amount=amount)
    if not legacy_subsidy:
        data.pop("trip")
    with client.app.state.database_session_factory() as database:
        draft = ReimbursementDraft(
            corp_id="corp-fixed",
            owner_user_id=owner_user_id,
            operator_user_id=operator_user_id,
            status="DRAFT",
            revision=revision,
            department_id=department_id,
            department_name=department_name,
            template_process_code="PROC-REIMBURSEMENT",
            template_config_version=1,
            schema_fingerprint="a" * 64,
            input_json=json.dumps(
                data,
                ensure_ascii=False,
                separators=(",", ":"),
                sort_keys=True,
            ),
            related_instance_ids_json="[]",
            expires_at=utc_now() + timedelta(days=1),
        )
        database.add(draft)
        database.commit()
        return draft.id


def upload_file(
    client,
    csrf: str,
    draft_id: str,
    *,
    revision: int,
    name: str = "receipt.png",
    content: bytes | None = None,
    content_type: str = "application/octet-stream",
    role: str = "EXPENSE_SOURCE",
    attachment_kind: str = "other",
    reimbursement_context: str | None = None,
    upload_operation_id: str | None = None,
    auto_classify: bool = False,
):
    if content is None:
        content = named_image_bytes(name)
    return client.post(
        f"/api/reimbursements/drafts/{draft_id}/files",
        params={
            "expectedRevision": revision,
            "role": role,
            "attachmentKind": attachment_kind,
            **({"autoClassify": True} if auto_classify else {}),
            **({"uploadOperationId": upload_operation_id} if upload_operation_id else {}),
        },
        headers={
            "X-CSRF-Token": csrf,
            **(
                {"X-Reimbursement-Context": reimbursement_context}
                if reimbursement_context is not None
                else {}
            ),
        },
        files=[("files[]", (name, content, content_type))],
    )
