"""Read-only scoring inside cap-eval, after seal, approval and both readers are verified.

Only the operator's single managed Delta key is eligible. Its unit is a
business label, prec must equal the public decimals, and the sealed type
selects the comparison. Use plain decimal key text (19 whole and up to 18
fractional digits) or up to 512 printable characters for a string. Only
ASCII padding spaces are ignored. Never collect or log reference values.
"""
from __future__ import annotations

import json
from decimal import Decimal, InvalidOperation
from itertools import chain

from databricks.sdk import WorkspaceClient
from databricks.sdk.core import Config
from databricks.sdk.service import catalog

from cap_harbor import reader_policy as policy
from cap_harbor.reader_policy import ReaderError, require
from cap_harbor.sandbox_check import _quiet

MAX_ANSWER_BYTES = 4096
_COLUMNS = {"question_id": "string", "unit": "string", "prec": "int", "answer": "string"}
_INPUT = "slot INT, qid STRING, kind STRING, places INT, tolerance DECIMAL(37,18), candidate STRING"


def _submission(raw, question):
    """Normalize one bounded UTF-8 object. Invalid submissions become SQL NULL."""
    if type(raw) is not bytes or not 0 < len(raw) <= MAX_ANSWER_BYTES:
        return None
    try:
        doc = json.loads(raw.decode("utf-8"), object_pairs_hook=policy._unique, parse_float=Decimal)
        if type(doc) is not dict or doc.keys() != {"question_id", "answer"} or doc["question_id"] != question["question_id"]:
            return None
        value, kind = doc["answer"], question["answer_type"]
        if kind == "string":
            if type(value) is str and len(value) <= 512 and value.isprintable() and value.strip(" "):
                return value.strip(" ")
        elif type(value) is int or (kind == "number" and type(value) is Decimal):
            n = Decimal(value)
            # A cast must never round a submission across the tolerance boundary.
            if n.is_finite() and -18 <= n.as_tuple().exponent <= n.adjusted() < 19:
                return format(n, "f")
    except (ValueError, InvalidOperation, ReaderError, RecursionError):
        pass
    return None


def _inputs(questions, answers):
    ids, rows = set(), []
    require(isinstance(questions, dict) and questions and isinstance(answers, dict))
    for slug, q in questions.items():
        require(policy.STUDY.fullmatch(slug) and set(q) == {"question_id", "answer_type", "decimals", "source_digest"})
        qid, kind, places = q["question_id"], q["answer_type"], q["decimals"]
        require(policy.STUDY.fullmatch(qid) and qid not in ids and policy.PIN.fullmatch(q["source_digest"])
                and kind in ("integer", "number", "string") and type(places) is int
                and 0 <= places <= (12 if kind == "number" else 0))
        ids.add(qid)
    # Include every selected key even when some or all trials are missing.
    require(all(isinstance(trial, str) and trial and type(pair) is tuple and len(pair) == 2
                for trial, pair in answers.items()))
    missing = questions.keys() - {slug for slug, _ in answers.values()}
    for slot, (slug, raw) in enumerate(chain(answers.values(), ((s, None) for s in missing))):
        q = questions[slug]
        places = q["decimals"]
        rows.append((slot, q["question_id"], q["answer_type"], places, Decimal(f"5e-{places + 1}"), _submission(raw, q)))
    return rows


def _identity(w, name, table_id):
    info = w.tables.get(full_name=name)
    require(info.full_name == name and info.table_id == table_id and info.deleted_at is None
            and info.table_type == catalog.TableType.MANAGED and info.data_source_format == catalog.DataSourceFormat.DELTA
            and not info.browse_only and info.row_filter is None and info.view_definition is None
            and len(info.columns) == len(_COLUMNS) and {c.name for c in info.columns} == _COLUMNS.keys())
    for c in info.columns:
        expected = _COLUMNS[c.name]
        require(c.mask is None and c.type_name == catalog.ColumnTypeName(expected.upper())
                and (c.type_text is None or c.type_text.lower() == expected))


def _head(spark, name):
    from delta.tables import DeltaTable

    row, = DeltaTable.forName(spark, name).history(1).select("version").collect()
    require(type(row.version) is int and row.version >= 0)
    return row.version


