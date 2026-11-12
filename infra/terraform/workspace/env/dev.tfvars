# Values for the dev workspace (the kit's own). Pass with -var-file=env/dev.tfvars; an adopter adds env/<environment>.tfvars
# with their own values and config/<environment>/. CI passes this file to plan and apply (.github/workflows/terraform-workspace.yml).

catalog            = "austin_choi_coding_agent_sandbox"
environment        = "dev"
workspace_id       = "7474652013941669"
account_id         = "0d26daa6-5e44-4c97-a497-ef015f91254a"
eval_job_deployers = ["users/austin.choi@databricks.com"]
warehouse_id       = "ade5140aff651f9c"
obs_readers        = ["austin.choi@databricks.com"]
# The workspace's unified trace table. In dev it lives in another user's catalog (Austin, 2026-11-10: "use this ... since that's where
# it is located"), which account users can read, so cap-ci needs no grant; its owner, not the kit, controls access and retention.
trace_table  = "uagw_test_demo_catalog.uagw.unity_gateway_otel_spans"
eval_readers = ["austin.choi@databricks.com"]
# The developer owns dev's three kit services (until development ends; gap 46), so needs no grant there, and cap-ci can't grant on a
# service it neither owns nor MANAGEs (2026-11-04: "does not have MANAGE on MODEL_SERVICE"): they're listed as developer-owned. The
# extra services are cap-ci's (bundles/core resources/model_services_dev.yml), so the developer gets EXECUTE on those only. In a fresh
# install cap-ci owns every service and grants all of them to this list.
model_service_users            = ["austin.choi@databricks.com"]
developer_owned_model_services = ["coding_default", "coding_fast", "coding_codex"]
extra_model_services           = ["coding_opus"]

workspace_host  = "https://fe-sandbox-serverless-sandbox-q5b80g.cloud.databricks.com"
ci_client_id    = "78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2"
probe_client_id = "d9b79295-978f-42ea-b193-67709b4e42b8"
eval_client_id  = "6928a414-d702-4592-8a7a-d52d0b5cbae7"

image_publisher_client_id = "e27f1726-03bc-4a34-8e37-72436628a07f"
provisioning_client_id    = "cc63f8c8-b32c-41ff-87fa-8b4c7c31ffc0"

# Records kit SP secret expiry for the command center when minting (command_center.tf).
secret_recorders = ["austin.choi@databricks.com"]

# The command center app (bundles/admin): its service principal gets read-only grants on cap_gateway (command_center.tf).
admin_app_name = "cap-admin"
