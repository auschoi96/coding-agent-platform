"""Compile a restricted Databricks SELECT in the trusted Job. No execution or discovery."""

from __future__ import annotations

import re

from sqlglot import ErrorLevel, exp
from sqlglot.dialects.databricks import Databricks
from sqlglot.tokens import TokenType as T

_DIALECT = Databricks()
_NAME = re.compile(r"[a-z][a-z0-9_]{0,127}")
_IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]*(?: [A-Za-z0-9_]+)*")
_METADATA = {
    "_metadata", "_row_id", "_row_commit_version", "_change_type", "_commit_version",
    "_commit_timestamp", "current_user", "session_user", "current_schema", "current_catalog",
    "current_database", "current_path", "current_role", "user",
}


class _Parser(Databricks.Parser):
    # Keep ordinary calls as Anonymous. Dialect rewrites can lose the original
    # routine name, change argument order or silently introduce arguments.
    FUNCTIONS = {}
    FUNCTION_PARSERS = {"CAST": Databricks.Parser.FUNCTION_PARSERS["CAST"]}
    NO_PAREN_FUNCTION_PARSERS = {"CASE": Databricks.Parser.NO_PAREN_FUNCTION_PARSERS["CASE"]}

    def _warn_unsupported(self):
        # The default Command fallback logs the input, even in strict mode.
        raise ValueError


class _Generator(Databricks.Generator):
    def not_sql(self, expression):
        # Retain infix NOT for the lossless input check below.
        p = expression.this
        if type(p) is exp.Is:
            return f"{self.sql(p.this)} IS NOT {self.sql(p.expression)}"
        if type(p) is exp.In:
            rhs = self.sql(p, "query") or f"({self.expressions(p)})"
            return f"{self.sql(p.this)} NOT IN {rhs}"
        if type(p) is exp.Between:
            return f"{self.sql(p.this)} NOT BETWEEN {self.sql(p, 'low')} AND {self.sql(p, 'high')}"
        return super().not_sql(expression)


# Exact node types AND populated fields. In particular, a Table alone does
# not authorize time travel, sampling, a function, a file path or a pivot.
_FIELDS = {
    exp.Select: "with_ distinct expressions from_ joins where group having qualify order limit",
    exp.With: "expressions", exp.CTE: "this alias", exp.Subquery: "this alias",
    exp.Table: "this db catalog alias", exp.TableAlias: "this",
    exp.Join: "this side kind on using", exp.Group: "expressions all",
    exp.Order: "expressions", exp.Ordered: "this desc nulls_first", exp.Limit: "expression",
    exp.Alias: "this alias", exp.Column: "this table", exp.Identifier: "this quoted",
    exp.Literal: "this is_string", exp.Anonymous: "this expressions", exp.Distinct: "expressions",
    exp.Case: "this ifs default", exp.If: "this true", exp.In: "this query expressions",
    exp.Between: "this low high", exp.Cast: "this to", exp.DataType: "this expressions nested",
    exp.Like: "this expression negate", exp.ILike: "this expression negate",
    exp.Div: "this expression typed safe", exp.Window: "this partition_by order spec over",
    exp.WindowSpec: "kind start start_side end end_side",
    **dict.fromkeys((exp.Null, exp.Star, exp.CurrentDate), ""),
    **dict.fromkeys((exp.From, exp.Where, exp.Having, exp.Qualify, exp.Exists, exp.Boolean,
                     exp.Neg, exp.Not, exp.Paren, exp.DataTypeParam, exp.Var), "this"),
    **dict.fromkeys((exp.Add, exp.Sub, exp.Mul, exp.Mod, exp.And, exp.Or, exp.Is,
                     exp.EQ, exp.NEQ, exp.GT, exp.GTE, exp.LT, exp.LTE, exp.Filter), "this expression"),
}
_TYPED = (T.DATE, T.TIMESTAMPTZ)
_RANK = {"rank", "dense_rank", "row_number", "percent_rank", "cume_dist"}
_WINDOW_ONLY = _RANK | {"lead", "lag", "first_value", "last_value"}

_ARITY = {
    "row_number rank dense_rank percent_rank cume_dist current_date": (0, 0),
    "count count_if sum avg min max median stddev stddev_pop stddev_samp variance var_pop var_samp "
    "measure abs sqrt sign exp ln log10 lower upper length trim year quarter month day dayofmonth "
    "weekofyear date to_date last_day first_value last_value": (1, 1),
    "round bround floor ceil ceiling log": (1, 2),
    "nullif ifnull nvl pow power mod pmod try_divide date_trunc trunc datediff date_add date_sub add_months": (2, 2),
    "lag lead": (1, 3), "if substr substring": (2, 3),
    "greatest least coalesce concat": (2, 32),
}
_FUNCTIONS = {name: bounds for names, bounds in _ARITY.items() for name in names.split()}


