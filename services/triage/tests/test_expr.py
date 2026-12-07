from __future__ import annotations

import pytest

from mpa_triage.expr import UNKNOWN, Expression, ExpressionError


@pytest.mark.parametrize(
    ("source", "features", "expected"),
    [
        ("views_90d == 0", {"views_90d": 0}, True),
        ("views_90d == 0", {"views_90d": 4}, False),
        ("views_90d == 0", {}, UNKNOWN),
        ("not views_90d == 0", {}, UNKNOWN),
        (
            "views_90d == 0 and is_form is true",
            {"views_90d": None, "is_form": False},
            False,
        ),
        ("views_90d > 0 or flag is true", {"flag": True}, True),
        ("views_90d > 0 or flag is true", {}, UNKNOWN),
        ("views_90d > 0 or flag is true", {"views_90d": 0}, False),
        ("views_90d > 0 or flag", {}, UNKNOWN),
        ("x is null", {}, True),
        ("x is not null", {"x": 0}, True),
        ("x is not true", {}, True),
        ("x is not true", {"x": True}, False),
        ("doc in ['a', 'b']", {"doc": "b"}, True),
        ("doc not in ['a', 'b']", {"doc": "b"}, False),
        ("doc in ['a']", {}, UNKNOWN),
        ("0 < pages <= 30", {"pages": 30}, True),
        ("0 < pages <= 30", {"pages": 31}, False),
        ("pages > -1", {"pages": 0}, True),
        ("true", {}, True),
    ],
)
def test_three_valued_evaluation(
    source: str, features: dict[str, object], expected: object
) -> None:
    assert Expression(source).evaluate(features) is expected


def test_matches_only_when_true() -> None:
    expr = Expression("views_90d == 0")
    assert expr.matches({"views_90d": 0})
    assert not expr.matches({})


def test_names_are_collected() -> None:
    assert Expression("a == 1 and b is null or c in [d]").names == {"a", "b", "c", "d"}


@pytest.mark.parametrize(
    "source",
    [
        "__import__('os')",
        "a.b == 1",
        "a[0] == 1",
        "a + 1 == 2",
        "lambda: 1",
        "a is 1",
        "a == True",
        "a ==",
    ],
)
def test_rejects_anything_outside_the_language(source: str) -> None:
    with pytest.raises(ExpressionError):
        Expression(source)


def test_non_boolean_result_is_an_error() -> None:
    with pytest.raises(ExpressionError):
        Expression("pages").evaluate({"pages": 3})


def test_incomparable_values_are_an_error() -> None:
    with pytest.raises(ExpressionError):
        Expression("pages > 'x'").evaluate({"pages": 3})
