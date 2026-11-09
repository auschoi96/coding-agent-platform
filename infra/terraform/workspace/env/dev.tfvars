# Values for the dev workspace (the kit's own). Pass with -var-file=env/dev.tfvars; an adopter adds env/<environment>.tfvars
# with their own values and config/<environment>/. CI passes this file to plan and apply (.github/workflows/terraform-workspace.yml).

catalog            = "austin_choi_coding_agent_sandbox"
environment        = "dev"
workspace_id       = "7474652013941669"
account_id         = "0d26daa6-5e44-4c97-a497-ef015f91254a"
eval_job_deployers = ["users/austin.choi@databricks.com"]
warehouse_id       = "ade5140aff651f9c"
obs_readers        = ["austin.choi@databricks.com"]
eval_readers       = ["austin.choi@databricks.com"]
# Empty in dev: the developer owns the org services here (until development ends; gap 46), so needs no grant, and cap-ci can't
# grant on a service it neither owns nor MANAGEs (2026-11-04: "does not have MANAGE on MODEL_SERVICE"). In a fresh install cap-ci
# owns the services and grants them to this list.
model_service_users = []
workspace_host      = "https://fe-sandbox-serverless-sandbox-q5b80g.cloud.databricks.com"
ci_client_id        = "78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2"
probe_client_id     = "d9b79295-978f-42ea-b193-67709b4e42b8"
eval_client_id      = "6928a414-d702-4592-8a7a-d52d0b5cbae7"

image_publisher_client_id = "e27f1726-03bc-4a34-8e37-72436628a07f"
provisioning_client_id    = "cc63f8c8-b32c-41ff-87fa-8b4c7c31ffc0"
