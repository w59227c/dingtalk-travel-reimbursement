import importlib.util
from pathlib import Path
from subprocess import CalledProcessError, CompletedProcess
from threading import Barrier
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


REPOSITORIES = {service: f"ghcr.io/synthetic/expense-{service}" for service in ("backend", "web")}
TAG = "sha-release-attempt"


@pytest.fixture
def tested():
    return {
        "backend": {"id": "sha256:" + "a" * 64, "config_digest": "sha256:" + "b" * 64},
        "web": {"id": "sha256:" + "c" * 64, "config_digest": "sha256:" + "d" * 64},
    }


def test_release_uploads_both_tested_ids_concurrently_and_retries_only_web(
    publisher, tested, monkeypatch
):
    both_uploading = Barrier(2, timeout=5)
    references = {f"{repo}:{TAG}": service for service, repo in REPOSITORIES.items()}
    tags = {}
    pushes = {"backend": 0, "web": 0}

    def docker(command, **kwargs):
        service = references[command[-1]]
        if command[1] == "tag":
            assert kwargs["check"]
            tags[service] = command[2]
            return CompletedProcess(command, 0)
        assert command[:2] == ["docker", "push"]
        assert tags[service] == tested[service]["id"]
        pushes[service] += 1
        if pushes[service] == 1:
            both_uploading.wait()
            if service == "web":
                return CompletedProcess(command, 1, stderr="unknown blob\n")
        return CompletedProcess(command, 0, stderr="")

    def inspect(reference):
        service = references[reference]
        digest = "sha256:" + ("e" if service == "backend" else "f") * 64
        return digest, tested[service]["config_digest"]

    monkeypatch.setattr(publisher, "run", docker)
    wait = Mock()
    monkeypatch.setattr(publisher, "sleep", wait)
    assert publisher.push_tested_images(tested, REPOSITORIES, TAG, inspect) == {
        "backend_image": REPOSITORIES["backend"] + "@sha256:" + "e" * 64,
        "web_image": REPOSITORIES["web"] + "@sha256:" + "f" * 64,
    }
    assert pushes == {"backend": 1, "web": 2}
    wait.assert_called_once_with(5)


def test_invalid_web_image_stops_before_either_upload(publisher, tested, monkeypatch):
    tested["web"]["id"] = "expense-web:ci"
    docker = Mock()
    monkeypatch.setattr(publisher, "run", docker)
    with pytest.raises(SystemExit, match="Invalid tested image id for web"):
        publisher.push_tested_images(tested, REPOSITORIES, TAG, Mock())
    docker.assert_not_called()


@pytest.mark.parametrize("failed", ["backend", "web"])
def test_one_digest_mismatch_fails_the_entire_release(publisher, tested, monkeypatch, failed):
    def inspect(reference):
        if reference == f"{REPOSITORIES[failed]}:{TAG}":
            return "sha256:" + "e" * 64, "sha256:" + "0" * 64
        other = "web" if failed == "backend" else "backend"
        return "sha256:" + "f" * 64, tested[other]["config_digest"]

    monkeypatch.setattr(publisher, "run", Mock(return_value=CompletedProcess([], 0, stderr="")))
    with pytest.raises(SystemExit, match=f"expense-{failed}.*differs from the tested image"):
        publisher.push_tested_images(tested, REPOSITORIES, TAG, inspect)
