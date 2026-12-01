"""Bounded stage timings for OCR requests. Progress contains no document data."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from time import perf_counter
from typing import Literal, TypedDict

OcrStage = Literal["queue", "read_file", "model", "worker"]
StageOutcome = Literal["completed", "failed", "cancelled"]
StageProgress = tuple[OcrStage, Literal["started"] | StageOutcome, float]
ProgressSink = Callable[[StageProgress], None]


class OcrStageEntry(TypedDict):
    stage: OcrStage
    durationMs: float
    outcome: StageOutcome


class OcrStages:
    def __init__(self) -> None:
        self.active: dict[OcrStage, float] = {}
        self._elapsed: dict[OcrStage, float] = {}
        self._outcomes: dict[OcrStage, StageOutcome] = {}
        self.last_failure_at = 0.0

    def observe(self, progress: StageProgress) -> None:
        stage, state, at = progress
        if state == "started":
            self.active[stage] = at
            return
        started = self.active.pop(stage, None)
        if started is None:
            return
        self._elapsed[stage] = self._elapsed.get(stage, 0) + max(0, at - started)
        if state == "failed":
            self.last_failure_at = max(self.last_failure_at, at)
        if self._outcomes.get(stage) != "failed":
            self._outcomes[stage] = state

    def stop_worker(self, started: float, at: float, outcome: StageOutcome) -> None:
        # A killed child cannot send its final stage message. If the child had
        # not entered a measured phase, attribute the failure to the worker.
        for stage in tuple(self.active) or ("worker",):
            self.active.setdefault(stage, started)
            self.observe((stage, outcome, at))

    def entries(self) -> list[OcrStageEntry]:
        return [
            OcrStageEntry(stage=stage, durationMs=round(seconds * 1000, 2),
                          outcome=self._outcomes[stage])
            for stage, seconds in self._elapsed.items()
        ]


current_ocr_stages: ContextVar[OcrStages | None] = ContextVar("ocr_stages", default=None)
_ocr_progress: ContextVar[ProgressSink | None] = ContextVar("ocr_progress", default=None)


@contextmanager
def bind_ocr_progress(sink: ProgressSink | None) -> Iterator[None]:
    token = _ocr_progress.set(sink)
    try:
        yield
    finally:
        _ocr_progress.reset(token)


@contextmanager
def capture_ocr_stages() -> Iterator[OcrStages]:
    stages = OcrStages()
    token = current_ocr_stages.set(stages)
    try:
        with bind_ocr_progress(stages.observe):
            yield stages
    finally:
        current_ocr_stages.reset(token)


@contextmanager
def measure_ocr_stage(stage: OcrStage) -> Iterator[None]:
    sink = _ocr_progress.get()
    if sink is None:
        yield
        return
    sink((stage, "started", perf_counter()))
    outcome: StageOutcome = "completed"
    try:
        yield
    except asyncio.CancelledError:
        outcome = "cancelled"
        raise
    except BaseException:
        outcome = "failed"
        raise
    finally:
        sink((stage, outcome, perf_counter()))
