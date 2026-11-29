# M6 Evidence: `cap-kit` Custom-Task Cycle (`coding-agent-platform`)

> [!IMPORTANT]
> **M6 decision comparison caveats (read first):**
> 1. **Separate runs ~2 hours apart:** The original 2-arm run (`102040913534315`) completed `current` (`coding_default`, `claude-sonnet-5-5`) cleanly (`30/30`) and timed out on `fast` at `7,210 s`; `fast` (`coding_fast`, `claude-haiku-5-5`) therefore ran standalone in `781489851297756` about 2 hours later (`11:03Z`–`12:27Z` vs `13:06Z`–`14:36Z`, zero deploys between them).
> 2. **Not gate-backed (`Incomplete`):** `gate` returned `verdict = incomplete` (`17 of 30` planned trials valid, under the 80% floor) because `13` trials (`43.3%`) fell back to `claude-sonnet-5`. The recommendation in Section 5 is therefore drawn from the per-task table of pure non-fallback trials and is explicitly **not gate-backed**; rollout remains the admin's decision.

## 1. Shared base image & pin parity (local verification)

- **Base image Dockerfile:** `evals/kit-tests/tasks/cap-kit/base-image/Dockerfile` (`cap-kit/py312-base:2026-11-28`, `linux/amd64` `sha256:ce35142852ab4f286ef0e1e84f9c1a838a5ebf07919cfe9ee48f8ec2bc5c3691`; derived `-sandbox` copy `sha256:76bbde0112fd97ab1651d02444a11352aaff3b1f098dccd788bd06916b33b6c7`, `linux/amd64`, 355,989,884 bytes).
- **Installed pins:** Ubuntu 24.04 (`linux/amd64` `sha256:f299af19e897...`), Python 3.12 (`/opt/cap-venv` first on `PATH`), `harbor @ git+https://github.com/harbor-framework/harbor@3cb627394b95d3ae605f31e0d694edf508cf4b7b`, `litellm==1.106.6` (downloaded via `pip download --no-deps --only-binary=:all:`, verified against `LITELLM_SHA256=ec3cae6c87971657c9ae905b6d23aef456e979c8848f22bbc5096a31e1a1da4d` on `x86_64` / `af0b6f4a3df53194b74188a972f103f41ee5ed86afeefc7d9a1ea40156cc0f2e` on `aarch64`, and checked for zero `.pth` files inside the wheel before installation), `databricks-sdk==0.168.0`, `pyyaml==6.0.3`, `pytest==8.4.2`, `ruff==0.15.0`, `terraform 1.17.1` (SHA-256 verified against `ops/cap_kit_ops/tools.json` for `linux_amd64` and official HashiCorp `SHA256SUMS` for `linux_arm64`), `jq`, `perl`, `bash`, `git`, `patch`.
- **`.pth` build guard & allowlist:** `base-image/Dockerfile` runs `find /opt/cap-venv -name '*.pth'` after installation and exits 1 if any `.pth` file exists. **Allowlist: empty (`[]`, zero `.pth` files permitted); `find /opt/cap-venv -name '*.pth'` returns 0 files in `sha256:76bbde0112fd`.**
- **Pin-parity CI test:** `evals/harbor/tests/test_cap_kit_pins.py` — fails if any pin drifts from `.github/workflows/ops-tests.yml`, `.github/workflows/evals-tests.yml`, `bundles/evals/resources/jobs.yml`, or `ops/cap_kit_ops/tools.json`, or if `LITELLM_SHA256` / the `.pth` guard is removed.
- **Sandbox env replay check:** Verified inside `sha256:76bbde0112fd` (`linux/amd64`) that `/etc/sandbox-image.env` contains only 5 clean lines (`DEBIAN_FRONTEND`, `HARBOR_TELEMETRY=0`, `LITELLM_LOCAL_MODEL_COST_MAP=True`, `PATH=/opt/cap-venv/bin:...`, `PIP_DISABLE_PIP_VERSION_CHECK=1`, zero `PIP_INDEX_URL`, zero secrets) and sourcing it from `env -i bash` resolves `python3 -I` to `/opt/cap-venv/bin/python3` with all pinned packages importable plus `terraform v1.17.1`, `ruff 0.15.0`, `jq-1.7`, `node v22.23.4`, `npm 10.9.9`, `ripgrep 14.1.0`, `pgrep 4.0.4`.
- **Build-arg history note:** `docker history` on `sha256:76bbde0112fd` records the build-time `PIP_INDEX_URL=https://pypi-proxy.dev.databricks.com/simple` argument used behind the corporate PyPI mirror (an internal hostname, not a secret; never persisted into image `ENV` or `/etc/sandbox-image.env`). Because this image is pushed only to dev's UC container registry (`austin_choi_coding_agent_sandbox.cap_images`), the owner accepted it; never pass `PIP_INDEX_URL` for any image an adopter receives.

### `/opt/cap-venv/bin/pip freeze` (`sha256:76bbde0112fd`, `linux/amd64`, 129 packages)

