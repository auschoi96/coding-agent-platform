# M6 Evidence: `cap-kit` Custom-Task Cycle (`coding-agent-platform`)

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

## 4. Pending workspace & spend steps (approved by admin; executing in sequence)

1. **Base image push:** Build `linux/amd64` `cap-kit/py312-base:2026-11-28` and wrap with `evals/harbor/sandbox-image/Dockerfile`, post image ID + `base-image/Dockerfile` for owner review, then push once via `~/.cap-dev/tmp/push-cap-kit-base.sh` (pinned to the reviewed image ID, using U2M `databricks auth docker configure --profile harness-deployment`, no new SP secret).
2. **Databricks Sandbox proof (0 model tokens, 0 table rows):** One-time submit from `cap-ci`'s scratch folder proving `oracle=1` and `nop=0` on `cap-kit` plus `oracle=1` regression check on `cap-fix-median` (also unblocking PR `#248`).
3. **Calibration (20 tasks × 5 attempts on `coding_default`):** Prune to 12–15 calibrated tasks, populate `anchors` in `cap-kit.profile.yaml`, and lock the 30% hold-out split.
4. **2-arm decision (`coding_default` vs `coding_fast`, `attempts=3` first):** Record verdict, `$ per pass`, and provisional pick.
