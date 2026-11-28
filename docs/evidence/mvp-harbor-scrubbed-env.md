# Evidence: Scrubbed Harbor Subprocess Environment & `CAP_TRIAL_CLIENT_SECRET_FILE`

**Date:** 2026-11-27  
**Branch:** `mvp-harbor-scrubbed-env`

## 1. Vulnerability & Harbor v0.26.0 `resolve_env_vars` Sites

Previously, `evals/harbor/harbor_job.py` launched Harbor with `{**os.environ, "CAP_TRIAL_CLIENT_SECRET": trial_secret, ...}` (plus `OPENAI_API_KEY` = `cap-eval`'s token for `terminus-2`).

At the pinned Harbor v0.26.0 commit (`3cb627394b95d3ae605f31e0d694edf508cf4b7b`):
- `harbor/utils/env.py:162` (`resolve_env_vars`) resolves `${NAME}` and `${NAME:-default}` from Harbor's own `os.environ`.
- Task-controlled callers:
  - `harbor/environments/base.py:456,462`: `[environment] env`
  - `harbor/verifier/verifier.py:243`: `[verifier] env`
  - `harbor/trial/trial.py:1294,1304`: agent and step env (defaults an agent env key to `${KEY}`)
- `cap_harbor/databricks_sandbox.py` (`_wrap` / `exec`, lines 375–391 post-diff) exports those resolved values into the Databricks Sandbox.
- **Kit `--ae` audit:** Current `evals/harbor/harbor_job.py` and `bundles/evals/resources/jobs.yml` pass **zero `--ae` flags**; Claude Code trials receive only `ANTHROPIC_BASE_URL`, managed drop-ins (`trial-settings` + `policy-tier`), and `SANDBOX_TOKEN_COMMAND` (reading the Sandbox's own `cap-trial` token from `/run/lakebox/databrickscfg`).

Any task (including a hosted-registry task from `terminal-bench-2`) could therefore have interpolated `${CAP_TRIAL_CLIENT_SECRET}`, `${GRPC_GATEWAY_TOKEN}`, `${PYSPARK_GATEWAY_SECRET}`, or (under `terminus-2`) `${OPENAI_API_KEY}` into the Sandbox.

## 2. Read-Only Exposure Check (No Secret Rotation Triggered)

1. **Repository `task.toml` files (`evals/`):** `0` `${` templates and `0` non-empty `[environment|verifier|solution|agent].env` tables.
2. **Volume scan (`run_id: 678504492275155`, read-only as `cap-eval`):** scanned all **84 `job-*` folders** (`3,564` `config.json` and `lock.json` files) in `/Volumes/austin_choi_coding_agent_sandbox/cap_evals/harbor_runs`:
   - Found **74 unique tasks** ever run on dev: 35 local kit tasks (all verified `0` env/templates) and 39 `terminal-bench-2.git` tasks all pinned at commit `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`.
   - Checked all **39/39** `terminal-bench-2` `task.toml` files at `69671fbaac6d67a7ef0dfec016cc38a64ef7a77c`: **`0` `${` templates, `0` non-empty `env` tables (`TB2_CHECKED: 39/39, HITS: [], ERRS: []`)**.
   - The `1,326` `${` hits (`1,174` env dicts) in historical `config.json`/`lock.json` files were exclusively pre-M16 runs (`2026-11-15` to `2026-11-17`) where the old `harbor_job.py` passed `--ae` for `${CAP_OTEL_TRACES_HEADERS}`, `${CAP_MCP_AUTHORIZATION}`, and `${DATABRICKS_TOKEN}` (removed in M16 PR-F/PR-G).
   - **Conclusion:** Zero task definitions ever named a secret variable.

## 3. Real Serverless `os.environ` Keys-Only Dump (`environment_version: "4"`)

Collected read-only from serverless Job run `678504492275155` as `cap-eval` (keys only, never values; **141 keys**):

- **Secrets/tokens observed in ambient serverless `os.environ`:** **`GRPC_GATEWAY_TOKEN`**, **`PYSPARK_GATEWAY_SECRET`** (plus `SPARK_REMOTE`, `MLFLOW_*`, `POD_*`, `SUDO_*`). All 141 keys are pinned in `evals/harbor/tests/test_trial_identity.py:SERVERLESS_ENV4_KEYS` and tested against `build_harbor_env()`.

```text
CHAUFFEUR_HEAP_SIZE, CLASSPATH, CLICOLOR, CLICOLOR_FORCE, CLUSTER_DB_HOME,
DATABRICKS_CLUSTER_LIBS_PYTHON_ROOT_DIR, DATABRICKS_CLUSTER_LIBS_ROOT_DIR,
DATABRICKS_CPU_ARCH, DATABRICKS_ENV_VERSION, DATABRICKS_GANGLIA_ENABLED,
DATABRICKS_LIBS_NFS_ROOT_DIR, DATABRICKS_LIBS_NFS_ROOT_PATH,
DATABRICKS_PIN_SPARK_TO_X86, DATABRICKS_ROOT_VIRTUALENV_ENV,
DATABRICKS_RUNTIME_VERSION, DATA_SECURITY_MODE, DBLET, DBLET_POD_IP, DB_CONF,
DB_DRIVER_IP, DB_HOME, DB_INSTANCE_TYPE, DB_IS_DRIVER, DB_JVM_USE_AVX2,
DEFAULT_DATABRICKS_ROOT_VIRTUALENV_ENV, DEPLOYMENT_MODE,
DISABLE_LOCAL_FILESYSTEM, DISABLE_SPARK_MASTER_MONIT, DNNL_DEFAULT_FPMATH_MODE,
DRIVER_PGID_FILE, DRIVER_PID_FILE, DRIVER_PROCESS_GROUP_ENABLED, DRIVER_REPL_ID,
DRIVER_STARTUP_OBSERVABILITY_ENABLED, ENABLE_APPCDS, ENABLE_CLASSLOADING_LOGS,
ENABLE_COMMAND_OUTPUT_TRUNCATION, ENABLE_DRIVER_DEVELOPER_MODE, ENABLE_IPTABLES,
ENABLE_KEEPALIVE_COMMAND_CONTEXT, ENABLE_REPL_LOGGING,
ENABLE_TRACEPARENT_REPL_PROPAGATION, FORCE_COLOR, GCP_ENV, GIT_CONFIG_GLOBAL,
GIT_PAGER, GRPC_GATEWAY_TOKEN, HF_DATASETS_CACHE, HIVE_HOME, HOME, HOSTNAME,
HOST_IP, ICU_DATA, INDEPENDENT_DRIVER_WARM_UP, INSTALL_PROXY_CERTS,
IS_CLIENT_IMAGE, IS_SERVERLESS, IS_SPOT, JAVA_HOME, JAVA_OPTS,
JUPYTER_WIDGETS_ECHO, KOALAS_USAGE_LOGGER, LANG, LANGUAGE, LC_ALL, LOGNAME,
LRU_CACHE_CAPACITY, MLFLOW_CONDA_HOME, MLFLOW_DEPLOYMENTS_TARGET,
MLFLOW_GATEWAY_URI, MLFLOW_PYTHON_EXECUTABLE, MLFLOW_TRACKING_URI,
MLFLOW_USE_DATABRICKS_SDK_MODEL_ARTIFACTS_REPO_FOR_UC, MPLBACKEND, NAMESPACE,
OLDPWD, OMPI_MCA_btl_tcp_if_include, OMP_PLACES, OMP_PROC_BIND,
OPENSSL_FORCE_FIPS_MODE, ORG_ID, PAGER, PATH, PINNED_THREAD_MODE,
PIPELINE_UDS_CONNECT_MODE, PIP_NO_INPUT, POD_HOSTNAME, POD_IP, POD_NAME,
POD_NAMESPACE, POD_UID, PS1, PWD, PYARROW_IGNORE_TIMEZONE,
PYDEVD_DISABLE_FILE_VALIDATION, PYDEVD_INTERRUPT_THREAD_TIMEOUT,
PYDEVD_USE_FRAME_EVAL, PYENV_ROOT, PYSPARK_GATEWAY_PORT, PYSPARK_GATEWAY_SECRET,
PYSPARK_PYTHON, PYTHONHASHSEED, PYTHONPATH, PYTHON_REPL_SAFE_CONFIG_MAP,
RAY_TMPDIR, RUNTIME, SCALA_VERSION, SHELL, SHLVL, SIMBASPARKINI, SPARK_CONF_DIR,
SPARK_CONNECT_MODE_ENABLED, SPARK_DIST_CLASSPATH,
SPARK_DRIVER_CHECKPOINT_RESTORE_COMPATIBLE, SPARK_ENV_LOADED,
SPARK_EXECUTOR_ATTRIBUTE_IS_SPOT, SPARK_EXECUTOR_ATTRIBUTE_POD_NAME, SPARK_HOME,
SPARK_LOCAL_DIRS, SPARK_LOCAL_HOSTNAME, SPARK_LOCAL_IP, SPARK_PUBLIC_DNS,
SPARK_REMOTE, SPARK_SCALA_VERSION, SPARK_WARM_UP_CONF_JSON, SPARK_WORKER_MEMORY,
SPARK_WORKER_PORT, SUDO_COMMAND, SUDO_GID, SUDO_UID, SUDO_USER, TERM,
THP_MEM_ALLOC_ENABLE, TZ, UNP_INSTANCE_TYPE, UNP_NODE_ID, USER, USERNAME,
VIRTUAL_ENV, VIRTUAL_ENV_PROMPT, _PIP_USE_IMPORTLIB_METADATA
```

## 4. Fix Design

1. **Explicit allowlist (`harbor_job.build_harbor_env`):** inherits only `PATH`, `HOME`, `LANG`, `LC_ALL`, `TMPDIR`, `TZ`, `USER`, `VIRTUAL_ENV`, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` (when set in parent env), plus explicit kit variables (`DATABRICKS_HOST`, `CAP_TRIAL_CLIENT_ID`, `CAP_TRIAL_CLIENT_SECRET_FILE`, `HARBOR_TELEMETRY="0"`, `LITELLM_LOCAL_MODEL_COST_MAP="True"`, `ANTHROPIC_BASE_URL`, `PYTHONPATH`, and `NO_COLOR="1"` on multi-arm logs). Never `**os.environ`.
2. **Private secret file (`harbor_job.write_secret_file` + `databricks_sandbox._read_secret_file`):**
   - `cap-trial`'s OAuth secret is written to a `0600` file inside a `0700` `tempfile.mkdtemp(prefix="cap-trial-auth-")` directory (outside `/tmp/harbor-jobs/<run_id>` so `copy_out` never uploads it), passed via `CAP_TRIAL_CLIENT_SECRET_FILE`, and removed in `try/finally` on every exit path (normal exit, failure, or exception).
   - `databricks_sandbox.trial_client()` reads `CAP_TRIAL_CLIENT_SECRET_FILE` (with `os.lstat` + `O_NOFOLLOW` + `os.fstat`), refusing missing, non-regular, symlinked, group/world-accessible (`mode & 0o077`), or empty files, and never reads `CAP_TRIAL_CLIENT_SECRET` from `os.environ`.
3. **`terminus-2` paused (Option B):** `harbor_job.py` refuses `--agent terminus-2` before touching the workspace (same pattern as `codex`), because litellm requires `OPENAI_API_KEY` (`cap-eval`'s token) in Harbor's process env. Documented in `bundles/evals/resources/jobs.yml`, `docs/harness-tiers.md`, and `docs/plan.md` (known limit, no gap number).

## 5. Local Verification & Mutation Testing

- Legacy env grep: `grep -rnE 'CAP_TRIAL_CLIENT_SECRET([^_]|$)' evals/harbor/harbor_job.py evals/harbor/cap_harbor/` -> **0 matches** (`LEGACY_ENV_GREP_CLEAN`)
- `ruff check evals/ --extend-exclude 'evals/kit-tests/tasks/*/*/tests/hidden'` -> **All checks passed!**
- `pytest evals/harbor/tests/` -> **773 passed, 52 skipped in 40.49s**
- **Targeted mutants: 11/11 killed (0 survived):**

| Mutant | Mutation | Killing Test |
|---|---|---|
| `M1_pass_os_environ` | Replace allowlist with `env = dict(src)` (`**os.environ`) | `test_trial_identity.py::test_build_harbor_env_scrubs_all_141_serverless_keys_and_secrets` |
| `M2_keep_env_secret` | Re-add `CAP_TRIAL_CLIENT_SECRET` to Harbor env | `test_trial_identity.py::test_build_harbor_env_scrubs_all_141_serverless_keys_and_secrets` |
| `M3_wide_file_mode` | `os.fchmod(fd, 0o644)` instead of `0o600` | `test_trial_identity.py::test_secret_file_permissions_location_and_cleanup_on_failure` |
| `M4_wide_dir_mode` | `os.chmod(secret_dir, 0o755)` instead of `0o700` | `test_trial_identity.py::test_secret_file_permissions_location_and_cleanup_on_failure` |
| `M5_drop_finally_cleanup` | Remove `shutil.rmtree(secret_dir)` in `finally` | `test_harbor_job_golden.py::test_single_run_is_unchanged[skills-mcp-variant]` |
| `M6_allow_terminus_2` | Disable `if a.agent == "terminus-2":` refusal | `test_trial_identity.py::test_harbor_job_refuses_before_touching_the_workspace[extra1]` |
| `M7_sandbox_fallback_env_secret` | Fall back to `os.environ.get("CAP_TRIAL_CLIENT_SECRET")` | `test_trial_identity.py::test_trial_client_reads_secret_file_and_fails_closed` |
| `M8_sandbox_allow_symlink` | Remove `S_ISLNK` / `O_NOFOLLOW` symlink checks | `test_trial_identity.py::test_trial_client_reads_secret_file_and_fails_closed` |
| `M9_sandbox_allow_world_readable` | Remove `st_mode & 0o077` permission checks | `test_trial_identity.py::test_trial_client_reads_secret_file_and_fails_closed` |
| `M10_sandbox_allow_empty_secret` | Remove `if not secret:` empty-file check | `test_trial_identity.py::test_trial_client_reads_secret_file_and_fails_closed` |
| `M11_sandbox_allow_non_regular` | Remove `S_ISREG` regular-file check | `test_trial_identity.py::test_trial_client_reads_secret_file_and_fails_closed` |

## 6. Deployed-Job Databricks Sandbox Proof (PASSED)

After PR `#244` merged (`457b29e33016bef61f1bf52fbe9224f2309cbef5`, `2026-11-27 23:41Z`) and deployed cleanly on dev (`bundles` run `46083870330`, `23:43:47Z`, `bundles/evals` `0/6/0`, empty post-deploy re-plan across all four bundles), we ran the deployed-Job oracle proof on `suites/smoke.yaml` with zero model tokens:

- **Command:** `databricks jobs run-now --no-wait -p harness-deployment` on `cap-harbor-regression` (`job_id: 564048586997144`) with `suite=suites/smoke.yaml`, `agent=oracle`, `attempts=1`, `n_concurrent=2`, `variant=acceptance:mvp-scrubbed-env`.
- **Run ID:** **`190307855912631`** (`2026-11-27 23:45Z–23:53Z`) — **`TERMINATED / SUCCESS`** (all 7 tasks succeeded: `deploy_check`, `harbor`, `integrity`, `mlflow_run`, `quality`, `review`, `gate`).
- **Proof checks:**
  1. **`cap-trial` Sandbox identity via `CAP_TRIAL_CLIENT_SECRET_FILE`:** `harbor` task logs confirmed `trials' Sandboxes are created as 579e6b2f-0e06-4181-8433-6b0409faeeee`.
  2. **Every trial graded with 0 model tokens:** `cap_evals.harbor_trials` recorded `cap-fix-median__ro73iBR` (`cap/fix-median`, `oracle`, `kit_commit = 457b29e33016bef61f1bf52fbe9224f2309cbef5`) with **`reward = 1.0`**, `reward_valid = true`, `exception_type = null`, `input_tokens = null`, `output_tokens = null` (`51s`).
  3. **Zero secrets persisted to volume:** scanned all 14 files under `/Volumes/austin_choi_coding_agent_sandbox/cap_evals/harbor_runs/job-190307855912631/` (including all 4 `config.json` and `lock.json` files: job-level + trial-level) for `CAP_TRIAL_CLIENT_SECRET`, `GRPC_GATEWAY_TOKEN`, `PYSPARK_GATEWAY_SECRET`, `DATABRICKS_TOKEN`, and `dkea|dapi|dose` tokens -> **`TOTAL_SECRET_HITS: 0`**.
