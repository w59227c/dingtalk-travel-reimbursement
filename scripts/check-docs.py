#!/usr/bin/env python3
"""Check inline links and ATX heading anchors in Git-tracked Markdown files."""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
LINK = re.compile(
    r"\[([^\]]*)\]\(\s*(?:<([^>]+)>|((?:[^\s()]|\([^\s()]*\))+))(?:\s+[^)]*)?\)"
)


def scan(path: Path) -> tuple[set[str], list[tuple[int, str]]]:
    anchors: set[str] = set()
    links = []
    fence = ""
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if fence:
            if line.strip().startswith(fence) and not line.strip().strip(fence[0]):
                fence = ""
            continue
        if line.startswith(("    ", "\t")) and not re.match(r"^\s+(?:[-+*]|\d+[.)])\s+", line):
            continue
        if marker := re.match(r"^ {0,3}(`{3,}|~{3,})", line):
            fence = marker[1]
            continue
        if heading := re.match(r"^ {0,3}#{1,6}\s+(.+)", line):
            title = re.sub(r"\s+#+\s*$", "", LINK.sub(r"\1", heading[1])).strip().lower()
            base = re.sub(r"[^\w -]", "", title).replace(" ", "-")
            anchor = base
            index = 0
            while anchor in anchors:
                index += 1
                anchor = f"{base}-{index}"
            anchors.add(anchor)

        prose = re.sub(r"(`+).*?\1", "", line)
        for match in LINK.finditer(prose):
            links.append((number, match[2] or match[3]))
    return anchors, links


def main() -> int:
    tracked = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "*.md"], cwd=ROOT, encoding="utf-8"
    )
    documents = {}
    errors = []
    for name in tracked.split("\0"):
        if not name:
            continue
        path = ROOT / name
        if not path.is_file():
            errors.append(f"{name}: 缺少已跟踪文档")
            continue
        documents[path] = scan(path)

    for source, (_, links) in documents.items():
        for number, raw in links:
            url = urlsplit(raw)
            if url.scheme or url.netloc:
                continue
            target = (source.parent / unquote(url.path)).resolve() if url.path else source
            location = f"{source.relative_to(ROOT)}:{number}"
            if not target.is_relative_to(ROOT) or not target.exists():
                errors.append(f"{location}: 仓库内找不到目标 {raw}")
            elif url.fragment and target.suffix == ".md":
                if target not in documents or unquote(url.fragment) not in documents[target][0]:
                    errors.append(f"{location}: 找不到标题锚点 {raw}")

    if errors:
        print("\n".join(errors), file=sys.stderr)
        return 1
    print(f"已检查 {len(documents)} 份 Markdown 文档的本地链接和标题锚点")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
