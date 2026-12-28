from datetime import UTC, datetime
from zoneinfo import ZoneInfo

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.errors import ApiError
from app.models.reimbursement import (
    ReimbursementDraft,
    ReimbursementKind,
    ReimbursementSubmission,
    ReimbursementSubmissionStatus,
)


def monthly_reimbursement_statistics(
    database: Session, corp_id: str, month: str,
) -> dict[str, object]:
    try:
        start = datetime.fromisoformat(f"{month}-01").replace(tzinfo=ZoneInfo("Asia/Shanghai"))
        end = start.replace(year=start.year + 1, month=1) if start.month == 12 else (
            start.replace(month=start.month + 1)
        )
        start = start.astimezone(UTC).replace(tzinfo=None)
        end = end.astimezone(UTC).replace(tzinfo=None)
    except (ValueError, OverflowError):
        raise ApiError("INVALID_STATISTICS_MONTH", "请选择有效的统计月份", 422) from None

    submission = ReimbursementSubmission
    travel = ReimbursementDraft.kind == ReimbursementKind.TRAVEL.value
    general = ReimbursementDraft.kind == ReimbursementKind.GENERAL.value
    # A beneficiary can appear in both kinds. Count people across the full month separately.
    people = func.count(submission.originator_user_id.distinct())
    row = database.execute(
        select(
            people.label("people"),
            func.count().label("total"),
            people.filter(travel).label("travel_people"),
            func.count().filter(travel).label("travel_count"),
            people.filter(general).label("general_people"),
            func.count().filter(general).label("general_count"),
        )
        .join(ReimbursementDraft, ReimbursementDraft.id == submission.draft_id)
        .where(
            submission.corp_id == corp_id,
            submission.status == ReimbursementSubmissionStatus.SUBMITTED.value,
            submission.submitted_at >= start,
            submission.submitted_at < end,
        )
    ).one()
    return {
        "month": month,
        "travel": {"people": row.travel_people, "count": row.travel_count},
        "general": {"people": row.general_people, "count": row.general_count},
        "total": {"people": row.people, "count": row.total},
    }