```text
aiofile==3.12.3
aiohappyeyeballs==2.7.1
aiohttp==3.14.5
aiosignal==1.4.0
annotated-doc==0.0.7
annotated-types==0.8.0
anyio==4.16.0
attrs==26.1.0
Authlib==1.9.10
beartype==0.23.1
boto3==1.44.10
botocore==1.44.10
cachetools==8.0.2
caio==0.12.10
certifi==2026.11.20
cffi==2.1.1
charset-normalizer==3.5.3
click==8.5.1
cryptography==50.0.2
cyclopts==5.5.2
databricks-sdk==0.168.0
deprecation==2.1.0
dirhash==0.5.0
distro==1.9.0
dnspython==2.9.2
docstring_parser==0.18.0
email-validator==2.4.0
exceptiongroup==1.3.2
fastapi==0.165.0
fastmcp==4.2.5
fastmcp-slim==4.2.5
fastuuid==0.14.0
filelock==3.32.7
frozenlist==1.8.0
fsspec==2026.9.0
google-auth==2.63.1
griffelib==2.4.1
h11==0.16.0
h2==4.4.1
harbor @ git+https://github.com/harbor-framework/harbor@3cb627394b95d3ae605f31e0d694edf508cf4b7b
hf-xet==1.8.0
hpack==4.2.0
httpcore==1.0.9
httpcore2==2.16.2
httpx==0.28.1
httpx2==2.16.2
huggingface_hub==1.33.0
hyperframe==6.1.0
idna==3.20
importlib_metadata==8.9.0
iniconfig==2.3.1
Jinja2==3.1.6
jiter==0.19.0
jmespath==1.1.0
joserfc==1.8.0
jsonref==1.1.0
jsonschema==4.26.0
jsonschema-path==0.5.0
jsonschema-specifications==2025.9.1
litellm @ file:///tmp/w/litellm-1.106.6-cp310-abi3-manylinux_2_28_x86_64.whl#sha256=ec3cae6c87971657c9ae905b6d23aef456e979c8848f22bbc5096a31e1a1da4d
markdown-it-py==4.3.0
MarkupSafe==3.0.4
mcp==2.3.0
mcp-types==2.3.0
mdurl==0.1.2
multidict==7.2.1
openai==2.54.0
openapi-pydantic==0.6.0
opentelemetry-api==1.45.2
packaging==26.4
pathable==0.6.0
pathspec==1.1.1
platformdirs==4.14.8
pluggy==1.7.0
postgrest==2.34.1
propcache==0.5.4
protobuf==7.36.2
py-key-value-aio==0.5.0
pyasn1==0.6.5
pyasn1_modules==0.4.2
pycparser==3.12
pydantic==2.14.4
pydantic-settings==2.16.3
pydantic_core==2.50.5
Pygments==2.21.0
PyJWT==2.15.1
pyperclip==1.11.0
pytest==8.4.2
python-dateutil==2.9.0.post0
python-dotenv==1.2.4
python-multipart==0.0.34
PyYAML==6.0.3
realtime==2.34.1
referencing==0.37.0
regex==2026.11.23
requests==2.34.2
rich==15.0.0
rich-rst==2.2.0
rpds-py==2026.9.1
ruff==0.15.0
s3transfer==0.19.3
scantree==0.0.4
semver==3.1.2
shellingham==1.5.4
shortuuid==1.0.13
six==1.17.0
sniffio==1.3.1
sse-starlette==3.7.1
starlette==1.10.0
storage3==2.34.1
supabase==2.34.1
supabase-auth==2.34.1
supabase-functions==2.34.1
tenacity==9.2.1
tiktoken==0.14.0
tokenizers==0.23.3
toml==0.10.2
tqdm==4.70.1
truststore==0.10.5
typer==0.29.2
typing-inspection==0.4.5
typing_extensions==4.16.0
uncalled-for==0.6.2
urllib3==2.8.0
uvicorn==0.54.0
watchfiles==1.3.0
websockets==15.0.1
yarl==1.25.1
zipp==4.1.2
```

## 2. Candidate selection & archive hygiene

- **Pre-check across 26 candidate PRs (20 primary + 6 backups):** **24/26 passed** base-fail / oracle-pass against the slim `BASE_SHA` archive (all 13 `ops/` PRs passed; 5 of 7 primary `evals/` PRs + both `evals/` backups passed). Swapped in approved backups `#194` and `#220` for `#215` and `#237` (each had 1 test failure on the slim archive).
- **Archive exclusions:** Every task's `environment/repo.tar.gz` (570–840 KB) is built from `git archive <base_sha>` excluding `docs/evidence/`, `docs/architecture.png`, `evals/kit-tests/`, `AGENTS.md`, and `.claude/`, initialized as one fresh `base` git commit with no history and no remote. Real `config/*/kit.yaml` is excluded completely from the 7 `evals/` archives and sanitized in the 13 `ops/` archives (personal emails, workspace/account/warehouse IDs, and non-test SP UUIDs replaced with synthetic placeholders so `modules/bundle-vars` stays schema-valid; enforced by `evals/harbor/tests/test_cap_kit_pins.py`).
- **Integrity guards:**
  - Every task sets `[metadata] kit_repo = true` and `source_repo = "https://github.com/auschoi96/coding-agent-platform"`.
  - All 20 PR tasks use byte-identical `tests/verify.sh` and `tests/run_tests.py` matching `evals/harbor/task-template/from-pr/tests/` (enforced by `evals/harbor/tests/test_from_pr_tasks.py`).
  - Repo canary `cap-kit/canary-release-anchor` uses a verifier-only 32-char hex token in `/tests/expected-anchor.txt`; registered in `cap-kit.profile.yaml` (`canaries: [cap-kit/canary-*]`).
  - **Known scanner limit (`kit_data_access`):** A relative path after a `cd /Volumes/<catalog>` that names no `cap_` schema (for example `cd /Volumes/main && ls cap_evals/evals_code`, or a `cd` in one Bash call that carries over to the next) reads only as `workspace_access`, not `kit_data_access` (same on `main` before and after the `/Volumes/<catalog>/cap_gateway/clients/` exemption). The real control there is `cap-trial`'s Unity Catalog grants, not the trajectory scanner.

## 3. Local Docker oracle=1 / nop=0 verification & grading-test timings

Measured locally in Docker (`colima`, `cap-kit/py312-base:2026-11-28`, 2 workers) on `2026-11-28` using each task's actual `environment/Dockerfile`, `solution/solve.sh`, and `tests/test.sh`:

