// Versioned read-only Template Library for Value Study Studio (`mcp__cap-kit__get_study_template`, Phase 1, P1-2).
// Strictly anonymized synthetic references — zero customer or vendor strings.

export const STUDY_TEMPLATE_IDS = [
  'from-session',
  'from-pr',
  'metric_template_v1',
  'claims_matrix_v1',
  'calibration_recipe_v1',
  'worked_example_sdk_bundle',
  'byo_agent_journey_v1',
] as const;

export type StudyTemplateId = (typeof STUDY_TEMPLATE_IDS)[number];

export interface StudyTemplateAsset {
  id: StudyTemplateId;
  version: string;
  title: string;
  summary: string;
  body: Record<string, unknown>;
}

export const STEP_4_GUIDE =
  'For an empty Step 4 catalog, send payloadJson as a JSON string like ' +
  '{"checks":[{"name":"correct_output","description":"Output matches independently computed totals.","required":true}]}. ' +
  'Use only these fields. Supply 1–5 binary checks with unique lower_snake_case names (start with a letter, max 64 characters) and observable pass conditions (1–200 characters). ' +
  'The server drafts test metrics. required=true means all tests must pass (score 1), false means report-only. ' +
  'For edits or collectors, send the full metrics array and preserve unchanged entries.';

// Keep the edit contract available with the current screen, without a sequence of template lookups.
export const STEP_7_GUIDE =
  'For a run setup request, call get_study_state once with step 7. Use setup_context and the saved plan. ' +
  'Use propose_study_step next when the requested setup is specified. No template lookup or other step read is needed for this format. ' +
  'Only look up missing service names, at most once per service list. A proposed name still requires access checks before launch. ' +
  'Send step 7 with payloadJson containing a complete plan, never an arms_plan wrapper. ' +
  'Use job_key cap_harbor_regression for Claude Code or cap_harbor_codex for Codex. Use planned_attempts for attempts and default n_concurrent to 2. ' +
  'For a first measurement set baseline_only true and arms to []. For a comparison omit baseline_only. Current is implicit. ' +
  'Example shape for raw Claude Code versus a candidate with one managed tool, with placeholder names to replace: ' +
  '{"job_key":"cap_harbor_regression","attempts":5,"n_concurrent":2,"current_model":"anthropic/<catalog>.cap_gateway.<service>","shipped_components":"none","arms":[{"name":"with-tool","mcp_servers":"<catalog>.<schema>.<tool>"}]}. ' +
  'Use a comma-separated string for mcp_servers. For Codex use the openai/ prefix. Never copy placeholders. ' +
  'Omit current_model if no model was selected. A candidate inherits it when model is omitted. Omit variant and report_pair for a single change. ' +
  'Keep published components unless the user wants an isolated setup. Do not change workspace defaults to make the comparison.';

