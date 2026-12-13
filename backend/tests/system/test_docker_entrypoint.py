import json
import os
import shlex
import stat
import subprocess
import sys

import pytest

from tests.paths import BACKEND_ROOT


@pytest.mark.parametrize(
    "invalid", [None, "spool_link", "database_inside_temp", "outside_volume", "database_link",
                "uri_outside_volume", "memory"],
)
def test_entrypoint_prepares_private_sqlite_temp_before_migration(tmp_path, invalid):
    backend = BACKEND_ROOT
    commands = tmp_path / "commands"
    commands.mkdir()
    python = commands / "python"
    python.write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} "$@"\n')
    python.chmod(0o700)
    marker = tmp_path / "migration.json"
    fake_alembic = commands / "alembic"
    fake_alembic.write_text(
        f"#!{sys.executable}\n"
        "import json, os, pathlib, stat, sys\n"
        "p=pathlib.Path(os.environ['SQLITE_TMPDIR'])\n"
        "assert p.is_dir() and not p.is_symlink()\n"
        "assert stat.S_IMODE(p.stat().st_mode)==0o700\n"
        f"pathlib.Path({str(marker)!r}).write_text(json.dumps({{'path':str(p),'args':sys.argv[1:]}}))\n"
    )
    fake_alembic.chmod(0o700)
    temp = tmp_path / "runtime-temp"
    if invalid == "spool_link":
        temp.mkdir()
        target = tmp_path / "unrelated"
        target.mkdir(mode=0o755)
        original_mode = stat.S_IMODE(target.stat().st_mode)
        (temp / ".spool").symlink_to(target, target_is_directory=True)
    volume = tmp_path / "data"
    volume.mkdir()
    if invalid == "database_link":
        (volume / "unused.db").symlink_to(tmp_path / "temporary.db")
    filename = {
        "database_inside_temp": str(temp / "unused.db"),
        "outside_volume": "/var/tmp/app.db",
        "uri_outside_volume": f"file:{volume}/%2e%2e/unused.db?uri=true",
        "memory": f"file:{volume}/unused.db?mode=memory&uri=true",
    }.get(invalid, str(volume / "unused.db"))
    env = {
        **os.environ,
        "APP_ENV": "test",
        "TEMP_DIR": str(temp),
        "TMPDIR": str(temp / ".spool"),
        "SQLITE_TMPDIR": str(tmp_path / "missing"),
        "DATABASE_VOLUME_DIR": str(volume),
        "DATABASE_URL": f"sqlite:///{filename}",
        "PATH": str(commands) + os.pathsep + os.environ.get("PATH", ""),
    }
    result = subprocess.run(
        [
            "sh",
            str(backend / "docker-entrypoint.sh"),
            "python",
            "-c",
            "import os; print(os.environ['SQLITE_TMPDIR'])",
        ],
        cwd=backend,
        env=env,
        capture_output=True,
        text=True,
        timeout=15,
    )
    if invalid:
        assert result.returncode != 0
        assert not marker.exists()
        if invalid == "spool_link":
            assert stat.S_IMODE(target.stat().st_mode) == original_mode
        else:
            assert "DATABASE_URL" in result.stderr
            assert not temp.exists()
    else:
        assert result.returncode == 0, result.stderr
        assert json.loads(marker.read_text()) == {
            "path": str(temp / ".spool"),
            "args": ["upgrade", "head"],
        }
        assert result.stdout.strip() == str(temp / ".spool")