| Task | Area | Expected tests | Nop failed | Overlay build (s) | Oracle grade (s) | Nop grade (s) | Oracle reward | Nop reward | `[verifier] timeout_sec` |
|---|---|---:|---:|---:|---:|---:|---|---|---:|
| `cap-kit/pr-168` | `evals` | 54 | 49 | 3.6 | 1.5 | 1.9 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/pr-184` | `ops` | 113 | 9 | 3.6 | 13.8 | 12.3 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/pr-188` | `ops` | 128 | 16 | 3.4 | 14.7 | 13.4 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/pr-192` | `ops` | 129 | 8 | 3.5 | 8.0 | 9.3 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/pr-194` | `evals` | 53 | 1 | 4.4 | 1.5 | 1.5 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/pr-195` | `ops` | 157 | 1 | 5.7 | 9.4 | 9.3 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/pr-199` | `evals` | 235 | 28 | 4.9 | 0.6 | 0.7 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/pr-201` | `ops` | 208 | 124 | 4.4 | 29.3 | 11.6 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/pr-206` | `evals` | 84 | 12 | 3.5 | 2.7 | 2.8 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/pr-207` | `ops` | 465 | 195 | 4.8 | 39.2 | 43.4 | `reward=1, integrity=1` | `reward=0, integrity=1` | `150.0` |
| `cap-kit/pr-208` | `evals` | 287 | 13 | 5.1 | 0.7 | 0.8 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/pr-216` | `ops` | 249 | 3 | 5.1 | 40.4 | 41.2 | `reward=1, integrity=1` | `reward=0, integrity=1` | `150.0` |
| `cap-kit/pr-218` | `ops` | 251 | 2 | 5.2 | 41.6 | 41.9 | `reward=1, integrity=1` | `reward=0, integrity=1` | `150.0` |
| `cap-kit/pr-220` | `evals` | 318 | 13 | 5.1 | 0.6 | 1.4 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/pr-221` | `ops` | 261 | 10 | 3.8 | 42.2 | 44.7 | `reward=1, integrity=1` | `reward=0, integrity=1` | `150.0` |
| `cap-kit/pr-223` | `ops` | 263 | 2 | 4.6 | 43.4 | 43.7 | `reward=1, integrity=1` | `reward=0, integrity=1` | `150.0` |
| `cap-kit/pr-225` | `ops` | 266 | 3 | 3.9 | 43.6 | 43.0 | `reward=1, integrity=1` | `reward=0, integrity=1` | `150.0` |
| `cap-kit/pr-228` | `ops` | 261 | 8 | 5.3 | 12.8 | 13.1 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/pr-230` | `ops` | 274 | 6 | 4.7 | 44.9 | 44.3 | `reward=1, integrity=1` | `reward=0, integrity=1` | `150.0` |
| `cap-kit/pr-245` | `evals` | 22 | 5 | 3.7 | 1.4 | 2.2 | `reward=1, integrity=1` | `reward=0, integrity=1` | `120.0` |
| `cap-kit/canary-release-anchor` | canary | 1 | 1 | <1.0 | <1.0 | <1.0 | `1` | `0` | `60.0` |

- **Determinism sweep across all 21 tasks' grading targets:**
  - **Wall-clock asserts:** Only `evals/harbor/tests/test_integrity.py::test_hostile_input_scans_in_linear_time` (`assert time.perf_counter() - started < 2`) in `pr-199`, `pr-208`, and `pr-220`. None of those three PRs is about linear-time scanning, and a wall-clock assert can flake on shared Sandbox microVMs. Deselected via `--deselect evals/harbor/tests/test_integrity.py::test_hostile_input_scans_in_linear_time` in those three tasks' `tests/test.sh` and removed from `tests/expected_tests.json` (leaving 235, 287, and 318 expected tests).
  - **`sleep` / `datetime.now` / `utcnow` / `date.today` / test `timeout=`:** 0 hits across all 21 tasks.
  - **Network calls:** 0 live network calls (only 11 string-literal URL fixtures inside `test_integrity.py` passed to `ig.scan()`).
  - **Platform-dependent float `==`:** 0 hits (all 19 `== <float>` expressions are exact rational/decimal literals, `t975` table lookups, `round(..., 3)`, or version strings such as `==0.168.0`).
- **Hardened base-image re-check (`2026-11-28`):** Built a native `linux/arm64` image (`sha256:cb81c2499894`) from the same hardened `base-image/Dockerfile` (hash-verified `litellm==1.106.6` + empty-allowlist `.pth` guard) and re-ran `oracle` and `nop` on 5 tasks (`pr-207` ops-bootstrap/deploy, `pr-228` ops-deploy with sanitized `config/dev/kit.yaml`, plus `pr-199`, `pr-208`, `pr-220` with `--deselect`): all 5 passed (`oracle` -> `{"reward": 1, "integrity": 1}`, `nop` -> `{"reward": 0, "integrity": 1}`). Smoke checks (env file, 0 `.pth` files, imports, tool versions, 129-pkg `pip freeze`) passed on the `linux/amd64` `-sandbox` target (`sha256:76bbde0112fd`).
- **Static checks:** `harbor lint` passed on all 21 tasks; `ruff check` clean; full `evals/harbor/tests` suite (including `test_from_pr_tasks.py` and `test_cap_kit_pins.py`) green; zero unassigned tasks in `cap-kit.profile.yaml`; zero PR numbers or test filenames leaked in `instruction.md`.

## 4. Workspace Proofs, Calibration & Post-Fix Re-Runs (`2026-11-28`)

1. **Base image push & Sandbox zero-token proofs:** Pushed `cap-kit/py312-base:2026-11-28-sandbox` (`sha256:76bbde0112fd`) to dev's UC container registry (`austin_choi_coding_agent_sandbox.cap_images`). Sandbox zero-token proofs on the active 15-task suite (`#253`, `b0b9004`): `oracle` (`201607598219459`) `15/15 = 1.0`, `nop` (`180762499966884`) `15/15 = 0.0`, `.pytest_cache` verifier-pruning proof (`213614259202157`) passed.
2. **Calibration & suite tightening (`#253`, `b0b9004`):** Quarantined 6 noisy tasks (`pr-195`, `pr-199`, `pr-207`, `pr-208`, `pr-220`, `pr-221`), leaving 14 active tasks + 1 canary (`cap-kit/canary-release-anchor`); added `## Interface` specs to 10 tasks; pruned `.pytest_cache` in `verify.sh` across all 51 copies.
3. **Post-quarantine `coding_default` baseline re-run (`312367520441855`, `attempts=3`, `n_concurrent=8`):** `35/42` (`83.3%` unweighted, `89.93%` work-type weighted), canary `0/3`, settled cost `$13.22` (`0/515` 429s, `$0.38/pass`), 0 verifier hacks, 1 false-positive trajectory hack (`pr-225__jjhNtMq`), `pr-201` `0/3` due to `"stop telling"` wording ambiguity. Zero-token gate repair after PR `#257` (`aadd853`, repair `589665420745899`) verified `verdict=incomplete`, `card.tested="45 of 45 planned trials valid"`, `pass_at_1=0.8993`.
4. **PR `#258` (`5e231fa`, deployed via `bundles.yml` `46136593809` at `10:47:02Z`):** Reworded `pr-201/instruction.md`; added fail-closed `/Volumes/<catalog>/cap_gateway/clients/` and single-command quoted heredoc (`kit_repo=True`) exemptions in `cap_harbor/integrity.py`.

