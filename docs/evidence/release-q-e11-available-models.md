# Release Q E11: Claude Code merges `availableModels` across managed settings (2026-12-03)

E11 lets an eval trial run a candidate model that the developers' model list doesn't offer yet. It writes the run's model into the
trial's `58-trial-model.json` drop-in (`harbor_job.py`, `write_trial_settings`). That only works if Claude Code merges `availableModels`
across managed files instead of letting the later file replace the list. This was untested: `m2-claude-tiers.md:26` read the merge rule
("arrays concatenate") from Claude Code's bundled source, and `m16-spikes.md:100-102` says that rule wasn't observed directly.

This proof observed it, with 0 model tokens.

## Verdict
- **Within the managed (policy) source, `availableModels` concatenates.** That covers base `managed-settings.json` + a drop-in, and
  drop-in + drop-in. A model listed in either file runs; a model listed in neither falls back.
- **Across sources, the managed list wins outright.**
  - A user, project or `--settings` file that lists B doesn't widen the managed list: B fell back.
  - A user file that lists only B doesn't narrow it: managed [A, B] plus user [B] still ran A.
- **Gap 77 holds.** An unlisted model falls back silently: to the built-in default (`claude-opus-5-5`) when no alias env is set, or to
  the opus alias (`ANTHROPIC_DEFAULT_OPUS_MODEL`) under the kit-rendered drop-in. Nothing reports the fallback.
- **Subagents.**
  - With no env, a subagent runs the main model.
  - `CLAUDE_CODE_SUBAGENT_MODEL` is honoured only if the model is listed. An unlisted value silently runs the subagent as the main
    model, not as the default.
  - Harbor `harbor-framework/harbor@3cb6273` (`src/harbor/agents/installed/claude_code.py:1965-1981, 2113-2119`) sets it to the run's
    model when its env has `ANTHROPIC_BASE_URL`, and otherwise leaves it unset. Either way the subagent runs the run's model, so
    listing `[model]` covers it.
