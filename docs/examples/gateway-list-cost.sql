-- Optional Databricks SQL. Bind workspace_id as String and both dates as Date.
-- Includes start_date and excludes end_date. Keep currencies separate.
-- Based on infra/terraform/workspace/t0/gateway_cost_daily.sql.tftpl.
SELECT
  u.usage_date,
  u.billing_origin_product,
  p.currency_code,
  sum(u.usage_quantity) AS dbus,
  sum(u.usage_quantity * p.pricing.effective_list.default) AS list_cost,
  count_if(p.pricing.effective_list.default IS NULL) AS unpriced_rows
FROM system.billing.usage u
LEFT JOIN system.billing.list_prices p
  ON p.sku_name = u.sku_name
  AND p.cloud = u.cloud
  AND p.usage_unit = u.usage_unit
  AND u.usage_end_time > p.price_start_time
  AND (p.price_end_time IS NULL OR u.usage_end_time <= p.price_end_time)
WHERE u.workspace_id = :workspace_id
  AND u.usage_date >= :start_date
  AND u.usage_date < :end_date
  AND (u.billing_origin_product = 'AI_GATEWAY' OR u.usage_metadata.ai_gateway.endpoint_name IS NOT NULL)
GROUP BY ALL
ORDER BY u.usage_date, u.billing_origin_product, p.currency_code