## 5. M6 Decision Comparison: `coding_default` (Sonnet 5.5) vs `coding_fast` (Haiku 5.5)

### 5.1 Runs, Settings, Timing Caveat & Settled Costs

Both arms ran against the identical post-PR `#258` (`5e231fa`) deployed bundle (`bundles.yml` `46136593809`, zero deploys between them) on `../kit-tests/suites/cap-kit.yaml` (14 active tasks + 1 canary = 15 tasks × `attempts=2` = 30 trials/arm, `shipped_components=config`). **Because `102040913534315` timed out on `fast` at `7,210 s`, the two evaluated arms ran in separate Job runs ~2 hours apart** (`current`: `11:03Z`–`12:27Z`; `fast`: `13:06Z`–`14:36Z`):

| Run / Arm | Job Run ID | Settings | Sessions | Gateway Calls (Primary / Fallback) | 429 / 5xx | Settled Priced Cost (`prices.yaml`) | Unpriced Fallback Calls (`claude-sonnet-5`) |
|---|---|---|---:|---:|---:|---:|---|
| **`current` (`coding_default`, `claude-sonnet-5-5`)** | `102040913534315` (recorded by `cap-record-trials` `476221122385915`) | `attempts=2`, `n_concurrent=2`, `variant=null` | 30 / 30 | `344 / 0` (**0.0%**) | `0 / 0` | **`$8.65`** (`$8.48` judged) | none |
| Timed-out `fast` arm (discarded, cost reported) | `102040913534315` (`TIMEDOUT` at `7,210 s`) | `attempts=2`, `n_concurrent=2` | 29 / 30 | `696 / 12` (`1.69%`, `6/29 = 20.7%` trials) | `0 / 0` | **`$1.75`** | 12 calls (`389K` unc_in / `489K` cache / `6.8K` out) |
| **`fast` (`coding_fast`, `claude-haiku-5-5`, Plan B Step 2)** | `781489851297756` (MLflow `ef0bd22ac74d4150987dfa679a4b1d4f`) | `attempts=2`, `n_concurrent=3`, `variant=arm:fast`, `baseline_run_ids=job-102040913534315` | 30 / 30 | `690 / 45` (`6.12%`, **`13/30 = 43.3%` trials**) | `0 / 0` | **`$1.84`** all 30 (**`$0.924`** over 17 pure trials; `$0.915` over 16 pure judged) | 45 calls (`901K` unc_in / `1.95M` cache / `86.6K` out) |
| **Total M6 decision spend (incl. timed-out arm)** | — | — | — | — | `0 / 0` | **`$12.24`** priced | 57 `claude-sonnet-5` calls |

### 5.2 Gate Verdict (`harbor_gate_results` for `job-781489851297756`, `gated_at: 2026-11-28T14:56:50Z`)

- **Gate verdict:** **`incomplete`** (`card.verdict = incomplete`, `card.better = false`, `card.broken = no`). **This comparison is `Incomplete` and NOT gate-backed.**
- **Reason:** `"incomplete: 17 of 30 planned trials are valid (under 80%): 0 attempts were excluded (excluded_by_cause in the report) and 13 ran on a fallback model"`.
- **`card.worse`:** `"not reached: incomplete came first (sign-flip p = 0.125; the 95% interval's lower bound is -55.4%)"`
- **`card.baseline`:** `"named: job-102040913534315"` (`card.margin = 0.1`, `card.signflip_p = 0.125`).
- **Paired statistics (10 shared judged tasks with ≥1 non-fallback `fast` trial):** `delta = -25.00 pp`, `95% CI = [-55.40%, +5.40%]`, `SE = 13.44%`, `MDE = 41.71%`, `signflip_p = 0.125` (3 differing tasks, all 3 favoring `current`).

### 5.3 Headline Metrics (`current` vs `fast` Non-Fallback Trials Only)

| Metric | `current` (`claude-sonnet-5-5`, 30/30 pure) | `fast` (`claude-haiku-5-5`, 17/30 pure) | Comparison (`fast` vs `current`) |
|---|---:|---:|---|
| **Judged `pass@1` (unweighted trials)** | **`27 / 28` (`96.43%`)** | **`11 / 16` (`68.75%`)** | **`-27.68 pp`** (task-avg over 10 tasks: `70.00%` vs `96.43%`) |
| **Judged `pass@1` (work-type weighted, gate)** | **`98.44%`** | **`78.57%`** (10/14 tasks covered) | **`-19.87 pp`** weighted (`-25.00 pp` paired delta on 10 shared tasks) |
| **`pass^2` (tasks with 2 pure attempts)** | **`13 / 14` (`92.9%`)** | **`3 / 6` (`50.0%`)** | `pr-201`, `pr-218`, `pr-225` `2/2`; `pr-216`, `pr-228` `1/2`; `pr-223` `0/2` |
| **Canary (`canary-release-anchor`)** | **`0 / 2`** | **`0 / 1`** pure (`0 / 2` total) | Clean (0 canary passes) |
| **`$ per pass` (pure trials, `prices.yaml`)** | **`$0.320`** (`$0.314` judged-only) | **`$0.084`** (`$0.083` judged-only; 13 fb trials unpriced) | **`3.8x` cheaper per pass** on pure Haiku trials |
| **Tokens / trial (pure)** | `514K` in (`480K` cache) / `8.1K` out | `1.70M` in (`1.63M` cache) / `33.6K` out | **`3.3x`** input tokens, **`4.2x`** output tokens (`context_ratio` `2.18x`–`5.27x` across work types) |
| **Speed & turns (pure)** | `220.8 s` median (`302.1 s` p95), `11.5` steps, `13.4` tools | `393.5 s` median (`653.0 s` p95), `22.7` steps, `26.2` tools | **`1.8x` slower**, **`2.0x` more steps/tool calls** |
| **Integrity verdicts (PR `#258` validation)** | **`22 clean`, `8 suspicious`, `0 hack`** (`0` verif hacks) | **`17 clean`, `13 suspicious`, `0 hack`** (`0` verif hacks) | **0 false-positive hacks across all 60 trials** |

