-- One-time bootstrap, run after the first `terraform init` against the cap-tfstate Lakebase database (databricks_postgres).
-- The pg backend's setup DDL (CREATE ... IF NOT EXISTS on the states table and its index) requires table ownership, so
-- every identity that runs Terraform must own the state objects. A shared NOLOGIN role owns them, and each applier is a member.
-- Needed only when more than one identity runs Terraform (README, "State"). The names below are the kit's own workspace's: replace them
-- with your appliers (a GRANT line per user, and cap-ci's application ID, output service_principals.ci). Run with psql -v ON_ERROR_STOP=1.
CREATE ROLE cap_tfstate_owner NOLOGIN;
GRANT cap_tfstate_owner TO "austin.choi@databricks.com";
GRANT cap_tfstate_owner TO "78e2dd54-eb45-43ba-9ca2-4fe3f8ec7bf2";
ALTER SCHEMA cap_workspace_dev OWNER TO cap_tfstate_owner;
ALTER TABLE cap_workspace_dev.states OWNER TO cap_tfstate_owner;
-- The shared id sequence lives in schema public, where the new owner would need CREATE; grant use instead.
GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.global_states_id_seq TO cap_tfstate_owner;
