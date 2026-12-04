from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, MetaData, Table, event
from sqlalchemy.exc import OperationalError
from test_subsidy_only_migration import seed_verifying

from app.core.config import get_settings
from app.database.session import create_database_engine, create_session_factory
from app.models.reimbursement import new_uuid, utc_now
from app.services.readiness import _database_ready


@pytest.mark.parametrize("populated", [False, True])
def test_0030_preserves_old_snapshots_and_protects_numbered_history(
    settings_factory, monkeypatch, tmp_path, populated
):
    settings = settings_factory(database_url=f"sqlite:///{tmp_path / 'numbered.db'}")
    monkeypatch.setenv("DATABASE_URL", settings.database_url)
    get_settings.cache_clear()
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "migrations"))
    engine = create_database_engine(settings.database_url)
    factory = create_session_factory(engine)
    try:
        command.upgrade(config, "20261119_0029")
        with factory() as session:
            old = seed_verifying(session, version=11)
            old_id, old_json = old.id, old.form_snapshot_json
        command.upgrade(config, "head")
        assert _database_ready(engine)
        with engine.connect() as connection:
            assert connection.exec_driver_sql("PRAGMA foreign_key_check").all() == []
            assert (
                connection.exec_driver_sql(
                    "SELECT form_snapshot_json FROM reimbursement_submissions WHERE id=?", (old_id,)
                ).scalar_one()
                == old_json
            )
        if populated:
            with factory() as session:
                seed_verifying(session, version=13)
            for alias in ("20261125", "head-3", "-3"):
                command.downgrade(config, alias)
                with engine.connect() as connection:
                    assert (
                        connection.exec_driver_sql("SELECT version_num FROM alembic_version")
                        .scalar_one() == "20261125_0030"
                    )
                command.upgrade(config, "head")
            for target in ("20261119_0029", "-4", "head-4"):
                with pytest.raises(RuntimeError, match="Cannot downgrade numbered"):
                    command.downgrade(config, target)
                assert _database_ready(engine)
        else:
            command.downgrade(config, "20261119_0029")
            command.upgrade(config, "head")
            assert _database_ready(engine)
    finally:
        engine.dispose()
        get_settings.cache_clear()


def test_0031_relative_downgrades_preserve_general_v12_history(
    settings_factory, monkeypatch, tmp_path,
):
    settings = settings_factory(database_url=f"sqlite:///{tmp_path / 'general.db'}")
    monkeypatch.setenv("DATABASE_URL", settings.database_url)
    get_settings.cache_clear()
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "migrations"))
    engine = create_database_engine(settings.database_url)
    factory = create_session_factory(engine)
    try:
        command.upgrade(config, "20261119_0029")
        with factory() as session:
            old = seed_verifying(session, version=12, kind="general")
            old_id, old_json = old.id, old.form_snapshot_json

        for current, target in (
            ("head", "-4"),
            ("head", "head-4"),
            ("20261125_0030", "head-4"),
        ):
            command.upgrade(config, current)
            rejected_target = "-2" if current == "20261125_0030" else "-5"
            with pytest.raises(RuntimeError, match="Cannot discard reimbursement data"):
                command.downgrade(config, rejected_target)
            command.downgrade(config, target)
            with engine.connect() as connection:
                assert (
                    connection.exec_driver_sql("SELECT version_num FROM alembic_version")
                    .scalar_one() == "20261119_0029"
                )
                assert connection.exec_driver_sql(
                    "SELECT form_snapshot_json FROM reimbursement_submissions WHERE id=?",
                    (old_id,),
                ).scalar_one() == old_json
    finally:
        engine.dispose()
        get_settings.cache_clear()


def test_0030_trigger_replacement_is_atomic(settings_factory, monkeypatch, tmp_path):
    settings = settings_factory(database_url=f"sqlite:///{tmp_path / 'atomic.db'}")
    monkeypatch.setenv("DATABASE_URL", settings.database_url)
    get_settings.cache_clear()
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "migrations"))
    engine = create_database_engine(settings.database_url)

    def fail_second_trigger(_connection, _cursor, statement, _parameters, _context, _executemany):
        if statement.lstrip().startswith(
            "CREATE TRIGGER trg_reimbursement_submissions_bundle_manifest_update"
        ):
            raise OperationalError(statement, {}, RuntimeError("synthetic DDL failure"))

    try:
        command.upgrade(config, "20261119_0029")
        with engine.connect() as connection:
            before = connection.exec_driver_sql(
                "SELECT name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name"
            ).all()
        event.listen(Engine, "before_cursor_execute", fail_second_trigger)
        try:
            with pytest.raises(OperationalError, match="synthetic DDL failure"):
                command.upgrade(config, "head")
        finally:
            event.remove(Engine, "before_cursor_execute", fail_second_trigger)
        with engine.connect() as connection:
            assert (
                connection.exec_driver_sql("SELECT version_num FROM alembic_version").scalar_one()
                == "20261119_0029"
            )
            assert (
                connection.exec_driver_sql(
                    "SELECT name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name"
                ).all()
                == before
            )
        command.upgrade(config, "head")
        assert _database_ready(engine)
    finally:
        engine.dispose()
        get_settings.cache_clear()


def test_upload_operation_migration_preserves_existing_material(
    settings_factory, monkeypatch, tmp_path,
):
    settings = settings_factory(database_url=f"sqlite:///{tmp_path / 'materials.db'}")
    monkeypatch.setenv("DATABASE_URL", settings.database_url)
    get_settings.cache_clear()
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "migrations"))
    engine = create_database_engine(settings.database_url)
    factory = create_session_factory(engine)
    old_version = "20261127_0031"
    file_id = new_uuid()
    try:
        command.upgrade(config, old_version)
        with factory() as session:
            draft_id = seed_verifying(session, version=11).draft_id
        now = utc_now()
        with engine.begin() as connection:
            files = Table("reimbursement_draft_files", MetaData(), autoload_with=connection)
            connection.execute(files.insert().values(
                id=file_id, draft_id=draft_id, sort_order=0, processing_role="ATTACHMENT_ONLY",
                attachment_kind="payment_proof", file_status="ACTIVE", storage_key="synthetic.png",
                reserved_bytes=30, original_name="synthetic.png", extension=".png",
                media_type="image/png", size_bytes=30, sha256="e" * 64, ocr_status="NOT_REQUESTED",
                created_at=now, updated_at=now,
            ))
            original = connection.execute(files.select().where(files.c.id == file_id)).one()
        command.upgrade(config, "head")
        assert _database_ready(engine)
        with engine.begin() as connection:
            saved_operation = connection.exec_driver_sql(
                "SELECT upload_operation_id FROM reimbursement_draft_files WHERE id=?", (file_id,)
            ).scalar_one()
            assert saved_operation is None
            connection.exec_driver_sql(
                "UPDATE reimbursement_draft_files SET upload_operation_id=? WHERE id=?",
                ("f" * 32, file_id),
            )
        command.downgrade(config, old_version)
        with engine.connect() as connection:
            restored = Table("reimbursement_draft_files", MetaData(), autoload_with=connection)
            assert "upload_operation_id" not in restored.c
            row = connection.execute(restored.select().where(restored.c.id == file_id)).one()
            assert row == original
            assert connection.exec_driver_sql("PRAGMA foreign_key_check").all() == []
    finally:
        engine.dispose()
        get_settings.cache_clear()
