from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import text

from app.core.config import get_settings
from app.database.session import create_database_engine
from app.services.readiness import _database_ready


@pytest.mark.parametrize("existing", [False, True])
def test_legacy_projects_survive_upgrade(settings_factory, tmp_path, monkeypatch, existing):
    settings = settings_factory(database_url=f"sqlite:///{tmp_path / 'projects.db'}")
    monkeypatch.setenv("DATABASE_URL", settings.database_url)
    get_settings.cache_clear()
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).parents[1] / "migrations"))
    engine = create_database_engine(settings.database_url)
    try:
        if existing:
            command.upgrade(config, "20260901_0002")
            with engine.begin() as connection:
                connection.execute(text(
                    "INSERT INTO projects (project_code, project_name, created_at, updated_at) "
                    "VALUES ('SYNTH-01', '合成历史项目', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
                ))
        command.upgrade(config, "head")
        assert _database_ready(engine)
        with engine.connect() as connection:
            rows = connection.execute(text("SELECT project_code, project_name FROM projects")).all()
            assert rows == ([("SYNTH-01", "合成历史项目")] if existing else [])
            indexes = {row.name: row.unique for row in connection.execute(
                text("PRAGMA index_list('projects')")
            )}
            assert indexes.items() >= {
                "ix_projects_project_code": 0,
                "ix_projects_project_name": 0,
                "uq_projects_project_code_nocase": 1,
                "uq_projects_project_name_nocase": 1,
            }.items()
    finally:
        engine.dispose()
        get_settings.cache_clear()
