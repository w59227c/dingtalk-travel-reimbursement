"""Release malformed historical administrator bindings for audited readback recovery."""

from collections.abc import Sequence

from alembic import op
from alembic.script import ScriptDirectory

revision: str = "20261127_0031"
down_revision: str = "20261125_0030"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_GUARD = "trg_reimbursement_submissions_process_instance_immutable"


def upgrade() -> None:
    connection = op.get_bind()
    if not connection.connection.driver_connection.in_transaction:
        connection.exec_driver_sql("BEGIN IMMEDIATE")
    guard = connection.exec_driver_sql(
        "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?", (_GUARD,),
    ).scalar_one()
    connection.exec_driver_sql(f'DROP TRIGGER "{_GUARD}"')
    connection.exec_driver_sql("""
        UPDATE reimbursement_submissions AS submission
        SET process_instance_id = NULL,
            status = 'MANUAL_REVIEW',
            resume_status = NULL,
            status_version = status_version + 1,
            next_attempt_at = NULL,
            lease_owner = NULL,
            lease_token = NULL,
            lease_expires_at = NULL,
            last_error_code = 'OA_INSTANCE_ID_INVALID',
            last_error_message = '已保存的审批编号格式无效，请联系管理员核对后重新补录',
            updated_at = CURRENT_TIMESTAMP
        WHERE process_instance_id IS NOT NULL
          AND (
              status IN ('VERIFYING', 'MANUAL_REVIEW')
              OR (status = 'FAILED_RETRYABLE' AND resume_status = 'VERIFYING')
          )
          AND (
              length(trim(process_instance_id)) NOT BETWEEN 1 AND 128
              OR instr(process_instance_id, char(0)) > 0
              OR process_instance_id GLOB ('*[' || char(1) || '-' || char(31) || char(127) || ']*')
          )
          AND EXISTS (
              SELECT 1 FROM reimbursement_submission_recovery_audits AS audit
              WHERE audit.submission_id = submission.id
                AND audit.corp_id = submission.corp_id
                AND audit.action = 'ATTACH_INSTANCE'
                AND audit.process_instance_id = submission.process_instance_id
          )
          AND NOT EXISTS (
              SELECT 1 FROM reimbursement_uploads AS upload
              WHERE upload.submission_id = submission.id
                AND upload.upload_status IN ('LINKED', 'CLEANUP_PENDING', 'CLEANED')
          )
    """)
    connection.exec_driver_sql(guard)


def downgrade() -> None:
    # The schema is unchanged. Retain recovered task state and original audit evidence.
    # A multi-version downgrade must pass earlier guards before Alembic stamps 0030.
    context = op.get_context()
    scripts = ScriptDirectory.from_config(context.config)
    destination = context.opts.get("destination_rev")
    steps = scripts.iterate_revisions(revision, destination, select_for_downgrade=True)
    for step in steps:
        if step.revision == down_revision:
            step.module._preflight_downgrade(starting_revision=revision)
            break
