import runpy
from pathlib import Path


def test_local_markdown_links_in_lists_and_code(tmp_path):
    checker = Path(__file__).resolve().parents[2] / "scripts/check-docs.py"
    scan = runpy.run_path(str(checker))["scan"]
    page = tmp_path / "guide.md"
    page.write_text(
        "# 设置与使用\n"
        "- 导航\n"
        "    - [子页](guide_(old).md#设置)\n"
        "    1. [返回](#设置与使用)\n"
        "~~~md\n[忽略](absent.md)\n~~~\n"
        "`[示例](absent.md)` 和 [说明](<two words.md>)\n",
        encoding="utf-8",
    )
    assert scan(page) == ({"设置与使用"}, [
        (3, "guide_(old).md#设置"), (4, "#设置与使用"), (8, "two words.md"),
    ])
