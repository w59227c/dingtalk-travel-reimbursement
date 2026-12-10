import importlib.util
from pathlib import Path
from subprocess import CalledProcessError, CompletedProcess
from unittest.mock import Mock

import pytest

REFERENCE = "ghcr.io/synthetic/expense-web:sha-release-attempt"
COMMAND = ["docker", "push", REFERENCE]


@pytest.fixture
def publisher():
    script = Path(__file__).resolve().parents[2] / "scripts/push_tested_image.py"
    spec = importlib.util.spec_from_file_location("push_tested_image", script)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("delays", [[], [5], [5, 15]])
def test_push_retries_only_the_same_release_reference(publisher, monkeypatch, capsys, delays):
    retryable = CompletedProcess(COMMAND, 1, stderr="unknown blob\n")
    succeeded = CompletedProcess(COMMAND, 0, stderr="")
    push = Mock(side_effect=[retryable] * len(delays) + [succeeded])
    wait = Mock()
    monkeypatch.setattr(publisher, "run", push)
    monkeypatch.setattr(publisher, "sleep", wait)

    publisher.push_tested_image(REFERENCE)

    assert [c.args[0] for c in push.call_args_list] == [COMMAND] * (len(delays) + 1)
    assert [c.args[0] for c in wait.call_args_list] == delays
    assert capsys.readouterr().err.count("retrying") == len(delays)


@pytest.mark.parametrize(
    ("errors", "delays"),
    [
        (["unknown blob"] * 3, [5, 15]),
        (["denied: permission denied"], []),
        (["unknown blob", "denied: permission denied"], [5]),
        (["denied: repository named unknown blob"], []),
    ],
)
def test_push_propagates_persistent_and_other_failures(
    publisher, monkeypatch, capsys, errors, delays
):
    push = Mock(side_effect=[CompletedProcess(COMMAND, 1, stderr=msg + "\n") for msg in errors])
    wait = Mock()
    monkeypatch.setattr(publisher, "run", push)
    monkeypatch.setattr(publisher, "sleep", wait)

    with pytest.raises(CalledProcessError) as failure:
        publisher.push_tested_image(REFERENCE)

    assert failure.value.cmd == COMMAND
    assert failure.value.stderr == errors[-1] + "\n"
    assert push.call_count == len(errors)
    assert [c.args[0] for c in wait.call_args_list] == delays
    assert errors[-1] in capsys.readouterr().err
