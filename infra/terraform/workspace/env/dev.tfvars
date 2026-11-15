# Values for the dev workspace (the kit's own). Pass with -var-file=env/dev.tfvars; an adopter adds env/<environment>.tfvars
# with their own values and config/<environment>/. CI passes this file to plan and apply (.github/workflows/terraform-workspace.yml).

catalog            = "austin_choi_coding_agent_sandbox"
environment        = "dev"
workspace_id       = "7474652437380126"
account_id         = "0d26daa6-5e44-4c97-a497-ef015f91254a"
eval_job_deployers = ["users/austin.choi@databricks.com"]
warehouse_id       = "c51258c6910dccd9"
obs_readers        = ["austin.choi@databricks.com"]
# The workspace's unified trace table. In dev it lives in another user's catalog; account users can't read it, so Austin granted cap-ci and
# cap-eval USE_CATALOG, USE_SCHEMA and SELECT (2026-11-14). Its owner, not the kit, controls access and retention.
trace_table  = "tyosi_genie_trace_catalog.genie_traces.unity_gateway_otel_spans"
eval_readers = ["austin.choi@databricks.com"]
# Since the move to this workspace (2026-11-14) cap-ci creates every service through bundles/core, owns it and grants all of them to this
# list, as in a fresh install (gap 46 no longer applies here).
model_service_users            = ["austin.choi@databricks.com"]
developer_owned_model_services = []
extra_model_services           = ["coding_opus"]

workspace_host  = "https://fe-sandbox-harness-deployment-admin-test.cloud.databricks.com"
ci_client_id    = "78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2"
probe_client_id = "d9b79295-978f-42ea-b193-67709b4e42b8"
eval_client_id  = "6928a414-d702-4592-8a7a-d52d0b5cbae7"

image_publisher_client_id = "e27f1726-03bc-4a34-8e37-72436628a07f"
provisioning_client_id    = "cc63f8c8-b32c-41ff-87fa-8b4c7c31ffc0"

# Records kit SP secret expiry for the command center when minting (command_center.tf).
secret_recorders = ["austin.choi@databricks.com"]

# The command center app (bundles/admin): its service principal gets read-only grants on cap_gateway (command_center.tf).
admin_app_name = "cap-admin"
