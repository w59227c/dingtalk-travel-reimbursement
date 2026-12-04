"""Permit a checked correction of an audited OA binding before attachment linkage."""

from alembic import op
from alembic.script import ScriptDirectory

revision = "20261203_0033"
down_revision = "20261130_0032"
branch_labels = None
depends_on = None

_TRIGGER = "trg_reimbursement_submissions_process_instance_immutable"
_CORRECTION = """
    AND NOT (
        OLD.status = 'MANUAL_REVIEW' AND NEW.status = 'VERIFYING'
        AND NEW.status_version = OLD.status_version + 1
        AND OLD.lease_token IS NULL AND NEW.lease_token IS NULL
        AND OLD.business_id IS NULL AND NEW.business_id IS NULL
        AND NEW.process_instance_id IS NOT NULL
        AND EXISTS (
            SELECT 1 FROM reimbursement_submission_recovery_audits AS prior
            WHERE prior.submission_id = OLD.id AND prior.corp_id = OLD.corp_id
              AND prior.action = 'ATTACH_INSTANCE'
              AND prior.process_instance_id = OLD.process_instance_id
              AND prior.status_version_before < OLD.status_version
        )
        AND EXISTS (
            SELECT 1 FROM reimbursement_submission_recovery_audits AS correction
            WHERE correction.submission_id = OLD.id AND correction.corp_id = OLD.corp_id
              AND correction.action = 'ATTACH_INSTANCE'
              AND correction.process_instance_id = NEW.process_instance_id
              AND correction.status_version_before = OLD.status_version
        )
        AND NOT EXISTS (
            SELECT 1 FROM reimbursement_uploads AS upload
            WHERE upload.submission_id = OLD.id
              AND upload.upload_status IN ('LINKED', 'CLEANUP_PENDING', 'CLEANED')
        )
    )
"""


def _replace_trigger(exception: str) -> None:
    connection = op.get_bind()
    if not connection.connection.driver_connection.in_transaction:
        connection.exec_driver_sql("BEGIN IMMEDIATE")
    connection.exec_driver_sql(f"DROP TRIGGER {_TRIGGER}")
    connection.exec_driver_sql(f"""
        CREATE TRIGGER {_TRIGGER}
        BEFORE UPDATE OF process_instance_id ON reimbursement_submissions
        WHEN OLD.process_instance_id IS NOT NULL
             AND NEW.process_instance_id IS NOT OLD.process_instance_id
             {exception}
        BEGIN
            SELECT RAISE(ABORT, 'process_instance_id is immutable once set');
        END
    """)


def upgrade() -> None:
    _replace_trigger(_CORRECTION)


def downgrade() -> None:
    context = op.get_context()
    scripts = ScriptDirectory.from_config(context.config)
    steps = tuple(scripts.iterate_revisions(
        revision, context.opts.get("destination_rev"), select_for_downgrade=True,
    ))
    context.opts["destination_rev"] = steps[-1].down_revision or "base"
    for step in steps:
        if step.revision == "20261125_0030":
            step.module._preflight_downgrade(starting_revision=revision)
            break
    _replace_trigger("")
