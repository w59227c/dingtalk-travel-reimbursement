#!/usr/bin/env python3
"""Summarize a local request-list export without displaying any record text."""

from __future__ import annotations

import json
import math
import sys
from collections import Counter, defaultdict
from pathlib import Path

CATEGORIES = {
    "files": "报销材料", "ocr": "材料识别", "approvals": "审批查询", "excel": "Excel 预览与下载",
    "oa": "OA 提交", "settings": "系统设置", "dingtalk": "钉钉调用", "other": "其他请求",
}
OUTCOMES = {"success": "成功", "warning": "警告", "failure": "失败", "processing": "处理中"}
STAGES = {"queue": "排队", "read_file": "文件读取与准备", "model": "模型", "worker": "识别进程"}


def require(condition: bool) -> None:
    if not condition:
        raise ValueError


def duration(value: object) -> float:
    require(type(value) in (int, float) and math.isfinite(value) and value >= 0)
    return float(value)


def timing(label: str, samples: list[float]) -> str:
    if not samples:
        return f"  {label}  样本 0  p50 —  p95 —"
    samples.sort()
    n = len(samples)
    # Nearest rank, including for a single observation. No interpolation.
    p50, p95 = samples[(50 * n - 1) // 100], samples[(95 * n - 1) // 100]
    return f"  {label}  样本 {n}  p50 {p50:.2f}  p95 {p95:.2f}"


def summarize(report: dict) -> str:
    require(type(report["version"]) is int and report["version"] == 1)
    require(report["scope"] == "requests")
    filters, requests = report["filters"], report["requests"]
    require(isinstance(requests, list) and len(requests) <= 500)
    require(type(filters["hours"]) is int and filters["hours"] in (1, 24, 168, 336))
    require(filters["category"] in ("all", *CATEGORIES))
    require(filters["outcome"] in ("all", "abnormal", *OUTCOMES))
    require(type(filters["employeeFiltered"]) is bool)
    require(type(report["requestLimitReached"]) is bool)
    require(type(report["eventLimitReached"]) is bool)
    require(all(isinstance(report[key], str) and report[key] for key in (
        "generatedAt", "timelineRetainedSince",
    )))

    counts = defaultdict(Counter)
    samples = defaultdict(list)
    seen = set()
    event_count = 0
    for request in requests:
        # The timeline includes retries and can repeat the summary event.
        summary, events = request["summary"], request["events"]
        require(isinstance(events, list) and all(isinstance(event, dict) for event in events))
        event_count += len(events)
        require(event_count <= 5000)
        number = request["requestId"]
        require(isinstance(number, str) and 0 < len(number) <= 64)
        require(number == summary["requestId"] and number not in seen)
        seen.add(number)
        category, outcome = summary["category"], summary["outcome"]
        require(category in CATEGORIES and outcome in OUTCOMES)
        require(filters["category"] in ("all", category))
        if filters["outcome"] == "abnormal":
            require(outcome in ("warning", "failure"))
        else:
            require(filters["outcome"] in ("all", outcome))
        require(summary["kind"] in ("http", "oa", "ocr", "directory", "dingtalk"))
        counts[category][outcome] += 1
        if "durationMs" in summary:
            elapsed = duration(summary["durationMs"])
            if summary["kind"] == "http":
                samples[category, "http"].append(elapsed)

        stages = summary.get("ocrStages", [])
        require(isinstance(stages, list))
        measured = set()
        for entry in stages:
            stage = entry["stage"]
            require(stage in STAGES and stage not in measured)
            require(entry["outcome"] in ("completed", "failed", "cancelled"))
            measured.add(stage)
            samples[category, stage].append(duration(entry["durationMs"]))

    lines = [
        f"导出时段为 {filters['hours']} 小时，共导出 {len(requests)} 条请求摘要。",
        "仅统计导出样本，无法据此推算全公司并发量。耗时单位为毫秒，缺失值不计入样本。",
    ]
    if filters["category"] != "all":
        lines.append("已按类别筛选，只覆盖选中的类别。")
    if filters["employeeFiltered"]:
        lines.append("已按员工筛选，只覆盖选中的员工。")
    if filters["outcome"] == "abnormal":
        lines.append("已筛选异常请求，只包含警告和失败，无法据此计算总体失败率。")
    elif filters["outcome"] != "all":
        lines.append("已按结果筛选，无法据此计算总体失败率。")
    if report["requestLimitReached"]:
        lines.append("请求已截断，统计仅覆盖导出上限内的请求。")
    if report["eventLimitReached"]:
        lines.append("事件时间线已截断，本次统计仅使用请求摘要。")
    for category, label in CATEGORIES.items():
        if category not in counts:
            continue
        results = counts[category]
        distribution = "  ".join(f"{name} {results[key]}" for key, name in OUTCOMES.items())
        lines.append(f"\n{label}  请求 {sum(results.values())}  {distribution}")
        lines.append(timing("HTTP", samples[category, "http"]))
        if category == "ocr" or any((category, stage) in samples for stage in STAGES):
            for stage, name in STAGES.items():
                lines.append(timing(name, samples[category, stage]))
    return "\n".join(lines)


def main(args: list[str]) -> int:
    if (
        len(args) != 1 or not args[0].endswith(".private.json")
        or "://" in args[0] or args[0].startswith(("//", "\\\\"))
    ):
        print("请指定一份本地 .private.json 请求记录导出文件。", file=sys.stderr)
        return 2
    path = Path(args[0])
    try:
        require(path.is_file() and not path.is_symlink())
        result = summarize(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError, KeyError, TypeError, OverflowError, RecursionError):
        # Exception text and command-line arguments can contain private data.
        print("无法读取有效的请求记录。请使用管理员导出的版本 1 请求列表。", file=sys.stderr)
        return 1
    print(result)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
