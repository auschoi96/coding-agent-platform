Fix three usability issues in `ops/bootstrap.py`:
1. In `prepare` mode, validate the `warehouse` widget (present and readable via `client.warehouses.get(warehouse)`) before creating service principals, grants, or secrets — not only later during `env_inputs()`. Share one helper (`typed_warehouse(client, widgets)`) between both call sites. `check` mode must still read and report without stopping early on an empty warehouse before `env_inputs`.
2. When the typed `release` anchor fails the 64-lowercase-hex check, if it contains a 64-character lowercase hex run and is longer than 64 characters:
   - If the stray characters outside the 64-hex run contain any lowercase hex character `[0-9a-f]`, report the total character count (e.g. `it's 65 characters, not 64`) since a stray hex digit cannot be unambiguously placed on either end.
   - Otherwise, report the exact stray text before and after the 64-hex run (e.g. `it has ... before it and ... after it`).
   Include `"and nothing else"` in the anchor error message.
3. Update the top-of-notebook markdown step 0 note to mention that importing a new release's notebook over the existing one resets the widgets so the admin should type them again.

The repository is in /app.
