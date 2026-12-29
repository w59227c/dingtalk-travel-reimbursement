import hashlib
import importlib.util
import json
from subprocess import CalledProcessError, CompletedProcess
from threading import Barrier
from unittest.mock import Mock, call

import pytest

from tests.paths import REPOSITORY_ROOT

SOURCE = "oci-archive:handoff/web.tar"
REFERENCE = "docker://ghcr.io/synthetic/expense-web:sha-release-attempt"
COMMAND = ["skopeo", "copy", "--preserve-digests", SOURCE, REFERENCE]


@pytest.fixture
def publisher():
    script = REPOSITORY_ROOT / "scripts/push_tested_image.py"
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

    publisher.push_tested_image(SOURCE, REFERENCE)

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
        publisher.push_tested_image(SOURCE, REFERENCE)

    assert failure.value.cmd == COMMAND
    assert failure.value.stderr == errors[-1] + "\n"
    assert push.call_count == len(errors)
    assert [c.args[0] for c in wait.call_args_list] == delays
    assert errors[-1] in capsys.readouterr().err


REPOSITORIES = {service: f"ghcr.io/synthetic/expense-{service}" for service in ("backend", "web")}
TAG = "sha-release-attempt"
MISSING_MANIFEST = (
    b'level=fatal msg="reading manifest sha-release-attempt in '
    b'ghcr.io/synthetic/expense-web: manifest unknown"\n'
)


@pytest.fixture
def tested():
    return {
        "backend": {"id": "sha256:" + "a" * 64, "config_digest": "sha256:" + "b" * 64},
        "web": {"id": "sha256:" + "c" * 64, "config_digest": "sha256:" + "d" * 64},
    }


def test_retry_recognizes_registry_manifest_message(publisher, monkeypatch):
    push = Mock(
        side_effect=[
            CompletedProcess(
                COMMAND,
                1,
                stderr='level=fatal msg="writing manifest tag: blob unknown to registry"',
            ),
            CompletedProcess(COMMAND, 0, stderr=""),
        ]
    )
    monkeypatch.setattr(publisher, "run", push)
    wait = Mock()
    monkeypatch.setattr(publisher, "sleep", wait)
    publisher.push_tested_image(SOURCE, REFERENCE)
    wait.assert_called_once_with(5)
    assert [call.args[0] for call in push.call_args_list] == [COMMAND, COMMAND]


def manifest(config, layer="first"):
    return json.dumps({"config": {"digest": config}, "layers": [layer]}).encode()


@pytest.mark.parametrize("retry", ["copy", "inspect"])
def test_release_uploads_verified_archives_concurrently_and_retries_only_web(
    publisher, tested, monkeypatch, retry
):
    both_uploading = Barrier(2, timeout=5)
    sources = {f"oci-archive:handoff/{s}.tar": s for s in REPOSITORIES}
    targets = {f"docker://{repo}:{TAG}": s for s, repo in REPOSITORIES.items()}
    pushes = {"backend": 0, "web": 0}
    reads = {"backend": 0, "web": 0}

    def copy(command, **kwargs):
        assert command[:3] == ["skopeo", "copy", "--preserve-digests"]
        service = targets[command[-1]]
        assert sources[command[-2]] == service
        pushes[service] += 1
        if pushes[service] == 1:
            both_uploading.wait()
            if service == "web" and retry == "copy":
                return CompletedProcess(command, 1, stderr="unknown blob")
        return CompletedProcess(command, 0, stderr="")

    def inspect(command, **kwargs):
        assert command[:3] == ["skopeo", "inspect", "--raw"]
        service = (sources | targets)[command[-1]]
        if command[-1] in targets:
            reads[service] += 1
            if retry == "inspect" and service == "web" and reads[service] == 1:
                raise CalledProcessError(1, command, stderr=MISSING_MANIFEST)
        return manifest(tested[service]["config_digest"])

    monkeypatch.setattr(publisher, "run", copy)
    monkeypatch.setattr(publisher, "check_output", inspect)
    wait = Mock()
    monkeypatch.setattr(publisher, "sleep", wait)
    result = publisher.push_tested_images(tested, REPOSITORIES, TAG)
    for service, repo in REPOSITORIES.items():
        digest = hashlib.sha256(manifest(tested[service]["config_digest"])).hexdigest()
        assert result[f"{service}_image"] == f"{repo}@sha256:{digest}"
    assert pushes == {"backend": 1, "web": 2 if retry == "copy" else 1}
    assert reads == {"backend": 1, "web": 2 if retry == "inspect" else 1}
    wait.assert_called_once_with(5)


@pytest.mark.parametrize(
    ("errors", "delays"),
    [
        ([MISSING_MANIFEST] * 3, [5, 15]),
        ([MISSING_MANIFEST, b"denied: permission denied"], [5]),
        ([b"denied: repository named manifest unknown"], []),
    ],
)
def test_readback_stops_on_persistent_or_unrelated_errors(publisher, monkeypatch, errors, delays):
    command = ["skopeo", "inspect", "--raw", REFERENCE]
    inspect = Mock(side_effect=[CalledProcessError(1, command, stderr=msg) for msg in errors])
    wait = Mock()
    monkeypatch.setattr(publisher, "check_output", inspect)
    monkeypatch.setattr(publisher, "sleep", wait)
    with pytest.raises(CalledProcessError) as failure:
        publisher.inspect_image(REFERENCE, just_pushed=True)
    assert failure.value.stderr == errors[-1]
    assert [c.args[0] for c in inspect.call_args_list] == [command] * len(errors)
    assert [c.args[0] for c in wait.call_args_list] == delays