# Bind both relations as DataFrames. Even a correct submission must not
# appear as a literal in SQL history. Each joined row exercises the same
# comparison four ways: submission, positive, known wrong, and missing.
# DECIMAL(37,18) leaves one carry digit for exact subtraction in Spark.
_SCORE = r"""
WITH joined AS (
    SELECT /*+ BROADCAST(i) */ i.*, r.prec, r.unit,
           CASE WHEN length(r.answer) <= 512 THEN r.answer END AS gold
    FROM {reference} r JOIN {inputs} i ON cast(r.question_id AS BINARY) = cast(i.qid AS BINARY)
), typed AS (
    SELECT *, CASE WHEN kind <> 'string' AND (kind = 'number' OR instr(gold, '.') = 0)
                  AND regexp_like(gold, r'\A-?(0|[1-9][0-9]{{0,18}})([.][0-9]{{1,18}})?\z')
              THEN try_cast(gold AS DECIMAL(37,18)) END AS expected
    FROM joined
), probes AS (
    SELECT /*+ BROADCAST(p) */ slot, kind, tolerance, gold, expected, probe,
           prec = places AND trim(unit) <> '' AND regexp_like(unit, r'\A[\p{{L}}\p{{M}}\p{{N}}\p{{P}}\p{{S}} ]{{1,512}}\z')
           AND CASE WHEN kind = 'string' THEN trim(gold) <> ''
                        AND regexp_like(gold, r'\A[\p{{L}}\p{{M}}\p{{N}}\p{{P}}\p{{S}} ]{{1,512}}\z')
                    ELSE expected IS NOT NULL END AS valid,
           CASE probe WHEN 0 THEN candidate WHEN 1 THEN
                CASE WHEN kind = 'string' OR expected IS NOT NULL THEN gold END
           WHEN 2 THEN
                CASE WHEN kind = 'string' THEN CASE WHEN trim(gold) = '0' THEN '2' ELSE '0' END
                     WHEN abs(expected) <= 1 THEN '2' ELSE '0' END
           END AS submitted
    FROM typed CROSS JOIN (SELECT 0 AS probe UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3) p
), scored AS (
    SELECT slot, probe, valid, coalesce(CASE kind
        WHEN 'string' THEN cast(trim(gold) AS BINARY) = cast(trim(submitted) AS BINARY)
        WHEN 'integer' THEN expected = try_cast(submitted AS DECIMAL(37,18))
        WHEN 'number' THEN abs(expected - try_cast(submitted AS DECIMAL(37,18))) <= tolerance
    END, false) AS hit
    FROM probes
)
SELECT slot, count(*) AS n, count(CASE WHEN valid AND probe <> 0 AND hit = (probe = 1) THEN 1 END) AS controls,
       count(CASE WHEN probe = 0 AND hit THEN 1 END) = 1 AS correct
FROM scored GROUP BY slot
"""


def _grade(spark, w, profile, questions, version, answers):
    try:
        with _quiet():
            rows = _inputs(questions, answers)
            require(type(profile["protected"]) is list and len(profile["protected"]) == 1
                    and set(profile["grading"]) == {"table_id"})
            name, table_id = profile["protected"][0], profile["grading"]["table_id"]
            require(policy.is_uuid(table_id) and table_id.strip("0-") and name.count(".") == 2
                    and all(policy.IDENT.fullmatch(part) for part in name.split(".")))
            if w is None:
                w = WorkspaceClient(config=Config(auth_type="runtime", http_timeout_seconds=20, retry_timeout_seconds=3))
            _identity(w, name, table_id)
            head = _head(spark, name)
            require(version is None or version == head)
            reference = spark.read.option("versionAsOf", head).table(name)
            types = reference.dtypes
            require(len(types) == len(_COLUMNS) and dict(types) == _COLUMNS)
            inputs = spark.createDataFrame(rows, schema=_INPUT)
            scores = spark.sql(_SCORE, reference=reference, inputs=inputs).collect()
            require(len(scores) == len(rows) and _head(spark, name) == head)
            _identity(w, name, table_id)
            results = {}
            for score in scores:
                require(type(score.slot) is int and 0 <= score.slot < len(rows) and score.slot not in results
                        and score.n == 4 and score.controls == 3 and type(score.correct) is bool)
                results[score.slot] = score.correct
            return head, {trial: results[i] for i, trial in enumerate(answers)}
    except Exception:
        pass
    # Drop SDK/Spark exception context as well as its message.
    raise ReaderError("grader")


def pin_reference(spark, profile, questions: dict[str, dict], *, w=None) -> int:
    """Validate one key and all controls per selected question before dispatch. Pass the verified Job client as w."""
    return _grade(spark, w, profile, questions, None, {})[0]


def matches(spark, profile, questions: dict[str, dict], version: int,
            answers: dict[str, tuple[str, bytes | None]], *, w=None) -> dict[str, bool]:
    """Map trial IDs to booleans at the pinned version. Bad JSON misses. Key, version or control drift aborts."""
    require(type(version) is int and version >= 0, "grader")
    return _grade(spark, w, profile, questions, version, answers)[1]
