// Known-answer & safety-invariant tests for shared/plain-card.ts (PR-I2b, Co-owner Conditions 1, 2, 3).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ACCESS_TYPES_SOURCE,
  DESTRUCTIVE_ACTION_NAMES,
  NO_ACCESS_CHANGES_TEXT,
  NO_DEVELOPER_CHANGES_TEXT,
  isAccessEntry,
  isDestructiveEntry,
  summarizePlanCard,
} from './plain-card';
import type { StageCard } from './change-types';

const emptyStage = (): StageCard => ({ counts: {}, deletes_and_replaces: [], access: [] });

// Sanitized Release G fixture (real envelope/card shape from Release G upgrade, zero run IDs or secrets).
// Demonstrates ops/cap_kit_ops/envelope.py L150: core's state-only delete of volume grants appears ONLY in
// deletes_and_replaces (not in card.stages.core.access), and Terraform creates 4 databricks_grant resources.
const RELEASE_G_ENVELOPE_STAGES: Record<string, string[]> = {
  core: [
    'update resources.volumes.benchmark_sessions',
    'delete:state_only resources.volumes.benchmark_sessions.grants',
  ],
  admin: ['update resources.apps.cap_admin'],
  terraform: [
    'create databricks_grant.benchmark_sessions_eval',
    'create databricks_grant.benchmark_sessions_approvers',
    'create databricks_grant.approvers_evals[0]',
    'create databricks_grant.benchmark_examples_approvers',
  ],
  telemetry: [],
  evals: [
    'update resources.jobs.cap_benchmark_generate',
    'update resources.jobs.cap_benchmark_intake',
    'update resources.jobs.cap_benchmark_retention',
    'update resources.jobs.cap_evals_on_change',
    'update resources.jobs.cap_harbor_codex',
    'update resources.jobs.cap_harbor_regression',
    'update resources.jobs.cap_harbor_terminus',
    'update resources.jobs.cap_record_trials',
    'update resources.jobs.cap_session_review',
  ],
};

const RELEASE_G_CARD_STAGES: Record<string, StageCard> = {
  core: {
    counts: { update: 1, 'delete:state_only': 1 },
    deletes_and_replaces: ['delete:state_only resources.volumes.benchmark_sessions.grants'],
    access: [], // envelope.py excludes destructive items from access
  },
  admin: { counts: { update: 1 }, deletes_and_replaces: [], access: [] },
  terraform: {
    counts: { create: 4 },
    deletes_and_replaces: [],
    access: [
      'create databricks_grant.benchmark_sessions_eval',
      'create databricks_grant.benchmark_sessions_approvers',
      'create databricks_grant.approvers_evals[0]',
      'create databricks_grant.benchmark_examples_approvers',
    ],
  },
  telemetry: emptyStage(),
  evals: { counts: { update: 9 }, deletes_and_replaces: [], access: [] },
};

// Sanitized Release H fixture (exact envelope & card stages from Release H run, zero run IDs or secrets).
const RELEASE_H_ENVELOPE_STAGES: Record<string, string[]> = {
  core: [],
  admin: [],
  terraform: [],
  telemetry: [],
  evals: [
    'update resources.jobs.cap_benchmark_generate',
    'update resources.jobs.cap_benchmark_intake',
    'update resources.jobs.cap_benchmark_retention',
    'update resources.jobs.cap_evals_on_change',
    'update resources.jobs.cap_harbor_codex',
    'update resources.jobs.cap_harbor_regression',
    'update resources.jobs.cap_harbor_terminus',
    'update resources.jobs.cap_record_trials',
    'update resources.jobs.cap_session_review',
  ],
};

const RELEASE_H_CARD_STAGES: Record<string, StageCard> = {
  core: emptyStage(),
  admin: emptyStage(),
  terraform: emptyStage(),
  telemetry: emptyStage(),
  evals: { counts: { update: 9 }, deletes_and_replaces: [], access: [] },
};

