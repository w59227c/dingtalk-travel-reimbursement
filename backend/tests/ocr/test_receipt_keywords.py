from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from sqlalchemy import delete, event, update

from app.domain.categories import ExpenseCategory
from app.models.receipt_keyword import ReceiptKeywordMapping
from app.ocr.parsers import ReceiptParserRegistry
from app.ocr.types import OcrLine, ParseContext
from app.services.materials.receipt_keywords import load_receipt_keyword_rules
from tests.conftest import mock_login


@pytest.mark.parametrize("reader", ["admin", "ocr"])
@pytest.mark.parametrize("write", ["update", "delete"])
def test_concurrent_welfare_change_keeps_one_consistent_keyword_snapshot(
    client_factory, reader, write,
):
    client = client_factory(auth_mock_enabled=True, auth_mock_user_id="bootstrap-admin")
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    path = "/api/admin/receipt-keywords"
    rule = {"keyword": "合成寄送", "categoryId": "employee_welfare", "welfareType": "express"}
    original = client.post(path, json=rule, headers=headers).json()["data"]
    engine = client.app.state.database_engine
    changed = False

    def change_after_select(_conn, _cursor, statement, *_args):
        nonlocal changed
        if (
            changed or not statement.startswith("SELECT")
            or "receipt_keyword_mappings" not in statement
        ):
            return
        # Commit on a second WAL connection after the reader took its snapshot.
        changed = True
        command = (
            delete(ReceiptKeywordMapping) if write == "delete"
            else update(ReceiptKeywordMapping).values(
                keyword="合成节礼", normalized_keyword="合成节礼", welfare_type="other",
            )
        )
        with engine.begin() as writer:
            writer.execute(command.where(ReceiptKeywordMapping.id == original["id"]))

    event.listen(engine, "after_cursor_execute", change_after_select)
    try:
        if reader == "admin":
            assert client.get(path).json()["data"] == [original]
        else:
            with client.app.state.database_session_factory() as database:
                rules = load_receipt_keyword_rules(database)
            assert [(item.keyword, item.welfare_type) for item in rules] == [
                ("合成寄送", "express"),
            ]
    finally:
        event.remove(engine, "after_cursor_execute", change_after_select)
    assert changed
    current = client.get(path).json()["data"]
    assert [(row["keyword"], row["welfareType"]) for row in current] == (
        [] if write == "delete" else [("合成节礼", "other")]
    )


def test_stale_keyword_edit_and_delete_cannot_change_a_reused_id(client_factory):
    client = client_factory(auth_mock_enabled=True, auth_mock_user_id="bootstrap-admin")
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    path = "/api/admin/receipt-keywords"
    first = {"keyword": "合成办公", "categoryId": "office"}
    original = client.post(path, headers=headers, json=first).json()["data"]
    url = f"{path}/{original['id']}"
    stale = {"expectedRevision": original["revision"]}
    assert client.delete(url, headers=headers, params=stale).status_code == 200
    other = client.post(
        path, headers=headers, json={"keyword": "合成文具", "categoryId": "office"},
    ).json()["data"]
    assert other["id"] == original["id"] and other["revision"] != original["revision"]
    for response in (
        client.put(url, headers=headers, params=stale, json=first),
        client.delete(url, headers=headers, params=stale),
    ):
        assert response.status_code == 409
        assert response.json()["error"]["code"] == "RECEIPT_KEYWORD_CHANGED"
    assert client.delete(url, headers=headers).status_code == 422
    assert client.get(path).json()["data"] == [other]
    current = {"expectedRevision": other["revision"]}
    changed = client.put(url, headers=headers, params=current, json=first)
    assert changed.status_code == 200
    assert client.delete(url, headers=headers, params=current).status_code == 409
    assert client.get(path).json()["data"] == [changed.json()["data"]]


def test_keyword_limit_is_atomic_for_two_admin_requests(client_factory):
    client = client_factory(auth_mock_enabled=True, auth_mock_user_id="bootstrap-admin")
    headers = {"X-CSRF-Token": mock_login(client)["csrfToken"]}
    path = "/api/admin/receipt-keywords"
    with client.app.state.database_session_factory() as database:
        database.add_all(
            ReceiptKeywordMapping(
                keyword=f"合成{i}", normalized_keyword=f"合成{i}", category_id="office",
            )
            for i in range(499)
        )
        database.commit()

    # Reproduce concurrent reads only when the count is outside a SQLite transaction.
    reads = Barrier(2, timeout=5)

    def after_read(conn, _cursor, statement, *_args):
        if (
            "count(" in statement and "receipt_keyword_mappings" in statement
            and not conn.connection.driver_connection.in_transaction
        ):
            reads.wait()

    start = Barrier(2, timeout=5)

    def add(keyword):
        start.wait()
        return client.post(
            path, headers=headers, json={"keyword": keyword, "categoryId": "office"},
        )

    engine = client.app.state.database_engine
    event.listen(engine, "after_cursor_execute", after_read)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(add, ("合成甲", "合成乙")))
    finally:
        event.remove(engine, "after_cursor_execute", after_read)
    assert sorted(response.status_code for response in responses) == [201, 409]
    rejected = next(response for response in responses if response.status_code == 409)
    assert rejected.json()["error"]["code"] == "RECEIPT_KEYWORD_LIMIT"
    assert len(client.get(path).json()["data"]) == 500