@pytest.mark.parametrize("source", [SOURCE, "docker://ghcr.io/synthetic/expense-web:main"])
def test_other_manifest_reads_do_not_retry(publisher, monkeypatch, source):
    inspect = Mock(side_effect=CalledProcessError(1, "skopeo", stderr=MISSING_MANIFEST))
    monkeypatch.setattr(publisher, "check_output", inspect)
    monkeypatch.setattr(publisher, "sleep", Mock())
    with pytest.raises(CalledProcessError):
        publisher.inspect_image(source)
    inspect.assert_called_once()
    publisher.sleep.assert_not_called()


@pytest.mark.parametrize("bad", ["id", "config_digest", "swapped", "index"])
def test_invalid_web_image_stops_before_either_upload(publisher, tested, monkeypatch, bad):
    copy = Mock()
    monkeypatch.setattr(publisher, "run", copy)
    backend = manifest(tested["backend"]["config_digest"])
    web = backend if bad == "swapped" else b'{"manifests": []}'
    monkeypatch.setattr(publisher, "check_output", Mock(side_effect=[backend, web]))
    if bad in ("id", "config_digest"):
        tested["web"][bad] = "expense-web:ci"
    with pytest.raises(SystemExit, match="Invalid tested|Transferred web|single image"):
        publisher.push_tested_images(tested, REPOSITORIES, TAG)
    copy.assert_not_called()


@pytest.mark.parametrize("failed", ["backend", "web"])
@pytest.mark.parametrize("change", ["config", "layer"])
def test_one_digest_mismatch_fails_the_entire_release(
    publisher, tested, monkeypatch, failed, change
):
    def inspect(command, **kwargs):
        source = command[-1]
        service = "backend" if "backend" in source else "web"
        config = tested[service]["config_digest"]
        if source.startswith("docker://") and service == failed:
            if change == "layer":
                return manifest(config, "different")
            return manifest("sha256:" + "0" * 64)
        return manifest(config)

    monkeypatch.setattr(publisher, "check_output", inspect)
    monkeypatch.setattr(publisher, "run", Mock(return_value=CompletedProcess([], 0, stderr="")))
    with pytest.raises(SystemExit, match=f"expense-{failed}.*differs from the tested image"):
        publisher.push_tested_images(tested, REPOSITORIES, TAG)


def test_release_uses_current_attempt_and_verified_pair(publisher, tested, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("GITHUB_REPOSITORY", "Synthetic/Expense")
    monkeypatch.setenv("GITHUB_SHA", "a" * 40)
    monkeypatch.setenv("GITHUB_RUN_ID", "1234")
    monkeypatch.setenv("GITHUB_RUN_ATTEMPT", "2")
    (tmp_path / "handoff").mkdir()
    (tmp_path / "handoff/tested.json").write_text(json.dumps(tested))
    models = tmp_path / "backend/app/ocr/model_manifest.json"
    models.parent.mkdir(parents=True)
    models.write_bytes(b"{}")
    refs = {
        f"{service}_image": f"{repo}@sha256:" + "1" * 64 for service, repo in REPOSITORIES.items()
    }
    publish = Mock(return_value=refs)
    monkeypatch.setattr(publisher, "push_tested_images", publish)
    publisher.push_release()
    tag = f"sha-{'a' * 40}-1234-2"
    publish.assert_called_once_with(tested, REPOSITORIES, tag)
    assert json.loads((tmp_path / "release.json").read_text()) == {
        **refs,
        "revision": "a" * 40,
        "source": "https://github.com/Synthetic/Expense",
        "image_tag": tag,
        "model_manifest_sha256": hashlib.sha256(b"{}").hexdigest(),
    }


@pytest.fixture
def verified_release(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    refs = {
        "backend_image": REPOSITORIES["backend"] + "@sha256:" + "a" * 64,
        "web_image": REPOSITORIES["web"] + "@sha256:" + "b" * 64,
    }
    (tmp_path / "release.json").write_text(json.dumps(refs))
    return refs


@pytest.mark.parametrize("tag", ["main", "v1.2.3"])
def test_promotes_verified_digests_and_checks_each_tag(
    publisher, verified_release, monkeypatch, tag
):
    promote = Mock()
    inspect = Mock(side_effect=[(ref.split("@")[1], "config") for ref in verified_release.values()])
    monkeypatch.setattr(publisher, "run", promote)
    monkeypatch.setattr(publisher, "inspect_image", inspect)

    publisher.promote_release(tag)

    create = ["docker", "buildx", "imagetools", "create", "--prefer-index=false", "--tag"]
    assert promote.call_args_list == [
        call([*create, f"{repo}:{tag}", verified_release[f"{service}_image"]], check=True)
        for service, repo in REPOSITORIES.items()
    ]
    assert inspect.call_args_list == [
        call(f"docker://{repo}:{tag}") for repo in REPOSITORIES.values()
    ]


def test_wrong_promoted_digest_stops_before_next_tag(publisher, verified_release, monkeypatch):
    promote = Mock()
    monkeypatch.setattr(publisher, "run", promote)
    monkeypatch.setattr(publisher, "inspect_image", Mock(return_value=("wrong", "config")))
    with pytest.raises(SystemExit, match="Promoted .*backend.* differs"):
        publisher.promote_release("main")
    promote.assert_called_once()
