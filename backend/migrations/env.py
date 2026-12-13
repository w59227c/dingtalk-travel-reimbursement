from __future__ import annotations

from logging.config import fileConfig

from alembic import context
from alembic.script.revision import RevisionError
from sqlalchemy import Connection, engine_from_config, event, pool

from app.core.config import get_settings
from app.database.base import Base
from app.models import OaTemplateProfile, Setting, UserSession  # noqa: F401

config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name)

# Alembic passes options through ConfigParser before handing the URI to SQLite.
config.set_main_option("sqlalchemy.url", get_settings().database_url.replace("%", "%%"))
target_metadata = Base.metadata


def run_migrations_offline() -> None:
    context.configure(
        url=config.get_main_option("sqlalchemy.url"),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        compare_type=True,
    )
    with context.begin_transaction():
        context.run_migrations()


def _begin_sqlite_revision(connection: Connection) -> None:
    # sqlite3 legacy mode does not begin a transaction for DDL. Start one
    # before even the first CREATE/ALTER so it rolls back with the version stamp.
    if not connection.connection.driver_connection.in_transaction:
        connection.exec_driver_sql("BEGIN IMMEDIATE")


def _check_downgrade_path() -> None:
    # Revision 0020 always refuses its downgrade. Resolve even relative targets
    # before earlier steps can commit destructive changes (e.g. dropping upload IDs).
    migration = context.get_context()
    target = migration.opts.get("destination_rev")
    if not isinstance(target, str) or not (heads := migration.get_current_heads()):
        return
    try:
        steps = migration.script.iterate_revisions(heads, target, select_for_downgrade=True)
        if any(step.revision == "20261020_0020" for step in steps):
            raise RuntimeError(
                "Cannot downgrade: transport keyword groups contain editable business settings"
            )
    except RevisionError:
        # Upgrade destinations are not downgrade paths. Alembic itself still
        # validates the requested operation and reports any invalid revisions.
        return


def run_migrations_online() -> None:
    connectable = engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )
    if connectable.dialect.name == "sqlite":
        event.listen(connectable, "begin", _begin_sqlite_revision)
    with connectable.connect() as connection:
        context.configure(
            connection=connection,
            target_metadata=target_metadata,
            compare_type=True,
            transactional_ddl=True,
            transaction_per_migration=True,
        )
        _check_downgrade_path()
        with context.begin_transaction():
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