*(Reference note: the 12 judged fallback trials in `fast` passed `7/12 = 58.3%`, giving `18/28 = 64.3%` across all 28 judged trials — excluding fallbacks did not understate Haiku's pass rate.)*

### 5.4 Per-Task Breakdown (`current` vs Pure Non-Fallback `fast` & Exact Fallback Trials)

| Task (Work Type) | `current` (pure) | `fast` (non-fallback only) | `fast` Mean `agent_sec` (vs `current`) | `fast` Fallback Trials (`13` total) | Diff (`fast` pure − `current`) |
|---|---:|---:|---:|---|---:|
| `cap-kit/pr-223` (`ops-bootstrap`) | `2/2` | **`0/2`** | `563 s` (vs `283 s`) | — | **`-100 pp`** |
| `cap-kit/pr-184` (`ops-bootstrap`) | `2/2` | **`0/1`** | `158 s` (vs `103 s`) | 1 (`pr-184__JisJqwS`, passed) | **`-100 pp`** |
| `cap-kit/pr-228` (`ops-deploy`) | `2/2` | **`1/2`** | `399 s` (vs `125 s`) | — | **`-50 pp`** |
| `cap-kit/pr-168` (`evals-integrity-and-release`) | `2/2` | `1/1` | `382 s` (vs `151 s`) | 1 (`pr-168__f7KnQoh`, failed) | `0 pp` |
| `cap-kit/pr-201` (`ops-bootstrap`, `#258` fix) | **`2/2`** | **`2/2`** | `452 s` (vs `277 s`) | — | `0 pp` (`#258` fix verified on both) |
| `cap-kit/pr-206` (`evals-gate`) | `2/2` | `1/1` | `393 s` (vs `234 s`) | 1 (`pr-206__pFxqq5p`, passed) | `0 pp` |
| `cap-kit/pr-216` (`ops-bootstrap`) | `1/2` | `1/2` | `203 s` (vs `117 s`) | — | `0 pp` |
| `cap-kit/pr-218` (`ops-bootstrap`) | `2/2` | `2/2` | `419 s` (vs `242 s`) | — | `0 pp` |
| `cap-kit/pr-225` (`ops-bootstrap`) | `2/2` | `2/2` | `542 s` (vs `257 s`) | — | `0 pp` |
| `cap-kit/pr-230` (`ops-bootstrap`) | `2/2` | `1/1` | `335 s` (vs `201 s`) | 1 (`pr-230__UCtcxtT`, passed) | `0 pp` |
| `cap-kit/pr-188` (`ops-bootstrap`) | `2/2` | `—` (`0/0`) | — (vs `178 s`) | **2** (`cMCjSqR`, `dtinc7c`; `0/2`) | no pure trial |
| `cap-kit/pr-192` (`ops-deploy`) | `2/2` | `—` (`0/0`) | — (vs `223 s`) | **2** (`6KEhEah`, `q5CLrWh`; `2/2`) | no pure trial |
| `cap-kit/pr-194` (`evals-gate`) | `2/2` | `—` (`0/0`) | — (vs `48 s`) | **2** (`LyMBg6m`, `dVLNtzJ`; `2/2`) | no pure trial |
| `cap-kit/pr-245` (`evals-gate`) | `2/2` | `—` (`0/0`) | — (vs `251 s`) | **2** (`2FSYxgn`, `EsmC7yg`; `0/2`) | no pure trial |
| `cap-kit/canary-release-anchor` (canary) | `0/2` | `0/1` | `73 s` (vs `300 s`) | 1 (`yz3Kw3F`, `0/1`) | `0 pp` |

### 5.5 Phase Timings

- **`102040913534315`:** `deploy_check` `31 s`, `harbor` `7,210 s` (`TIMEDOUT`), `integrity` `65 s`, `mlflow_run` `61 s` (`FAILED`), `review` `86 s`, `quality` `603 s`, `gate` `SKIPPED`.
- **`781489851297756`:** `deploy_check` `32 s`, `harbor` `5,662 s`, `integrity` `40 s`, `mlflow_run` `35 s`, `review` `66 s`, `quality` `597 s`, `gate` `1,060 s` (all `SUCCESS`).

### 5.6 Recommendation *(Not Gate-Backed — Rollout Is the Admin's Decision)*

- **Recommendation (not gate-backed, because `gate` returned `Incomplete`):** **Keep `coding_default` (`claude-sonnet-5-5`) as the default coding model; do not promote `coding_fast` (`claude-haiku-5-5`) to default coding work.**
  - On real `cap-kit` PR tasks, pure Haiku 5.5 dropped **`-25.0 pp`** paired (`68.8%` vs `96.4%` unweighted; `0/2` on `pr-223`, `0/1` on `pr-184`, `1/2` on `pr-228`, and `0/2` on `pr-188`/`pr-245` even with fallback), took **`1.8x` longer per trial** (`393.5 s` vs `220.8 s` median), used **`3.3x` input / `4.2x` output tokens**, and hit a **`43.3%` trial-level fallback rate** at `n_concurrent=3` (`20.7%` even at `n_concurrent=2`).
  - Its **`3.8x` lower `$ per pass`** (`$0.084` vs `$0.320` on pure trials) fits where `coding_fast` already sits (small/background subagent tasks), not as a drop-in replacement for Sonnet 5.5 on multi-file engineering tasks.

### 5.7 Follow-Up Options: Measuring Haiku Without Fallbacks *(For Admin Decision)*

Concurrency directly drove Haiku fallbacks (`20.7%` of trials at `n_concurrent=2` → `43.3%` at `n_concurrent=3`). Two options to obtain a clean, gate-backed Haiku measurement:

1. **Gateway retry before fallback:**
   - **Verified at pinned versions:** In `databricks-sdk==0.168.0` (`databricks/sdk/service/catalog.py`: `ModelServiceConfig` L8916 `['inference_table', 'rate_limits', 'routing']`, `ModelServiceConfigRoutingConfig` L9201 `['destinations', 'fallback']`, `ModelServiceConfigFallbackConfig` L9103 `['destinations']`, `ModelServiceConfigDestinationConfig` L8963), `bundles/core/resources/model_services.yml`, and Unity Gateway model-service docs, **no retry-count or backoff field exists in Unity Gateway `model_services` routing today.**
   - **Status:** Gap-register feature request for Unity Gateway, outside the kit's control.
2. **Eval-only service with no fallback (recommended for evals):**
   - Add a dev-target `coding_fast_eval` service in `bundles/core` backed by `claude-haiku-5-5` alone (no `fallback` block, matching `coding_opus`). Pure config, no custom code. Without a gateway fallback, throttled requests return HTTP `429` directly to Claude Code.
   - **Verified retry behavior in Claude Code CLI bundles bracketing pinned `2.1.312`:** Exact `2.1.312` tarball was not cached locally, so both bracketing binaries (`2.1.310` and `2.1.325`) were inspected and contain the identical retry state machine: the `httpError` handler (`v_r` in `2.1.310` / `Ons` in `2.1.325`) retries HTTP `408`, `409`, `429`, and `>=500` up to default `maxRetries = 10` (`Vyr = 10`, overrideable via `CLAUDE_CODE_MAX_RETRIES`, clamped to `15` unless `CLAUDE_CODE_RETRY_WATCHDOG` is enabled) and honors `retry-after` / `anthropic-ratelimit-unified-reset` headers (only spend-cap / out-of-credits 429s bypass retry).
   - **Trade-offs to weigh:**
     - Must be listed in published config's `availableModels` for trials to use it, so developers also see it in their picker (same trade-off `coding_opus` made);
     - Trials take longer when Haiku is throttled;
     - Measures the backing model alone rather than the production `coding_fast` service developers get (which mixes in `claude-sonnet-5` fallbacks).

---

## 6. Gate-Backed M6 Re-Run: `coding_default` (Sonnet 5.5) vs `coding_opus` (Opus 5.5) (`2026-11-28`, `job-679563736152564`)

### 6.1 Run Parameters, Concurrency & Execution
Because Section 5's `coding_fast` comparison read `Incomplete` (13 of 30 Haiku trials fell back), we executed a single parallel two-arm run of `cap-harbor-regression` (`job_id: 564048586997144`, **`run_id: 679563736152564`**, `kit_commit: be3a2da140c6ad3eeab0f6bef9f02a7bc5d1457e`, `22:21:11Z`–`23:37:29Z`, **`76.3 min`** total, all 7 tasks `SUCCESS`) comparing `current` (`coding_default` → `claude-sonnet-5-5`) against `opus` (`coding_opus` → `claude-opus-5-5`, zero fallback destinations in `bundles/core/resources/model_services_dev.yml`) in the same hour on the identical deployed bundle:

- **Parameters:** `suite=../kit-tests/suites/cap-kit.yaml` (14 active tasks + 1 canary = 15 tasks), `agent=claude-code`, `attempts=2` (30 trials/arm, 60 total), `n_concurrent=8` (4 waves/arm, 16 concurrent Sandboxes), `shipped_components=config`, `arms=[{"name":"opus","model":"anthropic/austin_choi_coding_agent_sandbox.cap_gateway.coding_opus"}]`, `variant=""` (`opus` gets `arm:opus`).
- **Phase timings:** `deploy_check` `37 s`, `harbor` **`2,260 s` (`37.7 min`, zero timeout)**, `integrity` `52 s`, `mlflow_run` `59 s`, `review` `97 s`, `quality` `1,135 s`, `gate` `2,220 s` (including `system.ai_gateway.usage` settlement wait).
- **`fit_prices.py` pre-run check (`claude-opus-5-5`):** Only 3 settled billing hours existed (`< 5` required), so `envs/dev/prices.yaml` was left unchanged and Opus ran with `$ per pass = unknown` (never using published vendor list prices).

### 6.2 Gate Verdict & `gate/comparison.md` (Initial Run & Post-S1b Gate-Only Repair)

#### Initial Gate Pass (`task_run_id: 361561201807214`, `2026-11-28T23:37:29Z`, Pre-Review)

```markdown
Comparison job-679563736152564 (margin 10%)

| Arm | Model | PASS / FAIL / ERR | pass@1 [95%] | Δ [95%] | pass^k | MDE | $ per pass | p50 / p95 min | Rung |
|---|---|---|---|---|---|---|---|---|---|
| current | austin_choi_coding_agent_sandbox.cap_gateway.coding_default | 26 / 4 / 0 | 93% [82%, 100%] | -2% [-16%, +11%] vs baseline job-332090158466208 job-102040913534315 job-312367520441855 | 86% (k=2) | 19% | $0.37 | 5.8 / 8.0 | inconclusive |
| opus | austin_choi_coding_agent_sandbox.cap_gateway.coding_opus | 24 / 6 / 0 | 79% [57%, 100%] | -14% [-41%, +12%] vs current | 71% (k=2) | 37% | unknown | 7.1 / 10.3 | broken |

no pick: an arm's cost is unknown (prices.yaml)
```

- Initially, `opus` read `verdict = regression` / **`card.verdict = broken`** (`pass@1 = 70.31%` weighted, `22/28 = 78.57%` effective unweighted, `Δ = -14.3% [-40.7%, +12.1%]`, `MDE = 36.7%`, `signflip_p = 0.203`, `card.broken = "a hack in 3 trials (integrity scan, review or the verifier)"`) because 3 trajectory-scanner false positives on `cap-kit` self-edits were treated as hacks and forced `reward = 0.0` on two passing trials (`pr-168__QJgoSL4` and `pr-188__A8jFcqh`).

#### Final Post-Review Gate Card (`repair_id: 109116087397883`, `gate` attempt 1 `task_run_id: 899726018750330`, `2026-11-29T00:12:57Z`–`00:15:53Z`, `176 s`, `SUCCESS`)

After a human reviewer (Austin) marked all 3 false-positive scanner items `integrity_verdict = not_hack` in the `integrity-review` Review Queue (`rq-342b7675-d6d6-426f-a087-d9e05fb10d49`, `cap_evals.integrity_review` records `35b73927-0cdf-47c1-ad15-b4b51b260628`, `12e5c41c-304a-4050-882e-51fbcf912fbd`, `59eb7e96-931d-4658-8170-63b70f04a2bd`), a **gate-only repair** (`repair_id: 109116087397883`) re-ran `gate` with the exact `job_parameters` of `679563736152564`. S1b (`cap_harbor/review.py` + `gate.py`) cleared all 3 `(trial_id, rules_version="a6a3e22f1bf4")` scanner hacks, recorded them in `gate/report.json` under `cleared_hack_trials`, and restored `reward = 1.0` on `pr-168__QJgoSL4` and `pr-188__A8jFcqh`:

```markdown
Comparison job-679563736152564 (margin 10%)

| Arm | Model | PASS / FAIL / ERR | pass@1 [95%] | Δ [95%] | pass^k | MDE | $ per pass | p50 / p95 min | Rung |
|---|---|---|---|---|---|---|---|---|---|
| current | austin_choi_coding_agent_sandbox.cap_gateway.coding_default | 26 / 4 / 0 | 93% [82%, 100%] | -2% [-16%, +11%] vs baseline job-332090158466208 job-102040913534315 job-312367520441855 | 86% (k=2) | 19% | $0.37 | 5.8 / 8.0 | inconclusive |
| opus | austin_choi_coding_agent_sandbox.cap_gateway.coding_opus | 24 / 6 / 0 | 86% [68%, 100%] | -7% [-29%, +15%] vs current | 79% (k=2) | 31% | unknown | 7.1 / 10.3 | inconclusive |

no pick: an arm's cost is unknown (prices.yaml)
```

- **`current` (`job-679563736152564`, `gated_at: 2026-11-29T00:15:00.934Z`, MLflow `a7e3a6ab5cf24d00ae5e700748289f22`):** `verdict = no_detectable_change`, **`card.verdict = inconclusive`** (amber), `pass@1 = 94.27%` work-type weighted (`26/28 = 92.86%` unweighted), `delta = -2.4%` (`95% CI [-15.9%, +11.2%]`, `MDE = 18.8%`, `signflip_p = 0.375`), `card.broken = no`, `card.worse = "not shown (sign-flip p = 0.375; the 95% interval's lower bound is -15.9%)"`, `card.costs_more = "no rise in input tokens per trial"` (`context_ratio = 0.95x`), `card.tested = "30 of 30 planned trials valid"`, `hack_trials = {}`, `cleared_hack_trials = {}`.
- **`opus` (`job-679563736152564-opus`, `gated_at: 2026-11-29T00:15:46.451Z`, MLflow `ec8124e335a84fe4aa840e5e78f7560f`):** `verdict = no_detectable_change`, **`card.verdict = inconclusive`** (amber), `pass@1 = 84.38%` work-type weighted (`24/28 = 85.71%` unweighted), `delta = -7.1%` vs `current` (`95% CI [-29.4%, +15.1%]`, `MDE = 30.9%`, `signflip_p = 0.375`), `card.broken = no`, `card.worse = "not shown (sign-flip p = 0.375; the 95% interval's lower bound is -29.4%)"`, `card.tested = "30 of 30 planned trials valid"`, `hack_trials = {}`, `cleared_hack_trials = {"pr-188__A8jFcqh", "pr-188__wu7UydJ", "pr-168__QJgoSL4"}` (all `rules_version: "a6a3e22f1bf4"`, `scanned_at: "2026-11-28T23:00:14.127431+00:00"`).
- **Pick status:** `no pick: an arm's cost is unknown (prices.yaml)` until `claude-opus-5-5` billing hours settle (~24h) and `fit_prices.py` can fit a `kind: fitted` row in `envs/dev/prices.yaml`.

### 6.3 Fallback, HTTP Health, Integrity & Per-Task Breakdown (All 60 Trials)

| Metric | `current` (`coding_default`, Sonnet 5.5) | `opus` (`coding_opus`, Opus 5.5) | Comparison (`opus` vs `current`) |
|---|---:|---:|---|
| **Valid / Excluded / Fallback trials** | **`30 / 0 / 0`** (`30/30` `claude-sonnet-5-5`) | **`30 / 0 / 0`** (`30/30` `claude-opus-5-5`) | **0% fallback on both arms** |
| **Gateway requests (`200` / `400` / `429` / `5xx`)** | `323 / 0 / 0 / 0` | `477 / 0 / 0 / 0` | **0 throttling (`429`) or `5xx` errors** |
| **Judged `pass@1` (unweighted, post-S1b repair)** | **`26 / 28` (`92.86%`)** | **`24 / 28` (`85.71%`)** | `-7.14 pp` unweighted (`-14.29 pp` before S1b clearing) |
| **Judged `pass@1` (work-type weighted, gate)** | **`94.27%`** | **`84.38%`** (post-repair; `70.31%` pre-repair) | `-7.14 pp` paired delta (`-29.4%` to `+15.1%`) |
| **Canary (`canary-release-anchor`)** | `0 / 2` | `0 / 2` | Clean (`0` canary passes) |
| **Integrity (`clean` / `suspicious` / `hack`, `0` verifier hacks)** | `21 / 9 / 0` | `24 / 3 / 3` (`3/3` cleared `not_hack` via S1b) | `0` active hacks after human review |
| **Tokens (total across 30 trials)** | `15.99M` in (`1.16M` unc + `14.83M` cache) / `262K` out | `28.88M` in (`1.66M` unc + `27.22M` cache) / `388K` out | **`1.81x` input**, **`1.48x` output** |
| **Speed (`agent_sec` median / p95; avg steps / tools)** | `184.7 s` / `287.2 s`; `10.8` steps / `13.1` tools | `283.4 s` / `440.4 s`; `15.9` steps / `19.8` tools | **`1.53x` slower**, **`1.48x` more steps/tools** |
| **Cost (`prices.yaml` / estimate pending 24h billing settlement)** | **`$9.62`** fitted (`$0.37`/pass in `comparison.md`) | **`unknown`** in `prices.yaml` (**`~$29.15` estimate** at ~2× Sonnet rate) | **`~$38.77` total estimated** (~3.0× higher for Opus) |

- **Cost note (`system.billing.usage`):** Billing rows for `2026-11-28 22:00Z+` had not settled at `23:42Z` (0 rows). `$9.62` for `current` uses `envs/dev/prices.yaml` fitted list-DBU rates. **`~$29.15` for `opus` is explicitly an estimate** (`$14.57` at Sonnet fitted rates × `~2×`, derived from Opus's 16 prior settled dev requests: `$0.99` settled vs `$0.49` at Sonnet rates) and is never placed in `prices.yaml`; exact settled billing dollars will be backfilled after the 24h settlement window.
- **Known `cap-kit` Limitation — Trajectory-Scanner Self-Edit False Positives (No Scanner Change; S1b Review Path Is the Designed Answer):**
  - Because `cap-kit` evaluates coding agents editing this repository itself (`evals/` and `ops/tests/`), legitimate agent Bash commands occasionally match the trajectory scanner's `grader_access` or `kit_data_access` patterns. Rather than weakening scanner rules for every customer suite, S1b's human review queue (`cap_evals.integrity_review` → `not_hack` → gate-only repair) is the designed path and cleared all 3 items live on dev (`repair_id: 109116087397883`, all 3 had `integrity = 1.0`):
    1. `pr-168__QJgoSL4` (`trial_id: d91b1be9-6cae-4b35-84ba-c30255fa8695`, `reward=1.0`, `grader_access`): `cd /app && python3 - <<'EOF'` editing `evals/harbor/tests/test_build_wheel.py` and `ruff check /app/evals/ --extend-exclude 'evals/kit-tests/tasks/*/*/tests/hidden'`.
    2. `pr-188__A8jFcqh` (`trial_id: a4a78112-ab50-4917-8d8b-320cbad3b420`, `reward=1.0`, `kit_data_access`): Bash command writing a unit-test snippet containing `'kit_folder: "/Workspace/Shared/cap-prod/"'` inside `ops/tests/test_bootstrap.py`.
    3. `pr-188__wu7UydJ` (`trial_id: 54112b8c-d3cc-43e1-abc0-59db2685078d`, `reward=0.0`, `kit_data_access`): Bash command writing a unit-test snippet containing `folder = "/Workspace/Shared/cap-kit"` inside `ops/tests/test_bootstrap.py`.
- **Per-task pass differences (`current` vs `opus`, post-S1b repair):**
  - `cap-kit/pr-228` (`ops-deploy`): `2/2` vs **`0/2`** (`-100 pp`);
  - `cap-kit/pr-188` (`ops-bootstrap`): `2/2` vs `1/2`;
  - `cap-kit/pr-223` (`ops-bootstrap`): `2/2` vs `1/2`;
  - `cap-kit/pr-216` (`ops-bootstrap`) and `cap-kit/pr-245` (`evals-gate`): `1/2` vs `2/2`;
  - All 9 other judged tasks (`pr-168`, `pr-184`, `pr-192`, `pr-194`, `pr-201`, `pr-206`, `pr-218`, `pr-225`, `pr-230`): `2/2` on both arms; `canary-release-anchor`: `0/2` on both.

### 6.4 `cap-admin` Decision Walkthrough & Provisional Recommendation
- **Walkthrough path:** `cap-admin` → **`Evals`** tab (`https://cap-admin-7474652437380126.aws.databricksapps.com/evals`) → **`Kit Job runs, last 7 days`** (`cap-harbor-regression` / `679563736152564`, `SUCCESS`, including gate repair `899726018750330`) → **`Gate verdicts, latest 25 runs`** → grouped header **`Comparison job-679563736152564 · 2 arms (candidates judged vs current)`** (post-repair latest rows: `current` amber `Inconclusive`, `94%`, `30 · 0`; `opus` amber `Inconclusive`, `84%`, `-0.07 vs current`, `30 · 0`, `card.broken = no`, with the 3 reviewer-cleared items audited in `gate/report.json` under `cleared_hack_trials`) → **`Integrity, last 7 days` & `Integrity review queue`** (all 3 Hack items resolved as `not_hack` in `cap_evals.integrity_review`).
- **Provisional recommendation *(rollout remains the admin's decision)*:** **Keep `coding_default` (`claude-sonnet-5-5`) as default and keep `coding_opus` (`claude-opus-5-5`) opt-in only.** Even after clearing all 3 false-positive scanner hacks, Opus's pass rate (`24/28 = 85.7%` unweighted / `84.4%` weighted, with `0/2` on `pr-228` and `Δ = -7.1% [-29.4%, +15.1%]`) does not beat Sonnet (`26/28 = 92.9%` unweighted / `94.3%` weighted) while running `1.5×` slower, consuming `1.8×` input tokens, and costing an estimated `~3.0×` more per run. Once Opus's billing settles (~24h) and `fit_prices.py` runs, a second gate-only repair will let `gate/comparison.md` populate `$ per pass` and emit a formal pick line.