- **The first request carries the requested model.** Request 1 was always the main turn. `-p` mode with
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` made no preflight or small-model requests.
- **Env merges per key, and the later drop-in wins.** L3 with no `--model` ran B, from `58-trial-model.json`'s `ANTHROPIC_MODEL`.

## What E11 relies on
- A trial drop-in that adds `availableModels: [<candidate>]` on top of the platform's base file makes an unlisted candidate run (L2-B).
- Drop-ins can only add to the managed list. The kit can't narrow another managed file's list this way, and developers can't widen it
  from user or project settings.
- `model_mismatches` (`cap_harbor/results.py`) stays as the backstop: a trial that ran another model fails the run.

## Setup
- Claude Code `2.1.312` (the `config/dev/client.json` pin), binary sha256 `dc4af28917455e009d26704b82a438353a06149e825b6cdf782908b2d28661f5`.
- The client-test image (Ubuntu 24.04.5, aarch64) in Colima, with a fresh `docker run --rm --network none` per case: no egress and no
  gateway.
- The only credential was `ANTHROPIC_API_KEY=e11-dummy-key`. In L3, the kit fixture's `apiKeyHelper` was replaced with
  `echo e11-dummy-key`.
- `/etc/claude-code` was bind-mounted read-only from each layout below.
- Requests went to a local capture listener on `127.0.0.1:8787` that answers like the Messages API. In agent mode, the listener answers
  the first main turn with an `Agent` tool call, so a subagent request follows.
- The command was `claude -p "E11 main probe: reply with the word ok." --output-format json [--model X]`.
- Model names: A = `scratch.cap_gateway.model_a`, B = `scratch.cap_gateway.model_b`, and C = `scratch.cap_gateway.model_c`, listed
  nowhere. In L3, `model_f` and `model_o` are the kit-shaped haiku and opus aliases.
- Layouts:
  - **L0** is the control: one drop-in, [A] + enforce.
  - **L1** is two drop-ins.
  - **L2** is the Sandbox case: a base file [A] + enforce + env A, and `58-trial-model.json` [B].
  - **L3** is the developer case: the kit's `50-cap-gateway.json` fixture key for key, plus `58-trial-model.json` [B] + env B.

## Captured `model` field of each request (generated from the run logs)
| case | layout | --model | CLAUDE_CODE_SUBAGENT_MODEL | extra source | captured model fields, in request order | stderr |
|---|---|---|---|---|---|---|
| L0-A | L0 | A | - | - | main=scratch.cap_gateway.model_a | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_a","query_source":"sdk"} |
| L0-B | L0 | B | - | - | main=claude-opus-5-5 | - |
| L0-none | L0 | - | - | - | main=claude-opus-5-5 | - |
| L1-A | L1 | A | - | - | main=scratch.cap_gateway.model_a | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_a","query_source":"sdk"} |
| L1-B | L1 | B | - | - | main=scratch.cap_gateway.model_b | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_b","query_source":"sdk"} |
| L1-C | L1 | C | - | - | main=claude-opus-5-5 | - |
| L1-none | L1 | - | - | - | main=claude-opus-5-5 | - |
| L2-A | L2 | A | - | - | main=scratch.cap_gateway.model_a | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_a","query_source":"sdk"} |
| L2-B | L2 | B | - | - | main=scratch.cap_gateway.model_b | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_b","query_source":"sdk"} |
| L2-C | L2 | C | - | - | main=claude-opus-5-5 | - |
| L2-none | L2 | - | - | - | main=scratch.cap_gateway.model_a | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_a","query_source":"sdk"} |
| L3-A | L3 | A | - | - | main=scratch.cap_gateway.model_a | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_a","query_source":"sdk"} |
| L3-B | L3 | B | - | - | main=scratch.cap_gateway.model_b | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_b","query_source":"sdk"} |
| L3-C | L3 | C | - | - | main=scratch.cap_gateway.model_o | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_o[1m]","query_source":"sdk"} |
| L3-none | L3 | - | - | - | main=scratch.cap_gateway.model_b | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_b","query_source":"sdk"} |
| S-L0-B | L0 | B | - | - | main=claude-opus-5-5; subagent=claude-opus-5-5; tool_result=claude-opus-5-5; notification=claude-opus-5-5 | - |
| S-L1-B | L1 | B | - | - | main=scratch.cap_gateway.model_b; subagent=scratch.cap_gateway.model_b; tool_result=scratch.cap_gateway.model_b; notification=scratch.cap_gateway.model_b | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_b","query_source":"sdk"} |
| S-L2-B | L2 | B | - | - | main=scratch.cap_gateway.model_b; subagent=scratch.cap_gateway.model_b; tool_result=scratch.cap_gateway.model_b; notification=scratch.cap_gateway.model_b | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_b","query_source":"sdk"} |
| S-L3-none | L3 | - | - | - | main=scratch.cap_gateway.model_b; subagent=scratch.cap_gateway.model_b; tool_result=scratch.cap_gateway.model_b; notification=scratch.cap_gateway.model_b | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_b","query_source":"sdk"} |
| S-L3-none-subB | L3 | - | B | - | main=scratch.cap_gateway.model_b; subagent=scratch.cap_gateway.model_b; tool_result=scratch.cap_gateway.model_b; notification=scratch.cap_gateway.model_b | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_b","query_source":"sdk"} |
| S-L3-none-subC | L3 | - | C | - | main=scratch.cap_gateway.model_b; subagent=scratch.cap_gateway.model_b; tool_result=scratch.cap_gateway.model_b; notification=scratch.cap_gateway.model_b | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_b","query_source":"sdk"} |
| S-L0-A-subB | L0 | A | B | - | main=scratch.cap_gateway.model_a; subagent=scratch.cap_gateway.model_a; tool_result=scratch.cap_gateway.model_a; notification=scratch.cap_gateway.model_a | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_a","query_source":"sdk"} |
| U-L0-B-user | L0 | B | - | user | main=claude-opus-5-5 | - |
| U-L0-B-project | L0 | B | - | project | main=claude-opus-5-5 | - |
| U-L0-B-flag | L0 | B | - | flag | main=claude-opus-5-5 | - |
| S-L3-A-subB | L3 | A | B | - | main=scratch.cap_gateway.model_a; subagent=scratch.cap_gateway.model_b; tool_result=scratch.cap_gateway.model_a; notification=scratch.cap_gateway.model_a | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_a","query_source":"sdk"} [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_b","query_source":"agent:builtin:general-purpose"} |
| S-L1-A-subB | L1 | A | B | - | main=scratch.cap_gateway.model_a; subagent=scratch.cap_gateway.model_b; tool_result=scratch.cap_gateway.model_a; notification=scratch.cap_gateway.model_a | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_a","query_source":"sdk"} [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_b","query_source":"agent:builtin:general-purpose"} |
| N-L1-A-user | L1 | A | - | user | main=scratch.cap_gateway.model_a | [claude-code:unrecognized_model] {"model":"scratch.cap_gateway.model_a","query_source":"sdk"} |

## Layouts (verbatim)
`L0/managed-settings.d/50-a.json`
```json
{
  "availableModels": [
    "scratch.cap_gateway.model_a"
  ],
  "enforceAvailableModels": true,
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787",
    "ANTHROPIC_CUSTOM_HEADERS": "x-databricks-use-coding-agent-mode: true",
    "CLAUDE_CODE_USE_GATEWAY": "1",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    "DISABLE_AUTOUPDATER": "1"
  }
}
```
`L1/managed-settings.d/50-a.json`
```json
{
  "availableModels": [
    "scratch.cap_gateway.model_a"
  ],
  "enforceAvailableModels": true,
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787",
    "ANTHROPIC_CUSTOM_HEADERS": "x-databricks-use-coding-agent-mode: true",
    "CLAUDE_CODE_USE_GATEWAY": "1",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    "DISABLE_AUTOUPDATER": "1"
  }
}
```
`L1/managed-settings.d/59-b.json`
```json
{
  "availableModels": [
    "scratch.cap_gateway.model_b"
  ]
}
```
`L2/managed-settings.d/58-trial-model.json`
```json
{
  "availableModels": [
    "scratch.cap_gateway.model_b"
  ]
}
```
`L2/managed-settings.json`
```json
{
  "availableModels": [
    "scratch.cap_gateway.model_a"
  ],
  "enforceAvailableModels": true,
  "modelPicker": {
    "replaceBuiltInOptions": true,
    "options": [
      {
        "model": "scratch.cap_gateway.model_a",
        "label": "model_a"
      }
    ]
  },
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787",
    "ANTHROPIC_CUSTOM_HEADERS": "x-databricks-use-coding-agent-mode: true",
    "CLAUDE_CODE_USE_GATEWAY": "1",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    "DISABLE_AUTOUPDATER": "1",
    "ANTHROPIC_MODEL": "scratch.cap_gateway.model_a"
  }
}
```
`L3/managed-settings.d/50-cap-gateway.json`
```json
{
  "apiKeyHelper": "echo e11-dummy-key",
  "model": "scratch.cap_gateway.model_a",
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787",
    "ANTHROPIC_API_KEY": "",
    "ANTHROPIC_AUTH_TOKEN": "",
    "ANTHROPIC_CUSTOM_HEADERS": "x-databricks-use-coding-agent-mode: true",
    "CLAUDE_CODE_USE_GATEWAY": "1",
    "CLAUDE_CODE_API_KEY_HELPER_TTL_MS": "900000",
    "ENABLE_PROMPT_CACHING_1H": "1",
    "ENABLE_TOOL_SEARCH": "true",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "scratch.cap_gateway.model_o",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "scratch.cap_gateway.model_a",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "scratch.cap_gateway.model_f",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    "DISABLE_AUTOUPDATER": "1"
  },
  "availableModels": [
    "scratch.cap_gateway.model_a",
    "scratch.cap_gateway.model_f",
    "scratch.cap_gateway.model_o"
  ],
  "enforceAvailableModels": true,
  "modelPicker": {
    "replaceBuiltInOptions": true,
    "options": [
      {
        "model": "scratch.cap_gateway.model_a",
        "label": "model_a"
      },
      {
        "model": "scratch.cap_gateway.model_f",
        "label": "model_f"
      },
      {
        "model": "scratch.cap_gateway.model_o",
        "label": "model_o"
      }
    ]
  }
}
```
`L3/managed-settings.d/58-trial-model.json`
```json
{
  "availableModels": [
    "scratch.cap_gateway.model_b"
  ],
  "env": {
    "ANTHROPIC_MODEL": "scratch.cap_gateway.model_b"
  }
}
```

## Caveats
- `-p` mode only. The interactive `/model` picker wasn't exercised.
- L2's base file is modelled on the platform's file (`availableModels`, enforce, `modelPicker`, env `ANTHROPIC_MODEL` and gateway env).
  It isn't a copy of a Sandbox's file, so any other keys that file has were absent.
- The names are custom, not Anthropic IDs. How matching works for built-in aliases and families (`opus`, `claude-opus-5-5`) is untested.
- The container is aarch64 and runs as root. Sandboxes are x86_64 and run as non-root `sandbox-agent`. Both use the same JS build and
  the same `/etc/claude-code` paths, but this proof didn't run in a Sandbox.
- The `[claude-code:unrecognized_model]` stderr line appears whenever a custom name actually runs, and never on the fallback. It
  doesn't flag the fallback.

## Still to prove
The live one-task proof on an applied but unlisted candidate (k = 1) is paid and waits for approval. It needs to show four things: the
trial's init model line, gateway rows for the candidate, no model mismatch, and the developers' `coding-agent-config.json` unchanged.
