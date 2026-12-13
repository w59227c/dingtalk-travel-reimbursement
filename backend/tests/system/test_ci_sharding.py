from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from tests.conftest import pytest_collection_modifyitems


def select_cases(shard: int | None, node_ids: list[str]) -> set[str]:
    config = Mock()
    config.getoption.return_value = shard
    items = [SimpleNamespace(nodeid=node_id) for node_id in node_ids]

    pytest_collection_modifyitems(config, items)

    selected = {item.nodeid for item in items}
    assert len(selected) == len(items)
    if shard is None:
        config.hook.pytest_deselected.assert_not_called()
    else:
        config.hook.pytest_deselected.assert_called_once()
        deselected = config.hook.pytest_deselected.call_args.kwargs["items"]
        assert {item.nodeid for item in deselected} == set(node_ids) - selected
    return selected


def test_ci_shards_partition_parameterized_cases_independently_of_collection_order() -> None:
    node_ids = [f"tests/test_example.py::test_amount[{amount}]" for amount in range(20)]
    first = select_cases(1, node_ids)
    second = select_cases(2, node_ids[::-1])

    assert first and second
    assert first.isdisjoint(second)
    assert first | second == select_cases(None, node_ids) == set(node_ids)
    assert select_cases(1, node_ids[::-1]) == first


def test_ci_shard_rejects_repeated_node_ids() -> None:
    with pytest.raises(pytest.UsageError, match="unique pytest node IDs"):
        select_cases(1, ["tests/test_example.py::test_amount"] * 2)
