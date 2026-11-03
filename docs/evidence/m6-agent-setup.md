# Evidence: agent-setup timeouts on the -sandbox task images (2026-11-03)

## The problem
- **Frequency.** `AgentSetupTimeoutError` (Harbor's 360 s agent-setup limit) hit 5 of 35 attempts in the first 5-attempt canary runs: 1 of 21 for Claude Code, 4 of 14 for Codex (`m6-nightly-canary.md`). All of them recovered on the automatic re-run.
- **Impact.** The infra-error alert fires at that rate (`m6-eval-dashboard.md`), and it is far above the Phase 2 infra-error target of 2-3%.
- **Agent-setup time by image, Claude Code and Codex trials since 2026-11-02 (`cap_evals.harbor_trials`):**

  | Tasks | Image | Median | p90 | Max |
  |---|---|---|---|---|
  | hello-world, cap-fix-median | default sandbox image (Dockerfile replay) | 19-23 s | 21-25 s | 29 s |
  | fix-git, large-scale-text-editing | prebuilt `-sandbox` | 133-157 s | 137-343 s | 360 s |
  | code-from-image, financial-document-processor | prebuilt `-sandbox` | 161-319 s | 164-360 s | 360 s |

  On the default image the pinned CLI is already installed (`is_requested_version_installed`), so Harbor skips the whole install.

## Where the time goes
- **The install steps.** On a prebuilt image, Harbor's installers first run `ensure_system_dependencies`:
  - Claude Code: `curl bash nodejs npm procps`.
  - Codex: `curl bash nodejs npm ripgrep`.

  That is `apt-get update && apt-get install -y …` for every dependency whose command is missing. The check is `command -v`, run as root (`harbor/agents/installed/base.py@c23909f`, `ensure_system_dependencies` and `SYSTEM_PACKAGES`). After that come the CLI installs:
  - Claude Code: `bootstrap.sh`, a native binary.
  - Codex: nvm, then Node 22, then `npm install -g @openai/codex@<pin>`.
- **Timed in one throwaway sandbox** from `alexgshaw-financial-document-processor:20251031-sandbox`, as the developer (`~/.claude/jobs/f6bc128c/tmp/setup-logs/time_agent_setup.py`, deleted afterwards):

  | Step | Time |
  |---|---|
  | `apt-get update` | 3.7 s |
  | `apt-get install curl nodejs npm ripgrep procps` (**680 packages**; 25 without nodejs and npm) | **225.3 s** |
  | nvm install script | 33.0 s |
  | `nvm install 22` | 3.6 s |
  | `npm install -g @openai/codex@0.166.0` | 6.1 s |
  | Claude Code `bootstrap.sh 2.1.312` | 16.1 s |

- **What that means.** The apt step is most of the limit. Neither harness uses the apt Node: Claude Code installs a native binary, and Codex uses nvm's Node 22.

## The fix (Austin, 2026-11-03: pre-install in the -sandbox images; push from the laptop as the developer)
- **`evals/harbor/sandbox-image/Dockerfile`:**
  - It adds `ca-certificates curl procps ripgrep` (apt, `--no-install-recommends`) to the existing `sudo` layer.
  - It adds Node.js 22.23.4 (LTS, linux-x64) from nodejs.org, checked against its `SHASUMS256.txt` and unpacked into `/usr/local`, as in `clients/Dockerfile`.
  - The build arguments are declared after `/etc/sandbox-image.env` is written, so they stay out of it.
  - The harness CLIs are still installed per trial at the Jobs' pinned versions, so the images don't need rebuilding when a harness pin changes.
- **Rebuilt locally:** fix-git, large-scale-text-editing, code-from-image and financial-document-processor (`alexgshaw/<name>:20251031`).
  - The loaded base images' layers match Docker Hub's tags (top `diff_id` equal).
  - Each build's Node download passed `sha256sum -c`. HTTPS to nodejs.org worked from inside the Colima build, unlike Docker Hub pulls.
- **Checked as a trial sees the image** (root, `PATH` from `/etc/sandbox-image.env`):
  - `curl bash node npm rg pgrep sudo` are all found;
  - node v22.23.4 and npm 10.9.9;
  - no build arguments in the env file;
  - the env file is identical to the previous fix-git image's.
- **Pushed by Austin** with `~/.cap-dev/tmp/push-sandbox-images.sh`, using the U2M credential helper over the same `:20251031-sandbox` tags. The script refuses an image whose local ID differs from the checked one. Registry tags read back with `crane digest`:
  - `alexgshaw-fix-git` `sha256:c7026e330821…`;
  - `alexgshaw-large-scale-text-editing` `sha256:0ec419c89f5f…`;
  - `alexgshaw-code-from-image` `sha256:8352aa9aa7dd…`;
  - `alexgshaw-financial-document-processor` `sha256:de23c913cb6a…`.

  The previous versions stay in the registry, because versions can't be deleted.

## Result
Both eval Jobs ran with `attempts=1` on the new images (Job runs `498598670786187` Claude Code and `336783947451076` Codex). All 6 trials passed with no exception:

| Task | Image | Agent setup before (median) | After |
|---|---|---|---|
| fix-git (Claude Code) | `-sandbox` | 143 s | 29 s |
| large-scale-text-editing (Claude Code) | `-sandbox` | 157 s | 28 s |
| code-from-image (Codex) | `-sandbox` | 238 s | 21 s |
| financial-document-processor (Codex) | `-sandbox` | 319 s | 21 s |
| hello-world, cap-fix-median (Claude Code) | default | 22-23 s | 24 s, 20 s |

That is one trial per task. The nightly canary (5 attempts per task) is the larger sample.
