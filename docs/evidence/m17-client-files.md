# Evidence: each environment's client files rendered from its config (M17 PR-1b, 2026-11-21)

**In one sentence:** the Claude Code routing, MCP allowlist and tracing drop-ins and the Codex managed config and model catalog of an
environment are rendered by Terraform from `config/<env>/coding-agent-config.json` and `kit.yaml`, so a new environment no longer
copies `policies/*/dev/` and edits it by hand, a workspace-mode change set (which may touch `config/<env>/**` only) can change them, and
dev's five files render byte for byte as they were.

## Why
- Quickstart step 2 copied `policies/{claude,claude/tracing,codex}/dev`, substituted the catalog, host and kit folder with perl, stripped
  dev's extra model from the drop-in with jq, and a leftover check caught what the copy missed.
- In workspace mode (M17), change sets may touch only `config/<env>/**` and a few eval paths; `policies/**` is release code. So an
  environment's own drop-ins have to follow from its config.

## The change
- `infra/terraform/workspace/modules/client-files`: no providers and no data sources. It reads `kit.yaml` (`workspace_host`, `catalog`,
  the new required `kit_folder`, the new optional `model_labels`) and the coding-agent config (each agent's models and defaults, the MCP
  servers), and renders literal templates (key order as dev's files; `jsonencode` would sort keys and change the bytes). Codex's catalog
  entry comes from a template per backing model (the kit ships GPT-6.1 Sol's), found through `bundles/core`'s model service routes
  (the shared ones and the environment's own target only); a Codex service on another model fails the plan with its name
  (`docs/gaps.md`, gap 39). MCP server names become bare TOML table keys in Codex's config, so a name with other characters than
  letters, digits, `_`, `-` and `.`, or two names that collide once dots become dashes, also fails the plan with the name.
- `clients.tf` publishes the rendered files under the same volume paths (`databricks_file.clients`, same addresses), and the change
  manifest takes their md5s, so `wait_for_deploy.py`, the installer, MDM and the eval Jobs read them unchanged.
- A rendered file's text goes to the provider marked sensitive, and its `md5` is set, so the text plan (and the pull request's plan
  comment) shows a change as the file's md5, as it did for a repository file. The JSON plan still carries the text, as the state does;
  it holds no secrets. The first CI plan of this PR printed the text: dev's Codex catalog is ~117 KB in base64, and that one line
  stopped dflook's plan text (`bufio.Scanner: token too long`, Go's 64 KB line limit), so the plan comment had no `Plan:` line (the
  fifth file's entry was cut off) and `cap_obs.ci_runs` recorded no counts for the run.
- `policies/claude/dev`, `policies/claude/tracing/dev` and `policies/codex/dev` are deleted.
- CI renders the same way (`.github/actions/render-client-files`: `terraform init` and `terraform console`, then `jq`): config-check
  parses the rendered drop-ins and Codex TOML (M16's hand-off from #156) and checks them against the config; policy-accept and probes
  build the client image from the render. The render stops with an error naming what it can't render, as Terraform's plan does (checked
  with dev's Codex pointed at `coding_opus`).

## Proof (2026-11-21, from this branch on `44f4bce`)
- **Byte identity:** dev's five rendered files equal the committed files at `80907a9`: the module's test pins their md5s
  (`f88c947c…`, `295783fe…`, `92a03d15…`, `376e4f79…`, `fd23f74c…`), and the CI render path (console, then `jq -j`) reproduced the
  same bytes. A one-byte change to a template fails the test.
- **Plan of dev, as cap-ci:** `Plan: 0 to add, 5 to change, 0 to destroy`: the five files go from `source` to `content_base64` in
  place (shown as `(sensitive value)`; the longest plan line is 270 characters), with unchanged md5s, and the change manifest
  (`databricks_file.change_manifest`) doesn't change, so dev's on-change eval doesn't run. The plan after the apply is expected to be
  "No changes". This is a local plan; dflook's own formatting of it, and the run's counts in `cap_obs.ci_runs`, are shown by this pull
  request's CI run after the change.
- **Known answers:** the module's 11 runs (byte identity; a missing label derived from the name; labels from `kit.yaml`, with quotes
  escaped; two MCP servers in both harnesses' files; no Codex agent, no Codex files; an uncovered Codex service listed and not
  rendered; an MCP name TOML can't hold, and two that collide; routes read from the environment's own target only, for dev and for
  another environment; a service both harnesses list), plus the workspace module's 37 kit.yaml runs with the new keys. config-check's steps pass on the rendered tree.

## Limits
- A Codex service on a backing model other than GPT-6.1 Sol needs that model's catalog entry template first.
- The rendered files are tested by Terraform tests and config-check; the client image built from them is tested by policy-accept and
  the probes when this merges, on the self-hosted runner.
