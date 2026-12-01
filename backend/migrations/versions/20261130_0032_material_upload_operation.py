"""Keep an upload operation identifier for exact readback after a lost response."""

import sqlalchemy as sa
from alembic import op
from alembic.script import ScriptDirectory

revision = "20261130_0032"
down_revision = "20261127_0031"
branch_labels = None
depends_on = None


def _begin() -> None:
    connection = op.get_bind()
    if not connection.connection.driver_connection.in_transaction:
        connection.exec_driver_sql("BEGIN IMMEDIATE")


def upgrade() -> None:
    _begin()
    op.add_column("reimbursement_draft_files", sa.Column("upload_operation_id", sa.String(32)))
    op.create_index(
        "uq_reimbursement_draft_files_upload_operation",
        "reimbursement_draft_files",
        ["draft_id", "upload_operation_id"],
        unique=True,
        sqlite_where=sa.text(
            "upload_operation_id IS NOT NULL AND (file_status != 'PURGED' OR sha256 IS NOT NULL)"
        ),
    )


def downgrade() -> None:
    _begin()
    context = op.get_context()
    scripts = ScriptDirectory.from_config(context.config)
    steps = tuple(scripts.iterate_revisions(
        revision, context.opts.get("destination_rev"), select_for_downgrade=True,
    ))
    # Resolve relative destinations before Alembic changes the current revision.
    context.opts["destination_rev"] = steps[-1].down_revision or "base"
    for step in steps:
        if step.revision == "20261125_0030":
            step.module._preflight_downgrade(starting_revision=revision)
            break
    op.drop_index(
        "uq_reimbursement_draft_files_upload_operation", table_name="reimbursement_draft_files"
    )
    op.drop_column("reimbursement_draft_files", "upload_operation_id")
