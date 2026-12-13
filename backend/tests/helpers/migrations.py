from alembic.config import Config

from tests.paths import MIGRATIONS_DIR


def migration_config() -> Config:
    """Create an independent Alembic configuration for a test database."""
    config = Config()
    config.set_main_option("script_location", str(MIGRATIONS_DIR))
    return config
