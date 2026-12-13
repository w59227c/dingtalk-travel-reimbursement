import os
import time

import pytest

from app.core.ocr_stages import capture_ocr_stages, measure_ocr_stage
from app.services.materials.warm_ocr_process import WarmOcrProcess
from app.services.process_jobs import (
    KillableProcessRunner,
    ProcessJobResourceLimit,
    ProcessJobTimeout,
)


def _staged_ocr(slow: bool) -> None:
    with measure_ocr_stage("read_file"):
        time.sleep(0.01)
    with measure_ocr_stage("model"):
        time.sleep(10 if slow else 0.01)


@pytest.mark.asyncio
@pytest.mark.parametrize("reuse_process", [False, True])
async def test_ocr_timings_identify_the_stage_where_the_worker_times_out(reuse_process):
    warm = WarmOcrProcess(allowed=(_staged_ocr,))
    runner = KillableProcessRunner(warm if reuse_process else None)
    try:
        with capture_ocr_stages() as completed:
            await runner.run(_staged_ocr, False, timeout_seconds=5)
        assert {entry["stage"]: entry["outcome"] for entry in completed.entries()} == {
            "queue": "completed", "read_file": "completed", "model": "completed",
        }

        with capture_ocr_stages() as stalled:
            with pytest.raises(ProcessJobTimeout):
                await runner.run(_staged_ocr, True, timeout_seconds=1)
        entries = {entry["stage"]: entry for entry in stalled.entries()}
        assert entries["queue"]["outcome"] == "completed"
        assert entries["read_file"]["outcome"] == "completed"
        assert entries["model"]["outcome"] == "failed"
        assert 0 < entries["model"]["durationMs"] <= 1000
        assert "worker" not in entries
    finally:
        await runner.close()
        await warm.close()


@pytest.mark.asyncio
async def test_reuses_process_and_rebuilds_after_timeout():
    warm = WarmOcrProcess(allowed=(os.getpid, time.sleep), idle_seconds=30)
    runner = KillableProcessRunner(warm)
    try:
        first = await runner.run(os.getpid, timeout_seconds=5)
        assert await runner.run(os.getpid, timeout_seconds=5) == first
        with pytest.raises(ProcessJobTimeout):
            await runner.run(time.sleep, 10, timeout_seconds=0.1)
        assert await runner.run(os.getpid, timeout_seconds=5) != first
    finally:
        await runner.close()
        await warm.close()


@pytest.mark.asyncio
async def test_idle_and_job_limit_recycle_and_non_ocr_stays_isolated():
    warm = WarmOcrProcess(allowed=(os.getpid,), idle_seconds=0.1, max_jobs=2)
    runner = KillableProcessRunner(warm)
    try:
        first = await runner.run(os.getpid, timeout_seconds=5)
        assert await runner.run(os.getpid, timeout_seconds=5) == first
        second = await runner.run(os.getpid, timeout_seconds=5)
        assert second != first
        await runner.run(time.sleep, 0.2, timeout_seconds=5)
        assert await runner.run(os.getpid, timeout_seconds=5) != second
    finally:
        await runner.close()
        await warm.close()


@pytest.mark.asyncio
async def test_crashed_worker_is_discarded_without_replaying_job():
    warm = WarmOcrProcess(allowed=(os.getpid, os._exit))
    runner = KillableProcessRunner(warm)
    try:
        first = await runner.run(os.getpid, timeout_seconds=5)
        with pytest.raises(ProcessJobResourceLimit):
            await runner.run(os._exit, 1, timeout_seconds=5)
        assert await runner.run(os.getpid, timeout_seconds=5) != first
    finally:
        await runner.close()
        await warm.close()
