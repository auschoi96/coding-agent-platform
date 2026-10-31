-- One-time bootstrap, run after the first `terraform init` against the cap-tfstate Lakebase database (databricks_postgres).
-- The pg backend's setup DDL (CREATE ... IF NOT EXISTS on the states table and its index) requires table ownership, so
-- every identity that runs Terraform must own the state objects. A shared NOLOGIN role owns them, and each applier is a member.
-- Add a GRANT line per developer; cap-ci is a2040092-1d23-4dde-aa65-a4bfeb37f30b (output service_principals.ci).
CREATE ROLE cap_tfstate_owner NOLOGIN;
GRANT cap_tfstate_owner TO "austin.choi@databricks.com";
GRANT cap_tfstate_owner TO "a2040092-1d23-4dde-aa65-a4bfeb37f30b";
ALTER SCHEMA cap_workspace_dev OWNER TO cap_tfstate_owner;
ALTER TABLE cap_workspace_dev.states OWNER TO cap_tfstate_owner;
-- The shared id sequence lives in schema public, where the new owner would need CREATE; grant use instead.
GRANT USAGE, SELECT, UPDATE ON SEQUENCE public.global_states_id_seq TO cap_tfstate_owner;