describe('plain-card: Condition 1 (accurate hedging + unhedged red access/destructive banners)', () => {
  it('promotes destructive access changes from deletes_and_replaces into the top red access banner', () => {
    const summary = summarizePlanCard({
      cardStages: {
        core: {
          counts: { 'delete:state_only': 1 },
          deletes_and_replaces: ['delete:state_only resources.volumes.benchmark_sessions.grants'],
          access: [],
        },
        terraform: {
          counts: { delete: 1 },
          deletes_and_replaces: ['delete databricks_grant.old_reader'],
          access: [],
        },
      },
      envelopeStages: {
        core: ['delete:state_only resources.volumes.benchmark_sessions.grants'],
        terraform: ['delete databricks_grant.old_reader'],
      },
    });
    expect(summary.accessChanges.map((a) => a.raw)).toEqual([
      'delete:state_only resources.volumes.benchmark_sessions.grants',
      'delete databricks_grant.old_reader',
    ]);
    expect(summary.destructiveChanges.map((d) => d.raw)).toEqual([
      'delete:state_only resources.volumes.benchmark_sessions.grants',
      'delete databricks_grant.old_reader',
    ]);
    expect(summary.noAccessChangesLine).toBeNull();
    expect(summary.expandRawByDefault).toBe(true);

    // Card-only fallback (without envelopeStages) MUST still promote destructive access items into red access banner.
    const cardOnly = summarizePlanCard({
      cardStages: {
        core: {
          counts: { 'delete:state_only': 1 },
          deletes_and_replaces: ['delete:state_only resources.volumes.benchmark_sessions.grants'],
          access: [],
        },
      },
      envelopeStages: null,
    });
    expect(cardOnly.accessChanges.map((a) => a.raw)).toEqual([
      'delete:state_only resources.volumes.benchmark_sessions.grants',
    ]);
    expect(cardOnly.noAccessChangesLine).toBeNull();
    expect(cardOnly.noDeveloperChangesLine).toBeNull();
  });

  it('recognizes all ACCESS_TYPES, module prefixes, and bundle permissions/grants/model_services', () => {
    expect(isAccessEntry('create module.gw.databricks_grant.x')).toBe(true);
    expect(isAccessEntry('delete module.m["a.b"].databricks_permissions.p')).toBe(true);
    expect(isAccessEntry('update restful_resource.coding_agent_config')).toBe(true);
    expect(isAccessEntry('delete resources.jobs.evals.permissions')).toBe(true);
    expect(isAccessEntry('update resources.model_services.claude')).toBe(true);
    expect(isAccessEntry('update resources.jobs.cap_harbor_codex')).toBe(false);
  });
});

describe('plain-card: Condition 2 (known-answer fixtures from Release G and Release H)', () => {
  it('Release G fixture triggers red access banner (4 grants + 1 state-only grant delete) and exact bucket count sum', () => {
    const summary = summarizePlanCard({
      cardStages: RELEASE_G_CARD_STAGES,
      envelopeStages: RELEASE_G_ENVELOPE_STAGES,
    });
    const totalEnvelopePairs = Object.values(RELEASE_G_ENVELOPE_STAGES).reduce((n, list) => n + list.length, 0);
    const bucketSum = summary.buckets.reduce((n, b) => n + b.count, 0);

    expect(totalEnvelopePairs).toBe(16);
    expect(summary.totalChanges).toBe(16);
    expect(bucketSum).toBe(totalEnvelopePairs);
    expect(summary.unknownCount).toBe(0);

    // Red access banner MUST include both the 4 TF databricks_grant creates AND the state-only core grant delete
    expect(summary.accessChanges).toHaveLength(5);
    expect(summary.accessChanges.map((x) => x.raw)).toContain(
      'delete:state_only resources.volumes.benchmark_sessions.grants'
    );
    expect(summary.accessChanges.map((x) => x.raw)).toContain('create databricks_grant.benchmark_sessions_eval');

    // Red destructive banner includes the state-only delete
    expect(summary.destructiveChanges.map((x) => x.raw)).toEqual([
      'delete:state_only resources.volumes.benchmark_sessions.grants',
    ]);
    expect(summary.noAccessChangesLine).toBeNull();
    expect(summary.expandRawByDefault).toBe(true);
  });

  it('Release H fixture shows 9 evals Job updates and accurately hedged reassurance lines', () => {
    const summary = summarizePlanCard({
      cardStages: RELEASE_H_CARD_STAGES,
      envelopeStages: RELEASE_H_ENVELOPE_STAGES,
    });
    expect(summary.totalChanges).toBe(9);
    expect(summary.buckets.reduce((n, b) => n + b.count, 0)).toBe(9);
    expect(summary.buckets).toHaveLength(1);
    expect(summary.buckets[0]).toMatchObject({ id: 'eval_jobs', count: 9, actions: { update: 9 } });

    expect(summary.accessChanges).toEqual([]);
    expect(summary.destructiveChanges).toEqual([]);
    expect(summary.unknownCount).toBe(0);
    expect(summary.noAccessChangesLine).toBe(NO_ACCESS_CHANGES_TEXT);
    expect(summary.noDeveloperChangesLine).toBe(NO_DEVELOPER_CHANGES_TEXT);
    expect(summary.noAccessChangesLine).not.toMatch(/No one gains/i);
    expect(summary.noDeveloperChangesLine).not.toMatch(/Developers see no change/i);
    expect(summary.expandRawByDefault).toBe(false);
  });
});

