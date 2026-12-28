"""Synthetic, offline checks for the trusted reader's SQL boundary."""

import pytest

from cap_harbor.controlled_sql import compile_query

TABLES = ("demo.sales.orders", "demo.sales.items", "demo.metrics.totals")


@pytest.mark.parametrize("source", ["orders", "Sales.Orders", "`demo`.`sales`.`orders`"])
def test_canonical_select(source):
    result = compile_query(f"select o.id, count(*) n from {source} o group by o.id order by n desc limit 5;", TABLES)
    assert result == ("SELECT `o`.`id`, COUNT(*) AS `n` FROM `demo`.`sales`.`orders` AS `o` "
                      "GROUP BY `o`.`id` ORDER BY `n` DESC LIMIT 5")
    assert compile_query(result, TABLES) == result


def test_cte_join_and_predicates():
    sql = """
        WITH filtered AS (
            SELECT id, region FROM orders
            WHERE day >= DATE '2026-01-01' AND status IS NOT NULL AND status NOT IN ('bad', 'late')
        ), amounts AS (
            SELECT f.region, SUM(CASE WHEN i.qty > 0 THEN i.qty * i.price ELSE 0 END) AS gross
            FROM filtered f LEFT JOIN sales.items i ON f.id = i.order_id GROUP BY f.region
        )
        SELECT region, ROUND(gross / NULLIF(SUM(gross) OVER (), 0), 3) AS share
        FROM amounts ORDER BY share DESC
    """
    result = compile_query(sql, TABLES)
    assert "FROM `demo`.`sales`.`orders`" in result and "LEFT JOIN `demo`.`sales`.`items`" in result
    assert "FROM `filtered` AS `f`" in result and "FROM `amounts`" in result
    assert ("WHERE `day` >= CAST('2026-01-01' AS DATE) AND `status` IS NOT NULL "
            "AND `status` NOT IN ('bad', 'late')") in result
    assert compile_query(result, TABLES) == result


@pytest.mark.parametrize("sql", [
    "SELECT `Order Month`, MEASURE(`Net Revenue`) AS net FROM totals GROUP BY ALL ORDER BY net DESC",
    "SELECT DISTINCT x.* FROM (SELECT id FROM orders) x JOIN items i USING (id) WHERE i.name LIKE 'A%'",
    "SELECT region, COUNT(DISTINCT id), AVG(ABS(amount)) FROM orders GROUP BY 1 HAVING COUNT(*) > 1",
    "SELECT o.id FROM orders o WHERE EXISTS (SELECT 1 FROM items i WHERE i.order_id = o.id)",
    "SELECT date_trunc('month', date), CAST(amount AS DECIMAL(12,2)) FROM orders ORDER BY date",
    "SELECT ROW_NUMBER() OVER (PARTITION BY region ORDER BY id) AS rn FROM orders QUALIFY rn = 1",
    "SELECT SUM(qty) OVER (ORDER BY id ROWS BETWEEN 2 PRECEDING AND CURRENT ROW) FROM items",
    "SELECT * FROM orders WHERE id IN (SELECT order_id FROM items) AND region = 'North & West'",
])
def test_analytics_round_trip(sql):
    result = compile_query(sql, TABLES)
    assert "`demo`." in result
    assert compile_query(result, TABLES) == result


def test_short_names_must_be_unique():
    tables = TABLES + ("demo.other.orders", "second.sales.items")
    assert compile_query("SELECT * FROM other.orders", tables) == "SELECT * FROM `demo`.`other`.`orders`"
    for source in ("orders", "sales.items", "other.items", "another.sales.orders"):
        with pytest.raises(ValueError):
            compile_query("SELECT * FROM " + source, tables)


@pytest.mark.parametrize("sql", [
    "", "SELECT 1", "DELETE FROM orders", "SHOW TABLES", "SELECT * FROM orders; SELECT * FROM items",
    "SELECT * FROM orders;;", "SELECT * FROM orders --comment", "SELECT /*+ BROADCAST(o) */ * FROM orders o",
    "/*comment*/ SELECT * FROM orders", "SELECT * FROM orders; /*comment*/", "SELECT id, FROM orders",
    "SELECT * FROM orders GROUP BY", "SELECT * FROM orders WHERE id IN ()", "SELECT * FROM orders trailing text",
    "SELECT * FROM orders UNION ALL SELECT * FROM items", "SELECT * FROM orders VERSION AS OF 1",
    "SELECT * FROM orders TABLESAMPLE(1 PERCENT)", "SELECT * EXCEPT(id) FROM orders",
    "SELECT * FROM demo.information_schema.tables", "SELECT * FROM system.access.audit",
    "SELECT _metadata.file_path FROM orders", "SELECT `_metadata` FROM orders", "SELECT session.x FROM orders",
    "SELECT * FROM delta.`/data`", "SELECT * FROM read_files('file')", "SELECT * FROM identifier('orders')",
    "SELECT * FROM `demo.sales.orders`", "SELECT * FROM demo..orders", "SELECT * FROM orders()",
    "SELECT * FROM orders JOIN hidden h ON h.id = orders.id", "SELECT (SELECT id FROM hidden) FROM orders",
    "WITH x AS (SELECT * FROM hidden) SELECT * FROM orders", "WITH x AS (SELECT * FROM x) SELECT * FROM x",
    "WITH x AS (SELECT * FROM y), y AS (SELECT * FROM orders) SELECT * FROM x",
    "WITH x AS (SELECT * FROM orders) DELETE FROM items", "SELECT * FROM orders WHERE id IN (SELECT id FROM hidden)",
    "SELECT current_user() FROM orders", "SELECT input_file_name() FROM orders", "SELECT custom(id) FROM orders",
    "SELECT demo.sales.sum(amount) FROM orders", "SELECT cnt FROM orders ORDER BY custom(cnt)",
    "SELECT MEASURE(*) FROM totals", "SELECT MEASURE(x+y) FROM totals", "SELECT MEASURE(x,y) FROM totals",
    "SELECT * FROM orders WHERE region = :region", "SELECT 'a''b' FROM orders", "SELECT 'unterminated FROM orders",
    "SELECT " + "(" * 50 + "x" + ")" * 50 + " FROM orders",
    "SELECT " + "x+" * 80 + "1 FROM orders", "SELECT " + "x," * 600 + "y FROM orders",
    "SELECT '" + "a" * 17000 + "' FROM orders",
], ids=lambda sql: sql[:70])
def test_refuses_without_diagnostics(sql, caplog):
    with pytest.raises(ValueError, match="^Query refused$") as error:
        compile_query(sql, TABLES)
    assert error.value.__context__ is None
    assert not caplog.records

