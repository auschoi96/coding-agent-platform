"""Synthetic UC metadata, Delta history and SQL. No session, credentials or network."""

import json
import logging
import re
import sqlite3
import sys
from decimal import Decimal, InvalidOperation
from types import SimpleNamespace as NS
from uuid import uuid4

import pytest
import regex
from databricks.sdk.service import catalog

from cap_harbor import protected_answers as grader
from cap_harbor.reader_policy import ReaderError

NAME = "fixture.test.answers"
ID = str(uuid4())
PROFILE = {"protected": [NAME], "grading": {"table_id": ID}}
TYPES = [("question_id", "string"), ("unit", "string"), ("prec", "int"), ("answer", "string")]


def _question(kind="integer", places=0, qid="q"):
    return dict(question_id=qid, answer_type=kind, decimals=places, source_digest="a" * 64)


QUESTIONS = {"task": _question(), "ratio": _question("number", 2, "b"), "label": _question("string", 0, "c")}
GOLD = [("q", "items", 0, "-3"), ("b", "ratio", 2, "1.25"), ("c", "label", 0, "  Ålice  ")]


def _answer(slug, literal):
    return slug, ('{"question_id":"' + QUESTIONS[slug]["question_id"] + '","answer":' + literal + '}').encode()


def _fixed(value):
    # SQLite lacks fixed-point decimals. The small synthetic SQL fixtures
    # fit an exact 10^-18 grid in int64, including their pairwise differences.
    try:
        number = Decimal(value)
        if number.is_finite() and abs(number) <= 4:
            return int(number * 10**18)
    except (InvalidOperation, TypeError):
        pass
    return None


class Spark:
    """Run the actual join, validation, probes, comparisons and aggregation in memory."""

    def __init__(self):
        self.read = self
        self.version = 0
        self.info = catalog.TableInfo.from_dict(dict(full_name=NAME, table_id=ID, table_type="MANAGED",
            data_source_format="DELTA", columns=[dict(name=k, type_name=v.upper(), type_text=v) for k, v in TYPES]))
        self.tables = self
        self.reference = NS(dtypes=TYPES)
        self.gold = GOLD.copy()
        self.queries = []

    def get(self, *, full_name):
        assert full_name == NAME
        return self.info

    def history(self, limit):
        assert limit == 1
        return self

    def select(self, field):
        assert field == "version"
        return NS(collect=lambda: [NS(version=self.version)])

    def option(self, key, value):
        assert key == "versionAsOf" and value == self.version
        return self

    def table(self, name):
        assert name == NAME
        return self.reference

    def createDataFrame(self, rows, schema):
        assert schema == grader._INPUT
        return rows

    def sql(self, sql, *, reference, inputs):
        assert reference is self.reference
        self.queries.append(sql)
        query = sql.format(inputs="requests", reference="keys_table")
        query = query.replace(" AS BINARY", " AS BLOB").replace(", r'", ", '")
        query = re.sub(r"try_cast\(([\w.]+) AS DECIMAL\(37,18\)\)", r"fixed(\1)", query)
        query = query.replace("abs(expected) <= 1", "abs(expected) <= 1000000000000000000")
        with sqlite3.connect(":memory:") as db:
            db.create_function("fixed", 1, _fixed)
            db.create_function("regexp_like", 2, lambda v, p: v is not None and bool(regex.search(p, v)))
            db.execute("CREATE TABLE keys_table(question_id,unit,prec,answer)")
            db.executemany("INSERT INTO keys_table VALUES(?,?,?,?)", self.gold)
            db.execute("CREATE TABLE requests(slot,qid,kind,places,tolerance,candidate)")
            db.executemany("INSERT INTO requests VALUES(?,?,?,?,?,?)",
                           [(*row[:4], _fixed(row[4]), row[5]) for row in inputs])
            cursor = db.execute(query)
            assert [col[0] for col in cursor.description] == ["slot", "n", "controls", "correct"]
            scores = [NS(slot=i, n=n, controls=c, correct=bool(hit)) for i, n, c, hit in cursor]
        return NS(collect=lambda: scores)

    def pin(self, questions=QUESTIONS, profile=PROFILE):
        return grader.pin_reference(self, profile, questions, w=self)

    def score(self, answers, version=0):
        return grader.matches(self, PROFILE, QUESTIONS, version, answers, w=self)


@pytest.fixture
def spark(monkeypatch):
    def by_name(session, name):
        assert name == NAME
        return session

    monkeypatch.setitem(sys.modules, "delta.tables", NS(DeltaTable=NS(forName=by_name)))
    return Spark()