describe('plain-card: Condition 3 (unknown key catch-all blocks BOTH reassurance lines)', () => {
  it('places an unrecognized resource key in the catch-all bucket and blocks both reassurance lines', () => {
    const summary = summarizePlanCard({
      cardStages: {
        core: emptyStage(),
        terraform: { counts: { create: 1 }, deletes_and_replaces: [], access: [] },
        evals: { counts: { update: 1 }, deletes_and_replaces: [], access: [] },
      },
      envelopeStages: {
        core: [],
        terraform: ['create databricks_unrecognized_resource.mystery'],
        evals: ['update resources.jobs.cap_harbor_codex'],
      },
    });
    expect(summary.totalChanges).toBe(2);
    expect(summary.buckets.reduce((n, b) => n + b.count, 0)).toBe(2);
    expect(summary.unknownCount).toBe(1);
    const catchAll = summary.buckets.find((b) => b.id === 'other');
    expect(catchAll).toBeDefined();
    expect(catchAll?.label).toBe('Other workspace resources');
    expect(catchAll?.count).toBe(1);

    // BOTH reassurance lines MUST be blocked!
    expect(summary.noAccessChangesLine).toBeNull();
    expect(summary.noDeveloperChangesLine).toBeNull();
    expect(summary.unclassifiedNote).toMatch(/1 unclassified resource/i);
    expect(summary.expandRawByDefault).toBe(true);
  });
});