def test_receipt_keyword_crud_is_admin_only_and_validated(client_factory) -> None:
    user = client_factory(auth_mock_enabled=True)
    user_login = mock_login(user)
    assert user.get("/api/admin/receipt-keywords").status_code == 403
    assert (
        user.post(
            "/api/admin/receipt-keywords",
            json={"keyword": "文具", "categoryId": "office"},
            headers={"X-CSRF-Token": user_login["csrfToken"]},
        ).status_code
        == 403
    )

    admin = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="admin-1",
        admin_user_ids="admin-1",
    )
    csrf = mock_login(admin)["csrfToken"]
    created = admin.post(
        "/api/admin/receipt-keywords",
        json={"keyword": " 文具 ", "categoryId": "office"},
        headers={"X-CSRF-Token": csrf},
    )
    assert created.status_code == 201
    mapping = created.json()["data"]
    assert mapping == {
        "id": mapping["id"],
        "revision": mapping["revision"],
        "keyword": "文具",
        "categoryId": "office",
        "categoryName": "办公费",
    }
    assert admin.get("/api/admin/receipt-keywords").json()["data"] == [mapping]

    duplicate = admin.post(
        "/api/admin/receipt-keywords",
        json={"keyword": "  文具  ", "categoryId": "hospitality"},
        headers={"X-CSRF-Token": csrf},
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["error"]["code"] == "RECEIPT_KEYWORD_EXISTS"

    for invalid in (
        {"keyword": "水", "categoryId": "utilities"},
        {"keyword": "任意关键词", "categoryId": "subsidy"},
        {"keyword": "任意关键词", "categoryId": "other"},
        {"keyword": "任意关键词", "categoryId": "unknown"},
    ):
        assert (
            admin.post(
                "/api/admin/receipt-keywords",
                json=invalid,
                headers={"X-CSRF-Token": csrf},
            ).status_code
            == 422
        )

    updated = admin.put(
        f"/api/admin/receipt-keywords/{mapping['id']}",
        params={"expectedRevision": mapping["revision"]},
        json={"keyword": "办公用品", "categoryId": "office"},
        headers={"X-CSRF-Token": csrf},
    )
    assert updated.status_code == 200
    assert updated.json()["data"]["keyword"] == "办公用品"

    deleted = admin.delete(
        f"/api/admin/receipt-keywords/{mapping['id']}",
        params={"expectedRevision": updated.json()["data"]["revision"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert deleted.status_code == 200
    assert admin.get("/api/admin/receipt-keywords").json()["data"] == []


def test_seeded_keyword_can_be_edited_moved_and_deleted(client_factory) -> None:
    admin = client_factory(
        auth_mock_enabled=True,
        auth_mock_user_id="admin-1",
        admin_user_ids="admin-1",
    )
    csrf = mock_login(admin)["csrfToken"]
    with admin.app.state.database_session_factory() as database:
        mapping = ReceiptKeywordMapping(
            keyword="酒店",
            normalized_keyword="酒店",
            category_id="lodging",
        )
        database.add(mapping)
        database.commit()
        mapping_id = mapping.id

    listed = admin.get("/api/admin/receipt-keywords").json()["data"]
    assert listed == [
        {
            "id": mapping_id,
            "revision": listed[0]["revision"],
            "keyword": "酒店",
            "categoryId": "lodging",
            "categoryName": "住宿费",
        }
    ]

    updated = admin.put(
        f"/api/admin/receipt-keywords/{mapping_id}",
        params={"expectedRevision": listed[0]["revision"]},
        json={"keyword": "酒店住宿", "categoryId": "hospitality"},
        headers={"X-CSRF-Token": csrf},
    )
    assert updated.status_code == 200
    assert updated.json()["data"] == {
        **listed[0],
        "revision": updated.json()["data"]["revision"],
        "keyword": "酒店住宿",
        "categoryId": "hospitality",
        "categoryName": "招待费",
    }

    deleted = admin.delete(
        f"/api/admin/receipt-keywords/{mapping_id}",
        params={"expectedRevision": updated.json()["data"]["revision"]},
        headers={"X-CSRF-Token": csrf},
    )
    assert deleted.status_code == 200
    assert admin.get("/api/admin/receipt-keywords").json()["data"] == []


def test_transport_keyword_groups_are_editable_and_control_recognition(client_factory):
    admin = client_factory(auth_mock_enabled=True, auth_mock_user_id="bootstrap-admin")
    headers = {"X-CSRF-Token": mock_login(admin)["csrfToken"]}
    body = {"keyword": "示例出行", "categoryId": "local_transport", "transportType": "ride_hailing"}
    assert admin.post("/api/admin/receipt-keywords", json=body).status_code == 403
    created = admin.post("/api/admin/receipt-keywords", headers=headers, json=body)
    assert created.status_code == 201
    mapping = created.json()["data"]
    assert mapping["transportType"] == "ride_hailing"
    document = [
        OcrLine(value, 1)
        for value in ("电子发票 旅客运输服务", "销售方名称：示例出行公司", "价税合计 ¥20.00")
    ]
    params = {"expectedRevision": mapping["revision"]}
    url = f"/api/admin/receipt-keywords/{mapping['id']}"
    for transport_type, required in (("ride_hailing", True), ("taxi", False)):
        body["transportType"] = transport_type
        response = admin.put(
            url, headers=headers, params=params, json=body
        )
        assert response.status_code == 200
        params["expectedRevision"] = response.json()["data"]["revision"]
        with admin.app.state.database_session_factory() as database:
            rules = load_receipt_keyword_rules(database)
        parsed = ReceiptParserRegistry(keyword_rules=rules).parse(document, ParseContext(2026))
        assert parsed.category is ExpenseCategory.LOCAL_TRANSPORT
        assert parsed.transport_type == transport_type
        assert parsed.requires_itinerary is required
    body["transportType"] = "other"
    other = admin.put(url, headers=headers, params=params, json=body).json()["data"]
    assert other["transportType"] == "other"
    params["expectedRevision"] = other["revision"]
    with admin.app.state.database_session_factory() as database:
        rules = load_receipt_keyword_rules(database)
    parsed = ReceiptParserRegistry(keyword_rules=rules).parse(document, ParseContext(2026))
    assert parsed.category is ExpenseCategory.LOCAL_TRANSPORT
    assert parsed.transport_type is None and not parsed.requires_itinerary
    for invalid in ({**body, "transportType": "unknown"}, {**body, "categoryId": "office"}):
        assert (
            admin.put(
                url, headers=headers, params=params, json=invalid
            ).status_code
            == 422
        )
    body.pop("transportType")
    body["categoryId"] = "office"
    moved = admin.put(url, headers=headers, params=params, json=body)
    params["expectedRevision"] = moved.json()["data"]["revision"]
    assert moved.status_code == 200 and "transportType" not in moved.json()["data"]
    with admin.app.state.database_session_factory() as database:
        rules = load_receipt_keyword_rules(database)
    parsed = ReceiptParserRegistry(keyword_rules=rules).parse(document, ParseContext(2026))
    assert parsed.category is ExpenseCategory.OFFICE and not parsed.requires_itinerary
    assert (
        admin.delete(url, headers=headers, params=params).status_code
        == 200
    )
    with admin.app.state.database_session_factory() as database:
        assert load_receipt_keyword_rules(database) == ()


def test_welfare_express_and_other_keywords_can_be_managed_independently(client_factory):
    admin = client_factory(auth_mock_enabled=True, auth_mock_user_id="bootstrap-admin")
    headers = {"X-CSRF-Token": mock_login(admin)["csrfToken"]}
    path = "/api/admin/receipt-keywords"
    for keyword, group in (("示例寄递", "express"), ("示例员工礼盒", "other")):
        response = admin.post(
            path,
            headers=headers,
            json={
                "keyword": keyword,
                "categoryId": "employee_welfare",
                "welfareType": group,
            },
        )
        assert response.status_code == 201, response.text
        assert response.json()["data"]["welfareType"] == group
    with admin.app.state.database_session_factory() as database:
        parser = ReceiptParserRegistry(keyword_rules=load_receipt_keyword_rules(database))

    for words, group in (
        ("示例寄递", "express"),
        ("示例员工礼盒", "other"),
        ("示例寄递 示例员工礼盒", "express"),
    ):
        document = [
            OcrLine(value, 1) for value in ("电子发票", f"项目名称：{words}", "价税合计 ¥20.00")
        ]
        parsed = parser.parse(document, ParseContext(2026))
        assert parsed.category is ExpenseCategory.EMPLOYEE_WELFARE
        assert parsed.welfare_type == group
        assert "WELFARE_TYPE_NEEDS_CONFIRMATION" not in parsed.warnings
