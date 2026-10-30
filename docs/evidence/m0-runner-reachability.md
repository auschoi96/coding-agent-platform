# M0 evidence — GitHub-hosted runner reachability (2026-10-30)

Workflow: `.github/workflows/reachability.yml` (removed in plan v3 because it contained shell logic; the file is preserved in commit `8b24214`), run `41093306589` (https://github.com/auschoi96/coding-agent-platform/actions/runs/41093306589).

```
runner egress IP: 104.209.5.162
HTTP 401
result=reachable
```

An unauthenticated request from an `ubuntu-latest` GitHub-hosted runner reached the dais-demo front end and got `401` (auth required), not an IP-access-list rejection. dais-demo's `fevm-managed-allowlist-DoNotModify` list admitted this runner's egress IP.

Caveats:
- One sample. GitHub-hosted runner egress IPs vary per run, so every deploy job starts with an authenticated `databricks current-user me` and fails fast with a clear message if the IP is blocked.
- Customer workspaces with strict IP access lists or Private Link usually need self-hosted runners (or GitHub larger runners with static IPs). The customer docs cover both paths.