describe('plain-card: Release L4 cap_assistant admin-only vs developer-facing model_services', () => {
  it('places resources.model_services.cap_assistant in admin_app (not developer-facing) while keeping it in accessChanges', () => {
    const summary = summarizePlanCard({
      cardStages: {
        core: {
          counts: { create: 1 },
          deletes_and_replaces: [],
          access: ['create resources.model_services.cap_assistant'],
        },
        terraform: {
          counts: { create: 1 },
          deletes_and_replaces: [],
          access: ['create databricks_grant.model_service_assistant[0]'],
        },
      },
      envelopeStages: {
        core: ['create resources.model_services.cap_assistant'],
        terraform: ['create databricks_grant.model_service_assistant[0]'],
      },
    });

    expect(summary.totalChanges).toBe(2);
    expect(summary.unknownCount).toBe(0);
    expect(summary.developerFacingCount).toBe(0);
    expect(summary.noDeveloperChangesLine).toBe(NO_DEVELOPER_CHANGES_TEXT);

    const adminBucket = summary.buckets.find((b) => b.id === 'admin_app');
    expect(adminBucket).toBeDefined();
    expect(adminBucket?.items.map((i) => i.key)).toEqual(['resources.model_services.cap_assistant']);
    expect(summary.buckets.find((b) => b.id === 'developer_config')).toBeUndefined();

    expect(isAccessEntry('create resources.model_services.cap_assistant')).toBe(true);
    expect(summary.accessChanges.map((a) => a.raw)).toEqual([
      'create resources.model_services.cap_assistant',
      'create databricks_grant.model_service_assistant[0]',
    ]);
    expect(summary.noAccessChangesLine).toBeNull();
    expect(summary.expandRawByDefault).toBe(true);
  });

  it('still marks developer model services like resources.model_services.coding_fast as developerFacing in developer_config', () => {
    const summary = summarizePlanCard({
      cardStages: {
        core: {
          counts: { create: 1 },
          deletes_and_replaces: [],
          access: ['create resources.model_services.coding_fast'],
        },
      },
      envelopeStages: {
        core: ['create resources.model_services.coding_fast'],
      },
    });

    expect(summary.developerFacingCount).toBe(1);
    expect(summary.noDeveloperChangesLine).toBeNull();
    const devBucket = summary.buckets.find((b) => b.id === 'developer_config');
    expect(devBucket).toBeDefined();
    expect(devBucket?.items.map((i) => i.key)).toEqual(['resources.model_services.coding_fast']);
  });

  it('requires exact parts[2] === cap_assistant (never prefix or substring match)', () => {
    const summary = summarizePlanCard({
      cardStages: {
        core: {
          counts: { create: 2 },
          deletes_and_replaces: [],
          access: [
            'create resources.model_services.cap_assistant_v2',
            'create resources.model_services.my_cap_assistant_svc',
          ],
        },
      },
      envelopeStages: {
        core: [
          'create resources.model_services.cap_assistant_v2',
          'create resources.model_services.my_cap_assistant_svc',
        ],
      },
    });

    expect(summary.buckets.find((b) => b.id === 'admin_app')).toBeUndefined();
    expect(summary.developerFacingCount).toBe(2);
    expect(summary.noDeveloperChangesLine).toBeNull();
  });

  it('places resources.model_services.cap_judge in eval_jobs (not developer-facing) while keeping it in accessChanges', () => {
    const summary = summarizePlanCard({
      cardStages: {
        core: {
          counts: { create: 1 },
          deletes_and_replaces: [],
          access: ['create resources.model_services.cap_judge'],
        },
      },
      envelopeStages: {
        core: ['create resources.model_services.cap_judge'],
      },
    });

    expect(summary.developerFacingCount).toBe(0);
    expect(summary.noDeveloperChangesLine).toBe(NO_DEVELOPER_CHANGES_TEXT);
    const evalBucket = summary.buckets.find((b) => b.id === 'eval_jobs');
    expect(evalBucket?.items.map((i) => i.key)).toEqual(['resources.model_services.cap_judge']);
    expect(summary.accessChanges.map((a) => a.raw)).toEqual(['create resources.model_services.cap_judge']);
  });

  it('shows red access banner when edit_inputs changes terraform.model_service_users', () => {
    const summary = summarizePlanCard({
      cardStages: {
        terraform: {
          counts: { update: 1 },
          deletes_and_replaces: [],
          access: ['update databricks_grant.model_service_users["coding_fast"]'],
        },
      },
      envelopeStages: {
        terraform: ['update databricks_grant.model_service_users["coding_fast"]'],
      },
    });

    expect(summary.accessChanges.length).toBeGreaterThan(0);
    expect(summary.accessChanges.map((a) => a.raw)).toEqual([
      'update databricks_grant.model_service_users["coding_fast"]',
    ]);
    expect(summary.noAccessChangesLine).toBeNull();
    expect(summary.expandRawByDefault).toBe(true);
  });

  it('extracts gateWeakeningWarnings from bracketed changes.report flags and leaves tightening clean', () => {
    const weakened = summarizePlanCard({
      cardStages: {
        evals: {
          counts: { update: 1 },
          deletes_and_replaces: [],
          access: [],
        },
      },
      envelopeStages: {
        evals: ['update resources.jobs.cap_eval_canary'],
      },
      flags: [
        "modify evals/harbor/envs/prod/suites/own-work.profile.yaml [verdict profile changed: its margin, kind, anchors and canaries decide verdicts] [This weakens the gate: margin 0.05 → 0.1] [This weakens the gate: kind capability → regression — Safe and Better can't be shown; regression suites only catch Worse and Broken]",
      ],
    });
    expect(weakened.gateWeakeningWarnings).toEqual([
      'This weakens the gate: margin 0.05 → 0.1',
      "This weakens the gate: kind capability → regression — Safe and Better can't be shown; regression suites only catch Worse and Broken",
    ]);
    expect(weakened.expandRawByDefault).toBe(true);

    const tightened = summarizePlanCard({
      cardStages: {},
      envelopeStages: {},
      flags: [
        'modify evals/harbor/envs/prod/suites/own-work.profile.yaml [verdict profile changed: its margin, kind, anchors and canaries decide verdicts]',
      ],
    });
    expect(tightened.gateWeakeningWarnings).toEqual([]);
  });
});

