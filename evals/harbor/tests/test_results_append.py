"""cap_harbor.results.append against a fake Spark session: skip mode (the backfill re-records runs already in the table) and fresh mode
(the harbor task's first write, which refuses a run that already has rows)."""

from types import SimpleNamespace

import pytest
from cap_harbor.results import append


class FakeSpark:
    """Just enough of SparkSession for append: sql() on the trial IDs, table().schema, createDataFrame().write.mode().saveAsTable()."""

    def __init__(self, existing: list[str], columns: tuple[str, ...] = ("run_id", "trial_id", "reward")):
        self.existing = existing
        self.columns = columns
        self.written: list[tuple] = []

    def sql(self, query, args):
        return SimpleNamespace(collect=lambda: [SimpleNamespace(trial_id=t) for t in self.existing])

    def table(self, name):
        return SimpleNamespace(schema=SimpleNamespace(fieldNames=lambda: list(self.columns)))

    def createDataFrame(self, data, schema):  # noqa: N802 - Spark's name
        spark = self

        class Writer:
            def mode(self, _):
                return self

            def saveAsTable(self, _):  # noqa: N802 - Spark's name
                spark.written.extend(data)

        return SimpleNamespace(write=Writer())


ROWS = [{"run_id": "job-1", "trial_id": "a", "reward": 1.0}, {"run_id": "job-1", "trial_id": "b", "reward": 0.0}]


def test_skip_mode_appends_only_new_trials():
    spark = FakeSpark(existing=["a"])
    assert append(spark, "t", ROWS) == 1
    assert spark.written == [("job-1", "b", 0.0)]


def test_fresh_mode_writes_everything_into_an_empty_run():
    spark = FakeSpark(existing=[])
    assert append(spark, "t", ROWS, fresh=True) == 2
    assert [r[1] for r in spark.written] == ["a", "b"]


def test_fresh_mode_refuses_a_run_that_already_has_rows():
    # A row written before the task's own write, for example by a trial that could write the table, must not stand for that trial.
    spark = FakeSpark(existing=["b"])
    with pytest.raises(RuntimeError, match="already has 1 rows for this run"):
        append(spark, "t", ROWS, fresh=True)
    assert spark.written == []


def test_fresh_mode_refuses_even_a_row_for_a_trial_this_run_does_not_have():
    spark = FakeSpark(existing=["z"])
    with pytest.raises(RuntimeError):
        append(spark, "t", ROWS, fresh=True)


def test_no_rows_writes_nothing():
    assert append(FakeSpark(existing=["a"]), "t", [], fresh=True) == 0


def test_a_column_the_table_lacks_is_refused():
    spark = FakeSpark(existing=[], columns=("run_id", "trial_id"))
    with pytest.raises(RuntimeError, match="no column for"):
        append(spark, "t", ROWS)
