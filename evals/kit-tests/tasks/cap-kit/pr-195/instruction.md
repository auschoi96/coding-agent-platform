During a fresh `bootstrap` install in `ops/cap_kit_ops/deploy.py`, when a workspace already has a published coding-agent config, `import_config()` runs `terraform state list -no-color` before the first apply to check whether `restful_resource.coding_agent_config` is already in state. On a brand-new environment with no Terraform state snapshot yet, Terraform 1.17.1 exits with code 1 and prints `"No state file was found!"`, causing `bootstrap` to abort.

Fix `state_addresses()` in `ops/cap_kit_ops/deploy.py`:
- Add a parameter `missing_is_empty: bool = False` to `state_addresses(step, missing_is_empty=False)`.
- When `terraform state list` exits non-zero, if `missing_is_empty` is True and `"No state file was found!"` appears in stdout + stderr, return an empty `set()`.
- Otherwise keep logging `terraform_<step>` with `ok=False` and returning `None`.
- Pass `missing_is_empty=True` ONLY from `import_config()` during bootstrap; leave `remove` mode's call with the default `missing_is_empty=False` so a removal still stops if state cannot be read.

The repository is in /app.
