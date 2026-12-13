"""Repository paths shared by the test suites and browser smoke server."""

from pathlib import Path

TESTS_ROOT = Path(__file__).resolve().parent
BACKEND_ROOT = TESTS_ROOT.parent
REPOSITORY_ROOT = BACKEND_ROOT.parent
FIXTURES_ROOT = TESTS_ROOT / "fixtures"
MIGRATIONS_DIR = BACKEND_ROOT / "migrations"
TEMPLATE_PATH = BACKEND_ROOT / "app" / "templates" / "expense_template.xlsx"