def _check(ok):
    if not ok:
        raise ValueError


def _parse(text):
    _check(type(text) is str and 0 < len(text) <= 16384 and len(text.encode()) <= 16384)
    tokens = _DIALECT.tokenize(text)
    _check(0 < len(tokens) <= 1024 and tokens[0].token_type in (T.SELECT, T.WITH))
    depth = 0
    for i, token in enumerate(tokens):
        kind = token.token_type
        _check(not token.comments and kind != T.HINT)
        _check(kind != T.SEMICOLON or i == len(tokens) - 1)
        depth += (kind == T.L_PAREN) - (kind == T.R_PAREN)
        _check(0 <= depth <= 24)
        raw = text[token.start:token.end + 1]
        if kind == T.STRING:
            _check(raw == "'" + token.text + "'" and token.text.isprintable()
                   and not re.search(r"['\\]|\$\{", token.text))
        elif kind == T.IDENTIFIER:
            _check(raw == f"`{token.text}`")
        else:
            _check(re.fullmatch(r"[A-Za-z0-9_.,()*/%+<>=!; \t\r\n-]+", raw))
    _check(depth == 0)
    tree, = _Parser(dialect=_DIALECT, error_level=ErrorLevel.IMMEDIATE, max_nodes=1024).parse(tokens, text)
    _check(type(tree) is exp.Select)
    return tree, tokens


def _terms(tokens, aliases=()):
    """Account for the entire source, including syntax the parser might drop."""
    skip = False
    for i, token in enumerate(tokens):
        if skip:
            skip = False
            continue
        kind, word = token.token_type, token.text
        following = tokens[i + 1] if i + 1 < len(tokens) else None
        if token.start in aliases and tokens[i - 1].token_type != T.ALIAS:
            yield "AS"
        if kind in _TYPED and following and following.token_type == T.STRING:
            yield from ("CAST", "(", (T.STRING, following.text), "AS", word.upper(), ")")
            skip = True
        elif (kind == T.VAR and word.upper() == "NULLS" and following
              and following.token_type in (T.FIRST, T.VAR)
              and following.text.upper() == ("LAST" if tokens[i - 1].token_type == T.DESC else "FIRST")):
            skip = True  # Databricks defaults, omitted by the generator.
        elif kind in (T.IDENTIFIER, T.STRING):
            yield kind, word
        elif kind != T.SEMICOLON:
            yield "<>" if word == "!=" else word.upper()


