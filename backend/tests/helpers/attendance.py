"""Public-format notices and calendar setup for attendance and reimbursement tests."""

from app.services.calendar.attendance_calendar import NoticeApply, apply_notice, preview_notice
from tests.conftest import mock_login

NOTICE = """国务院办公厅关于2026年部分节假日安排的通知
一、元旦：1月1日（星期四）至3日（星期六）放假调休，共3天。1月4日（星期日）上班。
二、春节：2月15日（农历腊月二十八、星期日）至23日（星期一）放假调休，共9天。2月14日（星期六）、2月28日（星期六）上班。
三、清明节：4月4日至6日放假，共3天。
四、劳动节：5月1日至5日放假调休，共5天。5月9日上班。
五、端午节：6月19日至21日放假，共3天。
六、中秋节：9月25日至27日放假，共3天。
七、国庆节：10月1日至7日放假调休，共7天。9月20日、10月10日上班。
节假日期间，各地区、各部门要妥善安排好值班和安全工作。
国务院办公厅 2025年11月4日
"""
NOTICE_2025 = """国务院办公厅关于2025年部分节假日安排的通知
自2025年1月1日起，春节、劳动节各增加1天。
一、元旦：1月1日放假1天，不调休。
二、春节：1月28日至2月4日放假调休，共8天。1月26日、2月8日上班。
三、清明节：4月4日至6日放假，共3天。
四、劳动节：5月1日至5日放假调休，共5天。4月27日上班。
五、端午节：5月31日至6月2日放假，共3天。
六、国庆节、中秋节：10月1日至8日放假调休，共8天。9月28日、10月11日上班。
"""
# Synthetic arrangements exercising the historical cross-year grammar.
CROSS_NOTICE = NOTICE_2025.replace("2025", "2019").replace(
    "1月1日放假1天，不调休。", "2018年12月30日至2019年1月1日放假调休，共3天。2018年12月29日上班。"
)


def admin(client_factory):
    client = client_factory(auth_mock_enabled=True, admin_user_ids="mock-user")
    return client, {"X-CSRF-Token": mock_login(client)["csrfToken"]}


def preview(client, headers, text=NOTICE):
    return client.post(
        "/api/admin/attendance-calendars/parse", json={"text": text}, headers=headers
    )


def save(client, headers, text=NOTICE, plan=None):
    plan = plan or preview(client, headers, text).json()["data"]
    return client.post(
        "/api/admin/attendance-calendars/apply",
        json={
            "text": text,
            "previewDigest": plan["previewDigest"],
            "expectedRevisions": plan["expectedRevisions"],
        },
        headers=headers,
    )


def items(client):
    return client.get("/api/admin/attendance-calendars").json()["data"]["items"]


def install_calendar(client):
    with client.app.state.database_session_factory() as database:
        plan = preview_notice(database, NOTICE)
        apply_notice(
            database,
            NoticeApply(
                text=NOTICE,
                previewDigest=plan["previewDigest"],
                expectedRevisions=plan["expectedRevisions"],
            ),
        )
