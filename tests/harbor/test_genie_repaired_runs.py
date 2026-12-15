"""Exercise the shipped Genie examples offline with timestamps in epoch seconds."""

import math
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
import yaml


def statement(number):
    path = Path(__file__).resolve().parents[2] / "bundles/telemetry/resources/genie_value.yml"
    space = yaml.safe_load(path.read_text())["resources"]["genie_spaces"]["value_what_improved"]
    examples = space["serialized_space"]["instructions"]["example_question_sqls"]
    sql, = next(e["sql"] for e in examples if e["id"] == f"b1{number:030d}")
    for source, target in (
        ("${var.catalog}.cap_obs.", ""),
        ("${var.catalog}.cap_evals.", ""),
        ("${var.environment}", "prod"),
        ("current_timestamp()", "10000000"),
        ("INTERVAL 90 DAYS", "7776000"),
        ("INTERVAL 30 DAYS", "2592000"),
        ("INTERVAL 7 DAYS", "604800"),
        ("array_join(array_sort(collect_set(job)), ', ')", "group_concat(DISTINCT job)"),
        ("count_if(", "sum("),
        # Each fixture change has exactly one approval.
        (" QUALIFY row_number() OVER (PARTITION BY change_id, env ORDER BY _metadata.row_commit_version DESC) = 1", ""),
        ("GROUP BY ALL", "GROUP BY 1,2,3,4,5,6,7,8,9"),
    ):
        sql = sql.replace(source, target)
    return sql


class Percentile:
    def __init__(self):
        self.values = []

    def step(self, value, fraction):
        self.values.append(value)
        self.fraction = fraction

    def finalize(self):
        return sorted(self.values)[math.ceil(len(self.values) * self.fraction) - 1]


@pytest.fixture
def db():
    with closing(sqlite3.connect(":memory:")) as conn:
        conn.create_function("unix_timestamp", 1, lambda timestamp: timestamp)
        conn.create_aggregate("percentile_approx", 2, Percentile)
        conn.executescript("""
            CREATE TABLE harbor_gate_results(run_id, gated_at, suite, harness, model,
                                             verdict, pass_at_1, delta, est_list_cost_per_success);
            INSERT INTO harbor_gate_results VALUES
                ('repair', 9400000, 'kit','cli','m','Safe', 0.9, 0, NULL),
                ('repair', 9200000, 'kit','cli','m','Worse', 0.5,-0.4, 3),
                ('repair', 9300000, 'kit','cli','m','Safe', 0.9, 0, NULL),
                ('single', 9400000, 'kit','cli','m','Better', 1, 0.1, 2),
                ('tie', 9200000, 'kit','cli','m','Safe', 1, 0, 1),
                ('tie', 9400000, 'kit','cli','m','Broken', 0,-1, NULL),
                ('tie', 9400000, 'kit','cli','m','Better', 1, 0.1, 2);
        """)
        yield conn


def test_deployments(db):
    db.executescript("""
        CREATE TABLE ci_runs(recorded_at, workflow, run_id, job, commit_sha, change_id, event, conclusion);
        INSERT INTO ci_runs VALUES
            (9600000,'deploy',1,'app','abc','a','push','success'),
            (9500000,'deploy',2,'app','def','b','push','success'),
            (9400000,'deploy',3,'app','ghi','c','push','success');
        CREATE TABLE change_approvals_v1(change_id, env, verdict_id, note);
        INSERT INTO change_approvals_v1 VALUES
            ('a','prod','repair','ok'), ('b','prod','tie','ok'), ('c','prod','missing','ok');
        CREATE TABLE agent_session_costs(client_session_id, started_at, est_list_cost, requester_type);
        INSERT INTO agent_session_costs VALUES ('s1',9700000,2,'USER'), ('s2',9800000,2,'USER');
    """)
    assert [row[4:] for row in db.execute(statement(1))] == [
        ("repair", "Safe", 0.9, 0, None, 2, 4),
        ("tie", None, None, None, None, 2, 4),
        ("missing", None, None, None, None, 2, 4),
    ]


def test_latency(db):
    db.executescript("""
        CREATE TABLE harbor_trials(run_id, started_at, finished_at, reward_valid);
        INSERT INTO harbor_trials VALUES
            ('repair',9100000,9100010,true), ('single',9100000,9100040,true),
            ('single',9100100,9100160,true), ('tie',9100000,9100900,true);
    """)
    assert db.execute(statement(6)).fetchall() == [("kit", "cli", "m", 40, 60, 3)]