def _validate(node):
    cls, args = type(node), node.args
    _check(node.depth <= 48 and not node.comments and cls in _FIELDS)
    _check({k for k, v in args.items() if v is not None} <= set(_FIELDS[cls].split()))
    if cls is exp.Identifier:
        _check(len(node.name) <= 255 and _IDENTIFIER.fullmatch(node.name)
               and node.name.lower() not in _METADATA)
    elif cls is exp.Literal and not node.is_string:
        _check(re.fullmatch(r"[0-9]{1,38}(?:\.[0-9]{1,38})?(?:[eE][+-]?[0-9]{1,3})?", node.this))
    elif cls is exp.Anonymous:
        name = node.this.lower()
        low, high = _FUNCTIONS[name]
        _check(low <= len(node.expressions) <= high)
        if name in _WINDOW_ONLY:
            _check(type(node.parent) is exp.Window and node.parent.args.get("order"))
        if name == "measure":
            col = node.expressions[0]
            _check(type(col) is exp.Column and type(col.this) is exp.Identifier)
        node.set("this", name.upper())
    elif cls is exp.Select:
        _check(node.expressions and args.get("from_") and (node.parent is None or not args.get("with_")))
        sources = [args["from_"].this, *(join.this for join in args.get("joins", []))]
        _check(all(type(s) in (exp.Table, exp.Subquery) for s in sources))
        names = [s.alias_or_name.lower() for s in sources]
        _check(len(set(names)) == len(names))
    elif cls is exp.Star:
        parent = node.parent.parent if type(node.parent) is exp.Column else node.parent
        _check(type(parent) is exp.Select or type(parent) is exp.Anonymous and parent.name == "COUNT")
    elif cls is exp.Group:
        _check(bool(node.expressions) != bool(args.get("all")))
    elif cls is exp.In:
        _check(bool(node.expressions) != bool(args.get("query")))
    elif cls is exp.Is:
        _check(type(node.expression) in (exp.Null, exp.Boolean))
    elif cls in (exp.Subquery, exp.CTE, exp.Exists):
        _check(type(node.this) is exp.Select)
    elif cls is exp.Join:
        _check(node.side in ("", "LEFT", "RIGHT", "FULL") and node.kind in ("", "INNER", "OUTER", "SEMI", "ANTI"))
        _check(bool(args.get("on")) != bool(args.get("using")))
    elif cls is exp.Alias:
        _check(type(node.parent) is exp.Select)
    elif cls is exp.Column:
        _check(type(node.this) in (exp.Identifier, exp.Star))
        if node.table:
            _check(node.table.lower() != "session")
            scope = node.find_ancestor(exp.Select)
            while scope:
                sources = [scope.args["from_"].this, *(j.this for j in scope.args.get("joins", []))]
                if any(s.alias_or_name.lower() == node.table.lower() for s in sources):
                    break
                scope = scope.find_ancestor(exp.Select, exp.CTE)
                _check(type(scope) is exp.Select)
    elif cls is exp.Var:
        _check(type(node.parent) is exp.Ordered and node.this == "ALL")
    elif cls is exp.DataType:
        _check(node.this.name in {"DATE", "TIMESTAMPTZ", "TEXT", "BOOLEAN", "INT", "BIGINT", "FLOAT", "DOUBLE", "DECIMAL"})
        _check(not node.expressions or node.this == exp.DType.DECIMAL and len(node.expressions) <= 2)
    elif cls in (exp.Limit, exp.DataTypeParam):
        value = node.expression if cls is exp.Limit else node.this
        _check(type(value) is exp.Literal and value.is_int and len(value.this) <= 9)
    elif cls is exp.Window:
        _check(type(node.this) is exp.Anonymous and args["over"].upper() == "OVER")
    elif cls is exp.WindowSpec:
        node.set("kind", args["kind"].upper())
        _check(args["kind"] in ("ROWS", "RANGE"))
        for key in ("start", "end"):
            bound = args.get(key)
            _check(bound in ("UNBOUNDED", "CURRENT ROW") or type(bound) is exp.Literal and bound.is_int)
            if side := args.get(key + "_side"):
                _check(side.upper() in ("PRECEDING", "FOLLOWING"))
                node.set(key + "_side", side.upper())


def _bind(tree, tables):
    _check(type(tables) is tuple and 1 <= len(tables) <= 64)
    allowed = [name.split(".") for name in tables]
    for parts in allowed:
        _check(len(parts) == 3 and all(_NAME.fullmatch(p) for p in parts))
        _check(parts[0] not in ("system", "hive_metastore") and parts[1] != "information_schema")

    # Only a single, nonrecursive WITH list. Each definition sees just its
    # predecessors, including in scalar subqueries and derived tables.
    ctes = [cte.alias.lower() for cte in tree.ctes]
    _check(len(ctes) == len(set(ctes)) and len(ctes) <= 12)
    for table in tree.find_all(exp.Table):
        _check(type(table.parent) in (exp.From, exp.Join))
        parts = table.parts
        _check(1 <= len(parts) <= 3 and all(type(p) is exp.Identifier for p in parts))
        names = [part.name.lower() for part in parts]
        if len(names) == 1 and names[0] in ctes:
            owner = table.find_ancestor(exp.CTE)
            _check(owner is None or ctes.index(names[0]) < ctes.index(owner.alias.lower()))
            continue
        match, = (p for p in allowed if p[-len(names):] == names)
        for key, name in zip(("catalog", "db", "this"), match):
            table.set(key, exp.to_identifier(name, quoted=True))


def _render(tree):
    return _Generator(dialect=_DIALECT, unsupported_level=ErrorLevel.IMMEDIATE, comments=False).generate(tree)


def compile_query(text: str, tables: tuple[str, ...]) -> str:
    """Return only regenerated SQL for one reader. The caller caps results."""
    try:
        tree, tokens = _parse(text)
        aliases = set()
        for node in tree.walk():
            _validate(node)
            if type(node) is exp.Alias:
                aliases.add(node.args["alias"].meta["start"])
            elif type(node) is exp.TableAlias and type(node.parent) is not exp.CTE:
                aliases.add(node.this.meta["start"])
        _check(list(_terms(tokens, aliases)) == list(_terms(_DIALECT.tokenize(_render(tree)))))
        _bind(tree, tables)
        for identifier in tree.find_all(exp.Identifier):
            identifier.set("quoted", True)
        result = _render(tree)
        check, _ = _parse(result)
        _check(tree == check)
        return result
    except Exception:
        # Never propagate parser diagnostics, allowlist entries or exception context.
        pass
    raise ValueError("Query refused")

