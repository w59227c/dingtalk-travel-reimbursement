from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import Engine, event

from app.core.config import get_settings
from app.database.session import create_database_engine, create_session_factory
from app.models.reimbursement import ReimbursementDraft, ReimbursementDraftFile, utc_now
from app.services.readiness import _database_ready


class InterruptedMigration(Exception):
    pass


def _interrupt_version_write(_connection, _cursor, sql, _parameters, _context, _many):
    if sql.startswith(("INSERT INTO alembic_version", "UPDATE alembic_version")):
        raise InterruptedMigration


def _schema(engine: Engine):
    with engine.connect() as connection:
        return connection.exec_driver_sql(
            "SELECT name, sql FROM sqlite_master WHERE tbl_name <> 'alembic_version' "
            "ORDER BY name"
        ).all()


def test_migrations_open_the_configured_escaped_sqlite_uri(tmp_path, monkeypatch):
    database = tmp_path / "synthetic app.db"
    database_url = f"sqlite:///{database.as_uri()}?uri=true"
    monkeypatch.setenv("DATABASE_URL", database_url)
    get_settings.cache_clear()
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "migrations"))
    engine = create_database_engine(database_url)
    try:
        command.upgrade(config, "head")
        assert database.is_file()
        assert _database_ready(engine)
    finally:
        engine.dispose()
        get_settings.cache_clear()


def test_unreachable_downgrade_preserves_schema_and_upload_operation(settings_factory, monkeypatch):
    settings = settings_factory()
    monkeypatch.setenv("DATABASE_URL", settings.database_url)
    get_settings.cache_clear()
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "migrations"))
    engine = create_database_engine(settings.database_url)
    factory = create_session_factory(engine)
    try:
        command.upgrade(config, "head")
        with factory.begin() as session:
            draft = ReimbursementDraft(
                corp_id="synthetic-corp", owner_user_id="synthetic-user", department_id="1",
                department_name="合成部门", template_process_code="SYNTHETIC",
                template_config_version=1, schema_fingerprint="b" * 64, expires_at=utc_now(),
            )
            session.add(draft)
            session.flush()
            session.add(ReimbursementDraftFile(
                draft_id=draft.id, sort_order=0, processing_role="ATTACHMENT_ONLY",
                file_status="ACTIVE", upload_operation_id="a" * 32, storage_key="synthetic.png",
                reserved_bytes=30, original_name="synthetic.png", extension=".png",
                media_type="image/png", size_bytes=30, sha256="e" * 64,
            ))
        before = _schema(engine)
        for target in ("20260915_0019", "base", "-14", "head-14"):
            with pytest.raises(RuntimeError, match="transport keyword groups"):
                command.downgrade(config, target)
            assert _database_ready(engine)
            assert _schema(engine) == before
            with engine.connect() as connection:
                assert connection.exec_driver_sql(
                    "SELECT upload_operation_id FROM reimbursement_draft_files"
                ).scalar_one() == "a" * 32
    finally:
        engine.dispose()
        get_settings.cache_clear()


def test_interrupted_revisions_roll_back_ddl_and_can_retry(settings_factory, monkeypatch):
    settings = settings_factory()
    monkeypatch.setenv("DATABASE_URL", settings.database_url)
    get_settings.cache_clear()
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "migrations"))
    engine = create_database_engine(settings.database_url)
    try:
        revisions = list(ScriptDirectory.from_config(config).walk_revisions())
        for revision in reversed(revisions):
            before = _schema(engine)
            event.listen(Engine, "before_cursor_execute", _interrupt_version_write)
            try:
                with pytest.raises(InterruptedMigration):
                    command.upgrade(config, revision.revision)
            finally:
                event.remove(Engine, "before_cursor_execute", _interrupt_version_write)
            assert _schema(engine) == before, revision.revision
            command.upgrade(config, revision.revision)
            if revision.revision == "20260901_0002":
                with engine.begin() as connection:
                    connection.exec_driver_sql(
                        "INSERT INTO projects (project_code, project_name, created_at, updated_at) "
                        "VALUES ('SYNTH-01', '合成历史项目', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
                    )

        command.upgrade(config, "head")
        assert _database_ready(engine)
        with engine.connect() as connection:
            assert connection.exec_driver_sql(
                "SELECT project_name FROM projects WHERE project_code = 'SYNTH-01'"
            ).scalar_one() == "合成历史项目"
            assert connection.exec_driver_sql("PRAGMA integrity_check").scalar_one() == "ok"
            assert not connection.exec_driver_sql("PRAGMA foreign_key_check").all()
    finally:
        engine.dispose()
        get_settings.cache_clear()
