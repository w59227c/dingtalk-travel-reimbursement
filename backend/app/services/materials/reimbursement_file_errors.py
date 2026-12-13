from typing import Literal

from app.core.exceptions import ApiError
from app.services.materials.reimbursement_staging import (
    InvalidStorageKey,
    ReimbursementStagingError,
    StagingIntegrityError,
    StagingLayoutError,
    StagingObjectNotFound,
)

AttachmentContext = Literal["draft", "locked", "submission"]


def attachment_read_error(
    error: ReimbursementStagingError | OSError, *, context: AttachmentContext,
) -> ApiError:
    """Only a missing original on an editable draft can be removed and reuploaded."""
    missing = isinstance(error, StagingObjectNotFound)
    if not missing and not isinstance(
        error, (InvalidStorageKey, StagingIntegrityError, StagingLayoutError)
    ):
        return ApiError(
            "REIMBURSEMENT_STAGING_UNAVAILABLE", "暂时无法读取本地附件，请稍后重试", 503,
        )

    code = "REIMBURSEMENT_DRAFT_FILE_CHANGED"
    if context == "submission":
        code = "REIMBURSEMENT_LOCAL_FILE_MISSING" if missing else "REIMBURSEMENT_LOCAL_FILE_CHANGED"
    if missing and context == "draft":
        return ApiError(code, "找不到附件原件，请先删除缺失的文件记录再上传", 409)
    message = "找不到已锁定的附件原件" if missing else "无法核验附件完整性"
    return ApiError(code, f"{message}，请联系管理员核对备份并恢复原件", 409)


def draft_not_ready_error(message: str) -> ApiError:
    return ApiError("REIMBURSEMENT_DRAFT_NOT_READY", message, 409)


def file_revision_conflict_error() -> ApiError:
    return ApiError(
        "REIMBURSEMENT_DRAFT_REVISION_CONFLICT",
        "报销内容已在其他操作中更新，请刷新后重试",
        409,
    )