describe('plain-card: D6 databricks_file classification & ops/envelope.py parity', () => {
  it('criterion 1 & 7: classifies real Release R plan line update databricks_file.clients["clients/install.sh"] as developer_config with developerFacing=true and zero unclassified warning', () => {
    const summary = summarizePlanCard({
      cardStages: {
        core: emptyStage(),
        admin: emptyStage(),
        terraform: { counts: { update: 1 }, deletes_and_replaces: [], access: [] },
        telemetry: emptyStage(),
        evals: { counts: { update: 10 }, deletes_and_replaces: [], access: [] },
      },
      envelopeStages: {
        core: [],
        admin: [],
        terraform: ['update databricks_file.clients["clients/install.sh"]'],
        telemetry: [],
        evals: [
          'update resources.jobs.cap_benchmark_generate',
          'update resources.jobs.cap_benchmark_intake',
          'update resources.jobs.cap_benchmark_retention',
          'update resources.jobs.cap_draft_change',
          'update resources.jobs.cap_evals_on_change',
          'update resources.jobs.cap_harbor_codex',
          'update resources.jobs.cap_harbor_regression',
          'update resources.jobs.cap_harbor_terminus',
          'update resources.jobs.cap_record_trials',
          'update resources.jobs.cap_session_review',
        ],
      },
    });

    expect(summary.unknownCount).toBe(0);
    expect(summary.unclassifiedNote).toBeNull();
    expect(summary.totalChanges).toBe(11);
    expect(summary.buckets.reduce((sum, b) => sum + b.count, 0)).toBe(11);

    const devBucket = summary.buckets.find((b) => b.id === 'developer_config');
    expect(devBucket).toBeDefined();
    expect(devBucket?.items.map((i) => i.raw)).toEqual(['update databricks_file.clients["clients/install.sh"]']);
    expect(summary.buckets.find((b) => b.id === 'storage_tables')).toBeUndefined();
    expect(summary.buckets.find((b) => b.id === 'other')).toBeUndefined();

    // Must tell approvers developer machines change (blocks noDeveloperChangesLine), while not being an access change
    expect(summary.developerFacingCount).toBe(1);
    expect(summary.noDeveloperChangesLine).toBeNull();
    expect(summary.accessChanges).toEqual([]);
    expect(summary.noAccessChangesLine).toBe(NO_ACCESS_CHANGES_TEXT);
    expect(summary.expandRawByDefault).toBe(false);
  });

  it('criterion 2: classifies databricks_file.change_manifest as eval_jobs (zero unclassified warning)', () => {
    const summary = summarizePlanCard({
      cardStages: {
        terraform: { counts: { update: 1 }, deletes_and_replaces: [], access: [] },
      },
      envelopeStages: {
        terraform: ['update databricks_file.change_manifest'],
      },
    });

    expect(summary.unknownCount).toBe(0);
    expect(summary.unclassifiedNote).toBeNull();
    const evalBucket = summary.buckets.find((b) => b.id === 'eval_jobs');
    expect(evalBucket).toBeDefined();
    expect(evalBucket?.items.map((i) => i.raw)).toEqual(['update databricks_file.change_manifest']);
    expect(summary.accessChanges).toEqual([]);
  });

  it('criterion 3 & 6: unknown types (databricks_foo.x) and substring lookalikes (module.x.databricks_file_foo) still warn as unclassified', () => {
    const summary = summarizePlanCard({
      cardStages: {
        terraform: { counts: { create: 2 }, deletes_and_replaces: [], access: [] },
      },
      envelopeStages: {
        terraform: ['create databricks_foo.x', 'update module.x.databricks_file_foo.clients["clients/install.sh"]'],
      },
    });

    expect(summary.unknownCount).toBe(2);
    expect(summary.unclassifiedNote).toMatch(/2 unclassified resources/i);
    expect(summary.noAccessChangesLine).toBeNull();
    expect(summary.noDeveloperChangesLine).toBeNull();
    expect(summary.expandRawByDefault).toBe(true);
    const otherBucket = summary.buckets.find((b) => b.id === 'other');
    expect(otherBucket?.count).toBe(2);
  });

  it('criterion 4: databricks_file is NOT in ACCESS_TYPES on either app or ops/cap_kit_ops/envelope.py, and ops<->app parity is exact', () => {
    expect(isAccessEntry('update databricks_file.clients["clients/install.sh"]')).toBe(false);
    expect(isAccessEntry('delete databricks_file.clients["policies/claude/prod/52-cap-agent-native.json"]')).toBe(
      false
    );
    expect(isAccessEntry('update databricks_file.change_manifest')).toBe(false);

    const here = dirname(fileURLToPath(import.meta.url));
    const envelopePy = readFileSync(resolve(here, '../../../../ops/cap_kit_ops/envelope.py'), 'utf8');

    // Extract Python ACCESS_TYPES = re.compile(r"..." r"...")
    const pyAccessBlock = /ACCESS_TYPES\s*=\s*re\.compile\(([\s\S]*?)\)\n/.exec(envelopePy);
    expect(pyAccessBlock, 'envelope.py must define ACCESS_TYPES').not.toBeNull();
    const pyAccessPattern = Array.from(pyAccessBlock![1].matchAll(/r"([^"]+)"/g))
      .map((m) => m[1])
      .join('');
    expect(pyAccessPattern).not.toContain('databricks_file');
    expect(ACCESS_TYPES_SOURCE).toBe(`^(?:${pyAccessPattern})$`);

    // Extract Python DESTRUCTIVE = (...)
    const pyDestructiveBlock = /DESTRUCTIVE\s*=\s*\(([^)]+)\)/.exec(envelopePy);
    expect(pyDestructiveBlock, 'envelope.py must define DESTRUCTIVE').not.toBeNull();
    const pyDestructive = Array.from(pyDestructiveBlock![1].matchAll(/"([^"]+)"/g)).map((m) => m[1]);
    expect([...DESTRUCTIVE_ACTION_NAMES].sort()).toEqual([...pyDestructive].sort());
  });

  it.each(['delete', 'replace', 'recreate'])(
    'criterion 5: %s of databricks_file.clients[...] counts as destructive, expands raw envelope, and blocks BOTH reassurance lines',
    (action) => {
      const raw = `${action} databricks_file.clients["policies/claude/prod/52-cap-agent-native.json"]`;
      expect(isDestructiveEntry(raw)).toBe(true);
      expect(isAccessEntry(raw)).toBe(false);

      const summary = summarizePlanCard({
        cardStages: {
          terraform: { counts: { [action]: 1 }, deletes_and_replaces: [raw], access: [] },
        },
        envelopeStages: {
          terraform: [raw],
        },
      });

      expect(summary.unknownCount).toBe(0);
      expect(summary.destructiveChanges.map((d) => d.raw)).toEqual([raw]);
      expect(summary.developerFacingCount).toBe(1);
      expect(summary.noAccessChangesLine).toBeNull();
      expect(summary.noDeveloperChangesLine).toBeNull();
      expect(summary.expandRawByDefault).toBe(true);
    }
  );
});