def test_sql_batch(spark, caplog, capsys):
    spark.gold.append(("unselected", "items", 0, "1"))
    version = spark.pin()
    assert version == 0
    hits = {"one": _answer("task", "-3"), "two": _answer("ratio", "1.255"),
            "three": _answer("ratio", "1.245"), "four": _answer("label", '" Ålice"')}
    misses = {"five": _answer("task", "-2"), "six": _answer("ratio", "1.255000000000000001"),
              "seven": _answer("label", '"ålice"'), "eight": ("ratio", None),
              "nine": _answer("label", '"sql\\u0027 OR true --"'), "ten": _answer("task", "false")}
    assert spark.score(hits | misses, version) == dict.fromkeys(hits, True) | dict.fromkeys(misses, False)
    assert spark.score({}) == {}
    assert len(set(spark.queries)) == 1
    for value in ("Ålice", "1.255", "OR true", NAME):
        assert value not in spark.queries[0] + caplog.text + str(capsys.readouterr())


def test_positional_api_uses_job_identity(spark, monkeypatch):
    def client(*, config):
        assert config.auth_type == "runtime"
        return spark

    monkeypatch.setattr(grader, "Config", NS)
    monkeypatch.setattr(grader, "WorkspaceClient", client)
    version = grader.pin_reference(spark, PROFILE, QUESTIONS)
    result = grader.matches(spark, PROFILE, QUESTIONS, version, {"trial": _answer("task", "-3")})
    assert result == {"trial": True}


@pytest.mark.parametrize("places", range(13))
def test_exact_decimal_parity(spark, places):
    # Ties on either side are inclusive. Just one unit of scale 18 outside fails.
    q = {"t": _question("number", places)}
    spark.gold = [("q", "rate", places, "-0.25")]
    bound = Decimal(5).scaleb(-places - 1)
    values = [Decimal("-0.25") + sign * (bound + offset * Decimal("1e-18"))
              for sign in (-1, 1) for offset in (-1, 0, 1)]
    answers = {str(v): ("t", _answer("task", str(v))[1]) for v in values}
    result = grader.matches(spark, PROFILE, q, spark.pin(q), answers, w=spark)
    assert result == {str(v): abs(v + Decimal("0.25")) <= bound for v in values}


@pytest.mark.parametrize("bad", [
    None, b"", b"\xff", b"[]", b"{}" + b" " * 4095, b"[" * 2000 + b"]" * 2000,
    b'{"question_id":"q","answer":0,"answer":-3}', b'{"question_id":"q","question_id":"q","answer":-3}',
    b'{"question_id":"q","answer":-3,"extra":1}', b'{"question_id":"Q","answer":-3}',
    b'{"question_id":"q","answer":-3}{}',
])
def test_reject_bad_document(bad):
    assert grader._submission(bad, _question()) is None


@pytest.mark.parametrize("literal", [
    "true", "false", "null", "[]", "{}", "NaN", "-Infinity", "Infinity", "1e999999999999999999999999999",
    "0e999999", "1e-19", "12345678901234567890", '"3.5"', "0.0000000000000000001",
])
def test_reject_bad_number(literal):
    assert grader._submission(_answer("task", literal)[1], _question("number")) is None


def test_scalar_types_and_limits():
    def parse(literal, kind):
        return grader._submission(_answer("task", literal)[1], _question(kind))

    assert parse("9999999999999999999", "integer") == "9999999999999999999"
    exact = "9007199254740993.000000000000000001"
    assert parse(exact, "number") == exact
    assert parse("2e-12", "number") == "0.000000000002"
    assert parse("2", "number") == "2"
    for literal in ("true", "1.0", "2e0", '"1"'):
        assert parse(literal, "integer") is None
    for text in ("", "  ", "x\n", "\x00", "\ud800", "x\u202e", "a" * 513):
        assert parse(json.dumps(text), "string") is None
    assert parse("42", "string") is None
    assert parse('"  É  "', "string") == "É"
    raw = _answer("task", "-1")[1].ljust(grader.MAX_ANSWER_BYTES)
    assert grader._submission(raw, _question()) == "-1"
    assert grader._submission(raw + b" ", _question()) is None


