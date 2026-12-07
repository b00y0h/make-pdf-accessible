"""The small expression language that rule conditions are written in.

A condition is a Python-like expression over feature names::

    views_90d == 0 and inbound_page_count == 0 and in_media_library is not true

Supported: feature names, numbers, strings, ``true``/``false``/``null``,
lists (``[a, b]``), parentheses, ``== != < <= > >=``, ``in`` / ``not in``,
``is`` / ``is not`` (against ``null``, ``true`` or ``false``), ``and``,
``or`` and ``not``. Nothing else parses: no calls, attributes or subscripts.

Missing features are ``null``, and logic is three-valued (as in SQL): a
comparison with ``null`` is *unknown*, ``and``/``or``/``not`` propagate
unknown, and a rule fires only when its condition is *true*. ``is`` is the one
two-valued test, so a rule says explicitly what a missing value means
(``views_90d is null``, ``in_media_library is not true``).
"""

from __future__ import annotations

import ast
from collections.abc import Mapping
from typing import Any, Final


class ExpressionError(ValueError):
    """A condition that does not parse, or uses something not allowed."""


class _Unknown:
    """The third truth value."""

    _instance: _Unknown | None = None

    def __new__(cls) -> _Unknown:
        if cls._instance is None:
            cls._instance = super().__new__(cls)
        return cls._instance

    def __repr__(self) -> str:
        return "UNKNOWN"

    def __bool__(self) -> bool:  # pragma: no cover - guard against misuse
        raise TypeError("UNKNOWN has no plain truth value")


UNKNOWN: Final = _Unknown()

_LITERALS: Final[dict[str, Any]] = {"true": True, "false": False, "null": None}

Truth = bool | _Unknown


def _is_null(value: Any) -> bool:
    return value is None or value is UNKNOWN


def _to_truth(value: Any) -> Truth:
    if _is_null(value):
        return UNKNOWN
    if isinstance(value, bool):
        return value
    raise ExpressionError(f"expected a true/false value, got {value!r}")


def _compare(op: ast.cmpop, left: Any, right: Any) -> Truth:
    if isinstance(op, ast.Is | ast.IsNot):
        same = (left is None and right is None) or (
            not _is_null(left) and left is right
        )
        return same if isinstance(op, ast.Is) else not same
    if isinstance(op, ast.In | ast.NotIn):
        if _is_null(left) or _is_null(right):
            return UNKNOWN
        if not isinstance(right, list | tuple | set | frozenset | str):
            raise ExpressionError(f"'in' needs a list or text, got {right!r}")
        found = left in right
        return found if isinstance(op, ast.In) else not found
    if _is_null(left) or _is_null(right):
        return UNKNOWN
    try:
        if isinstance(op, ast.Eq):
            return bool(left == right)
        if isinstance(op, ast.NotEq):
            return bool(left != right)
        if isinstance(op, ast.Lt):
            return bool(left < right)
        if isinstance(op, ast.LtE):
            return bool(left <= right)
        if isinstance(op, ast.Gt):
            return bool(left > right)
        if isinstance(op, ast.GtE):
            return bool(left >= right)
    except TypeError as exc:
        raise ExpressionError(f"cannot compare {left!r} with {right!r}") from exc
    raise ExpressionError(f"operator {type(op).__name__} is not allowed")


def _and(values: list[Truth]) -> Truth:
    if any(v is False for v in values):
        return False
    if any(v is UNKNOWN for v in values):
        return UNKNOWN
    return True


def _or(values: list[Truth]) -> Truth:
    if any(v is True for v in values):
        return True
    if any(v is UNKNOWN for v in values):
        return UNKNOWN
    return False


class Expression:
    """A parsed condition; :meth:`evaluate` it against a feature mapping."""

    def __init__(self, source: str) -> None:
        self.source = source
        try:
            tree = ast.parse(source.strip(), mode="eval")
        except SyntaxError as exc:
            raise ExpressionError(f"cannot parse {source!r}: {exc.msg}") from exc
        self._check(tree.body)
        self._body = tree.body
        self.names = frozenset(
            n.id
            for n in ast.walk(tree.body)
            if isinstance(n, ast.Name) and n.id not in _LITERALS
        )

    def _check(self, node: ast.AST) -> None:
        allowed = (
            ast.BoolOp,
            ast.And,
            ast.Or,
            ast.UnaryOp,
            ast.Not,
            ast.Compare,
            ast.Name,
            ast.Load,
            ast.Constant,
            ast.List,
            ast.Tuple,
            ast.Eq,
            ast.NotEq,
            ast.Lt,
            ast.LtE,
            ast.Gt,
            ast.GtE,
            ast.In,
            ast.NotIn,
            ast.Is,
            ast.IsNot,
            ast.USub,
        )
        for child in ast.walk(node):
            if not isinstance(child, allowed):
                raise ExpressionError(
                    f"{type(child).__name__} is not allowed in {self.source!r}"
                )
            if isinstance(child, ast.UnaryOp) and not isinstance(
                child.op, ast.Not | ast.USub
            ):
                raise ExpressionError(f"operator not allowed in {self.source!r}")
            if isinstance(child, ast.Constant) and (
                child.value is None or isinstance(child.value, bool)
            ):
                raise ExpressionError(
                    f"write true, false and null in lower case in {self.source!r}"
                )
            if isinstance(child, ast.Constant) and not isinstance(
                child.value, int | float | str
            ):
                raise ExpressionError(f"constant not allowed in {self.source!r}")
            if isinstance(child, ast.Compare):
                for op, right in zip(child.ops, child.comparators, strict=True):
                    if isinstance(op, ast.Is | ast.IsNot) and not (
                        isinstance(right, ast.Name) and right.id in _LITERALS
                    ):
                        raise ExpressionError(
                            f"'is' only compares with null, true or false in {self.source!r}"
                        )

    def evaluate(self, features: Mapping[str, Any]) -> Truth:
        return _to_truth(self._eval(self._body, features))

    def matches(self, features: Mapping[str, Any]) -> bool:
        """True only when the condition is true (not false, not unknown)."""
        return self.evaluate(features) is True

    def _eval(self, node: ast.AST, features: Mapping[str, Any]) -> Any:
        if isinstance(node, ast.Constant):
            return node.value
        if isinstance(node, ast.Name):
            if node.id in _LITERALS:
                return _LITERALS[node.id]
            return features.get(node.id)
        if isinstance(node, ast.List | ast.Tuple):
            return [self._eval(e, features) for e in node.elts]
        if isinstance(node, ast.UnaryOp):
            value = self._eval(node.operand, features)
            if isinstance(node.op, ast.USub):
                if _is_null(value):
                    return None
                return -value
            truth = _to_truth(value)
            return UNKNOWN if truth is UNKNOWN else not truth
        if isinstance(node, ast.BoolOp):
            values = [_to_truth(self._eval(v, features)) for v in node.values]
            return _and(values) if isinstance(node.op, ast.And) else _or(values)
        if isinstance(node, ast.Compare):
            left = self._eval(node.left, features)
            results: list[Truth] = []
            for op, comparator in zip(node.ops, node.comparators, strict=True):
                right = self._eval(comparator, features)
                results.append(_compare(op, left, right))
                left = right
            return _and(results)
        raise ExpressionError(
            f"{type(node).__name__} is not allowed"
        )  # pragma: no cover

    def __repr__(self) -> str:
        return f"Expression({self.source!r})"