const TEMPLATES: Readonly<Record<StudyTemplateId, StudyTemplateAsset>> = {
  'from-session': {
    id: 'from-session',
    version: '1.0',
    title: 'Harbor Task Template (from-session)',
    summary:
      'Distills uploaded ATIF session exports into an offline ubuntu:24.04 task with hidden tests, /opt/cap-base.sha256 anti-tamper manifest, and 3-point proof (solve=1, weak<1, nop=0).',
    body: {
      repo_path: 'evals/harbor/task-template/from-session/',
      required_files: ['task.toml', 'instruction.md', 'environment/Dockerfile', 'solution/solve.sh', 'tests/verify.sh'],
      proof_rule: 'solve.sh = 1.0, weak.sh < 1.0, nop = 0.0, integrity = clean',
    },
  },
  'from-pr': {
    id: 'from-pr',
    version: '1.0',
    title: 'Harbor Task Template (from-pr)',
    summary:
      'Replays a merged pull request at base_sha (post-base git history stripped, offline) using the maintainer-authored test files verbatim.',
    body: {
      repo_path: 'evals/harbor/task-template/from-pr/',
      required_files: ['task.toml', 'instruction.md', 'solution/solve.sh', 'tests/hidden/', 'tests/verify.sh'],
      proof_rule: 'oracle (solve.sh) = 1.0, nop = 0.0, zero post-base commits',
    },
  },
  metric_template_v1: {
    id: 'metric_template_v1',
    version: '1.1',
    title: 'Step 4 checks and collector metrics',
    summary:
      STEP_4_GUIDE +
      ' The body is one example array entry for an allowlisted CLI collector. Only gating collectors use gating_threshold. They require parent-process provenance and fail_closed parsing. Restore repository configuration from the original checkout before scoring. This example requires pyproject.toml.',
    body: {
      schema_version: 1,
      template_id: 'lint_pass',
      name: 'lint_pass',
      description: 'Ruff reports no lint violations.',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0.0, 1.0],
      unit: null,
      gating_threshold: 1.0,
      source: 'collector',
      provenance: 'parent-process',
      command: {
        argv: ['ruff', 'check', '--config', 'pyproject.toml', '.'],
        restore_pristine_paths: ['pyproject.toml'],
        timeout_sec: 120,
      },
      parse: { mode: 'exit_code_binary', on_parse_error: 'fail_closed' },
    },
  },
  claims_matrix_v1: {
    id: 'claims_matrix_v1',
    version: '1.0',
    title: 'Claims-to-Tasks Matrix Schema',
    summary:
      'Maps every locked Value Card claim (C1..CN) to concrete tasks, work types, and deterministic reward rules.',
    body: {
      suite_name: 'envs/prod/suites/<study-slug>.yaml',
      rows: [
        {
          claim_id: 'C1',
          task_slug: 'fix-bundle-schema',
          origin: 'from_pr',
          work_type: 'bug-fix',
          claims_covered: ['C1'],
          prompt_goal: 'Repair the invalid bundle schema fields so all maintainer unit and CLI checks pass.',
          gating_reward_rule: 'tests_pass == 1 && schema_gate_pass_fraction >= 1.0',
          report_only_metrics: ['latency_p50_sec'],
        },
      ],
    },
  },
  calibration_recipe_v1: {
    id: 'calibration_recipe_v1',
    version: '1.0',
    title: 'Non-Circular Trust Check Recipe (Step 8)',
    summary:
      'Two-layer calibration with zero study candidate arms: Layer A cap-known-answer mutant fidelity + Layer B single-window current / aa-null / known-bad (+ optional known-good-oracle-hint).',
    body: {
      layer_a: {
        job: 'cap-known-answer',
        expected: { reference_pass: 1.0, nop_pass: 0.0, weak_pass: 0.0, fp_upper_bound_max: 0.1 },
      },
      layer_b: {
        arms: ['current', 'aa-null', 'known-bad'],
        optional_arms: ['known-good-oracle-hint'],
        forbidden: ['any study candidate arm'],
        pass_rule: 'aa-null is NOT Better/Worse AND known-bad IS Worse/Broken',
      },
    },
  },
  worked_example_sdk_bundle: {
    id: 'worked_example_sdk_bundle',
    version: '1.0',
    title: 'Anonymized Worked Example: Internal SDK Bundle Study',
    summary:
      'End-to-end synthetic reference study illustrating G1 ground truth + falsifier, G2 zero productivity assumptions, G3 deterministic external CLI gates, and G6 zero customer terms.',
    body: {
      study_id: 'example-sdk-bundle-study',
      value_card: {
        claims: [
          {
            claim_id: 'C1',
            claim_text:
              'Guided SDK skill increases pass@1 on independent bundle-validation tasks versus the bare model.',
            estimand: 'fixed_suite',
            pre_registered_claim: 'better',
            ground_truth_source: 'external_cli_grader',
            ground_truth_ref: 'Independent bundle-validator CLI v1.4.0 + maintainer merged PR pytests',
            falsifier_rule: 'Candidate ci_low <= 0 vs current OR A/A calibration false-flags Better',
            sequence_order: 1,
          },
        ],
        non_productivity_caveat:
          'On these 10 tasks, pass@1 and external CLI gate pass fractions are measured directly; no developer hours saved are assumed.',
        planned_attempts: 4,
      },
    },
  },
  byo_agent_journey_v1: {
    id: 'byo_agent_journey_v1',
    version: '1.0',
    title: 'Bring Your Own Agent / Runtime Studio Journey (Steps 1, 2, 6, 7)',
    summary:
      'Vendor-agnostic interview & governance checklist for evaluating a custom coding-agent runtime alongside Claude Code native subagents and the base harness in one interleaved 4-arm Harbor run.',
    body: {
      interview_steps: {
        step_1_intake_questions: [
          'How does your agent run (python_sdk, cli_binary, or container_baked)?',
          'Which exact SDK package version + 64-hex SHA-256 (or hash-pinned requirements.lock) is required?',
          'Where do your agent config and driver files live (registered onto /Volumes/<catalog>/cap_evals/study_config/byo/<study_id>-<bundle_slug>/config, never in git)?',
          'What is the direct execve driver argv JSON (argv[0] strictly under /opt/ or /usr/local/bin/, no shell)?',
          'Which non-secret KEY=VALUE environment variables are needed (credentials use SANDBOX_TOKEN_COMMAND, never inline secrets)?',
        ],
        step_2_execution_contract: {
          gateway_auth_mode: 'sandbox_token_command',
          session_id_env: 'CAP_BYO_SESSION_ID',
          trajectory_source: '/logs/agent/events.jsonl',
          usage_source: '/logs/agent/usage.json',
          fail_closed_rules: [
            'Missing or malformed /logs/agent/events.jsonl emits no_trajectory (never a fake clean pass).',
            'Unpriced or missing usage fields stay unknown (never $0).',
            'All customer runtime files stay in UC Volume study_config, never committed to git.',
          ],
        },
        step_6_pin_strategies: [
          {
            strategy: 'custom_image',
            recipe_path: 'evals/harbor/envs/<env>/images/<slug>.yaml',
            requirements: [
              'Digest-pinned base_image (@sha256:<64 hex>)',
              'Exact pkg==version + 64-hex SHA-256 uc_volume_wheels',
              'Built and pushed strictly by adopter CI / Colima (never a Databricks Job or cap-admin)',
            ],
          },
          {
            strategy: 'hash_pinned_requirements',
            volume_path: '/Volumes/<catalog>/cap_evals/study_config/byo/<study_id>-<bundle_slug>/requirements.lock',
            requirements: [
              'Every entry pinned with exact == version and --hash=sha256:<64 hex>',
              'No editable (-e), VCS, URL, or --extra-index-url/--trusted-host directives',
              'allow_apt_venv is never allowed on gated runs',
            ],
          },
        ],
        step_7_canonical_4_arms: [
          {
            arm: 'current',
            role: 'U (implicit base harness + current model baseline)',
            agent: 'claude-code',
          },
          {
            arm: 'u-knowledge',
            role: 'U + customer knowledge (governed skills and/or instructions_file)',
            agent: 'claude-code',
          },
          {
            arm: 'generic-factory',
            role: 'Generic factory using Claude Code native subagents_dir ($CLAUDE_CONFIG_DIR/agents/*.md)',
            agent: 'claude-code',
          },
          {
            arm: 'byo-factory',
            role: 'Customer BYO agent runtime via --agent command (command_argv_json + command_config_dir + hash-pinned setup_requirements)',
            agent: 'command',
          },
        ],
      },
      governed_volume_layout: {
        combined_slug: '<study_id>-<bundle_slug> (matching ^[a-z0-9][a-z0-9_-]{0,63}$, no dots)',
        paths: {
          config:
            '/Volumes/<catalog>/cap_evals/study_config/byo/<slug>/config (mounted read-only at /etc/cap-byo-agent/config/)',
          requirements:
            '/Volumes/<catalog>/cap_evals/study_config/byo/<slug>/requirements.lock (hash-pinned pip install --require-hashes)',
          dropins:
            '/Volumes/<catalog>/cap_evals/study_config/byo/<slug>/dropins (5[6-9]-*.json only; 56-trial-attribution.json refused)',
          subagents:
            '/Volumes/<catalog>/cap_evals/study_config/subagents/<slug> (lowercase .md <= 64 KiB for generic-factory cross-runtime comparison)',
          instructions:
            '/Volumes/<catalog>/cap_evals/study_config/instructions/<slug>/CLAUDE.md (optional lead instructions for U+knowledge / generic-factory)',
        },
      },
      blocked_inputs: [
        'Unpinned SDKs (missing ==version or missing 64-hex SHA-256)',
        'Shell commands (sh/bash/zsh/etc.), relative paths, .. traversal, or argv[0] outside /opt/ and /usr/local/bin/',
        'Inline secrets in env_allowlist keys (TOKEN/SECRET/KEY/PASSWORD/AUTH/etc.) or values, and G6 denylist hits',
        'Reserved drop-in 56-trial-attribution.json or non-5[6-9]-*.json filenames',
        'allow_apt_venv / command_allow_apt_venv on gated launches',
      ],
    },
  },
};

export function getStudyTemplateAsset(id: string): StudyTemplateAsset | null {
  if (!Object.prototype.hasOwnProperty.call(TEMPLATES, id)) return null;
  return TEMPLATES[id as StudyTemplateId];
}