@pytest.mark.parametrize("bad", [
    ("Q", "item", 0, "-3"), ("q", None, 0, "2"), ("q", " ", 0, "2"), ("q", "item", None, "-3"),
    ("q", "item", 1, "-3"), ("q", "item", 0, "-3.0"), ("q", "item", 0, None),
    ("q", "item", 0, " 1"), ("q", "item", 0, "NaN"), ("q", "item", 0, "1" * 20),
    ("b", "ratio", 2, "1.0000000000000000001"), ("c", "label", 0, " "), ("c", "label", 0, "a\x00"),
    ("c", "label", 0, "x" * 513), ("b", "ratio", 2, "1e9999999999"),
])
def test_bad_reference_is_fatal_even_for_unsubmitted_questions(spark, bad):
    spark.gold[["q", "b", "c"].index(bad[0].lower())] = bad
    with pytest.raises(ReaderError):
        spark.pin()
    with pytest.raises(ReaderError):
        spark.score({})


@pytest.mark.parametrize("mutation", ["duplicate", "missing", "wrong", "null", "positive"])
def test_controls_fail_closed(spark, monkeypatch, mutation):
    if mutation == "duplicate":
        spark.gold.append(GOLD[0])
    elif mutation == "missing":
        spark.gold.pop()
    else:
        change = {"wrong": ("WHEN 2 THEN", "WHEN 2 THEN gold WHEN 9 THEN"),
                  "null": ("END, false)", "END, true)"), "positive": ("WHEN 1 THEN", "WHEN 9 THEN")}
        monkeypatch.setattr(grader, "_SCORE", grader._SCORE.replace(*change[mutation]))
    with pytest.raises(ReaderError):
        spark.pin()


def test_require_explicit_binding_and_complete_unique_markers(spark):
    for profile in ({"protected": [NAME]}, dict(PROFILE, protected=[NAME, NAME]), dict(PROFILE, protected=["BAD"]),
                    dict(PROFILE, grading={"table_id": "A" + ID[1:]}), dict(PROFILE, grading={"table_id": str(uuid4())})):
        with pytest.raises(ReaderError):
            spark.pin(profile=profile)
    for questions in ({}, {"t": {}}, {"x": _question(), "y": _question()}, {"t": _question("number", 13)},
                      {"t": _question("string", True)}, {"t": dict(_question(), source_digest="")}):
        with pytest.raises(ReaderError):
            spark.pin(questions=questions)
    assert not spark.queries


@pytest.mark.parametrize("change", ["type", "format", "schema", "view", "mask", "filter", "version", "replace"])
def test_pinned_table_rechecked(spark, change, monkeypatch):
    version = spark.pin()
    if change == "type":
        spark.info.table_type = catalog.TableType.EXTERNAL
    elif change == "format":
        spark.info.data_source_format = catalog.DataSourceFormat.PARQUET
    elif change == "schema":
        spark.info.columns[-1].type_name = catalog.ColumnTypeName.INT
    elif change == "view":
        spark.info.view_definition = "SELECT 1"
    elif change == "mask":
        spark.info.columns[-1].mask = object()
    elif change == "filter":
        spark.info.row_filter = object()
    else:
        execute = spark.sql

        def sql(*args, **kwargs):
            result = execute(*args, **kwargs)
            if change == "version":
                spark.version += 1
            else:
                spark.info.table_id = str(uuid4())
            return result

        monkeypatch.setattr(spark, "sql", sql)
    with pytest.raises(ReaderError):
        spark.score({"t": _answer("task", "-3")}, version)


def test_no_stale_or_untyped_version(spark):
    for bad in (None, False, -1, 1, "0"):
        with pytest.raises(ReaderError):
            spark.score({}, bad)
    assert not spark.queries


@pytest.mark.parametrize("bad", [{"slot": 1}, {"slot": -1}, {"correct": 1}, {"controls": 2}, {"n": 5}])
def test_malformed_spark_result_aborts_entire_batch(spark, bad, monkeypatch):
    rows = [NS(slot=i, n=4, controls=3, correct=False) for i in range(3)]
    vars(rows[0]).update(bad)
    monkeypatch.setattr(spark, "sql", lambda *args, **kwargs: NS(collect=lambda: rows))
    with pytest.raises(ReaderError):
        spark.score({"one": _answer("task", "-3")})


def test_only_fixed_failure_escapes(spark, monkeypatch, caplog, capsys):
    def fail(*args, **kwargs):
        logging.error("synthetic-private")
        print("synthetic-private")
        raise RuntimeError("synthetic-private")

    monkeypatch.setattr(spark, "sql", fail)
    with pytest.raises(ReaderError) as stopped:
        spark.pin()
    assert stopped.value.issue == "grader"
    assert stopped.value.args == ReaderError("grader").args
    assert stopped.value.__context__ is None
    assert "synthetic-private" not in caplog.text + str(capsys.readouterr())
