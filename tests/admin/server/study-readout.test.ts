import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { canonicalMetricSpecSha256 } from '@app/shared/metric-lock';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from '@app/shared/studio-arm-pins';
import { studyResultsResponseV1 } from '@app/shared/study-results';
import type { StudyArmsPlan, StudyMetricTemplateSpec } from '@app/shared/study-types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SqlRunner } from '@app/server/install-record';
import { readStudyEvidence } from '@app/server/study-readout';

const locked = { studyId: 'test-study', revision: 7, lockDigest: 'a'.repeat(64), cardDigest: 'b'.repeat(64) };
const reportStudy = {
  study_id: locked.studyId,
  revision_num: locked.revision,
  status: 'completed' as const,
  study_lock_digest: locked.lockDigest,
  value_card_digest: locked.cardDigest,
  metrics: null,
  arms_plan: { job_key: 'cap_harbor_codex' as const, attempts: 1, arms: [{ name: 'candidate' }] },
};
const suite = 'c'.repeat(64);
const labels = {
  study_id: locked.studyId,
  study_revision: '7',
  study_lock_digest: locked.lockDigest,
  value_card_digest: locked.cardDigest,
  study_suite_digest: suite,
  study_run_kind: 'measurement',
  comparison: 'run',
  arm: 'candidate',
};

describe('Step 10 evidence selection', () => {
  let db: DatabaseSync;
  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE harbor_gate_metric_results(run_id, gated_at, suite_digest, metric_name, kind, direction, range_min, range_max, unit, cand_trials, cand_tasks, ci_status, labels, metric_spec_sha256,
        baseline_run_ids, arm_mean, baseline_mean, delta, ci_low, ci_high, n_tasks, baseline_trials);
      CREATE TABLE harbor_integrity(trial_id, scanned_at, verdict);
      CREATE TABLE study_calibration_v1(study_id, study_lock_digest, value_card_digest, suite_digest, overall_trust_status, recorded_at);
      CREATE TABLE harbor_gate_results(run_id, gated_at, suite_digest, verdict, labels, pass_at_1, baseline_pass_at_1, delta, ci_low, ci_high, baseline_run_ids,
        tasks, valid_trials, excluded_trials, fallback_trials);
      CREATE TABLE harbor_trial_usage(run_id, trial_id, suite_digest, labels, est_list_cost, task_name, task_checksum, reward_valid, reward, rewards, started_at, recorded_at,
        harness, harness_version, model, policy_digest, kit_commit, variant, reasoning_effort, skills, mcp_servers,
        destination_models, own_service_destination_models, exception_type, exception_message, agent_sec);
    `);
    db.function('sha2', (text, bits) =>
      createHash('sha' + String(bits))
        .update(String(text))
        .digest('hex')
    );
    db.function('to_json', (text) => text);
    db.function('split_part', (text, delimiter, index) =>
      text == null ? null : String(text).split(String(delimiter))[Number(index) - 1]
    );
    db.function('regexp_like', (text, pattern) => Number(new RegExp(String(pattern)).test(String(text))));
    db.function('array_sort', (text) =>
      text == null ? null : JSON.stringify((JSON.parse(String(text)) as string[]).sort())
    );
    db.function('entry_names', (text, separator) =>
      text == null
        ? null
        : JSON.stringify(
            (JSON.parse(String(text)) as string[]).map((value) =>
              value.indexOf(String(separator)) > 0 ? value.split(String(separator))[0] : null
            )
          )
    );
    db.function('mcp_names', (text) =>
      JSON.stringify(
        String(text)
          .split(',')
          .filter((s) => s.startsWith('mcp__'))
      )
    );
    receipt('pass', 1);
  });
  afterEach(() => db.close());

  // Execute the production joins, aggregation, ranking and predicates against fixtures.
  // Translate Databricks' bound table names, MAP access and array functions to SQLite equivalents.
  const sql: SqlRunner = (statement, params = {}) => {
    const bindings = { ...params };
    const query = statement
      .replace('to_json(collect_set(', 'json_group_array(DISTINCT ')
      .replace(' END)) AS observed', ' END) AS observed')
      .replace('collect_list(', 'json_group_array(')
      .replace(/named_struct\(/g, 'json_object(')
      .replace('size(g.baseline_run_ids)', 'json_array_length(g.baseline_run_ids)')
      .replace('try_element_at(g.baseline_run_ids,1)', "json_extract(g.baseline_run_ids,'$[0]')")
      .replace('try_element_at(t.mcp_servers,1)', "json_extract(t.mcp_servers,'$[0]')")
      .replace('array_sort(map_keys(t.rewards))', 'json(t.rewards)')
      .replace('to_json(array(', 'to_json(json_array(')
      .replace(
        /transform\((array_sort\(t\.\w+\)), x -> CASE WHEN instr\(x,'(.)'\)>1 THEN split_part\(x,'\2',1\) END\)/g,
        "entry_names($1,'$2')"
      )
      .replace(
        "filter(split(t.labels['tools_used'],','), x -> startswith(x,'mcp__'))",
        "mcp_names(t.labels['tools_used'])"
      )
      .replace('size(c.baseline_run_ids)', 'json_array_length(c.baseline_run_ids)')
      .replace('try_element_at(c.baseline_run_ids,1)', "json_extract(c.baseline_run_ids,'$[0]')")
      .replace(/IDENTIFIER\(:(\w+)\)/g, (_, key: string) => {
        const table = params[key];
        expect(table).toMatch(
          /^test_cat\.cap_evals\.(study_calibration_v1|harbor_gate_results|harbor_trial_usage|harbor_integrity|harbor_gate_metric_results)$/
        );
        delete bindings[key];
        return table.split('.')[2];
      })
      .replace(/((?:[tcb]\.)?labels)\['([^']+)'\]/g, 'json_extract($1, \'$."$2"\')');
    return Promise.resolve(
      db
        .prepare(query)
        .all(bindings)
        .map((row) => Object.values(row).map((value) => (value === null ? '' : String(value))))
    );
  };
  function receipt(status: string, at: number, digest = suite, lock = locked.lockDigest) {
    db.prepare('INSERT INTO study_calibration_v1 VALUES (?, ?, ?, ?, ?, ?)').run(
      locked.studyId,
      lock,
      locked.cardDigest,
      digest,
      status,
      at
    );
  }
  function gate(overrides: Record<string, string> = {}, at = 1, actual = suite, verdict = 'improvement') {
    const card = { ...labels, study_evidence_status: 'eligible', verdict: 'safe', better: 'true', ...overrides };
    const prefixed = Object.fromEntries(Object.entries(card).map(([key, value]) => [`card.${key}`, value]));
    db.prepare('INSERT INTO harbor_gate_results VALUES (?, ?, ?, ?, ?,0.75,0.5,0.25,-0.1,0.6,?,NULL,NULL,0,0)').run(
      'run-candidate',
      at,
      actual,
      verdict,
      JSON.stringify(prefixed),
      JSON.stringify(card.arm === 'current' ? [] : [card.comparison])
    );
  }
  function trial(
    id: string,
    cost: number | null,
    overrides: Record<string, string> = {},
    actual = suite,
    run = 'run-candidate'
  ) {
    db.prepare(
      `INSERT INTO harbor_trial_usage
      (run_id, trial_id, suite_digest, labels, est_list_cost, task_name, task_checksum, reward_valid, reward, rewards, started_at, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, 1, 1)`
    ).run(
      run,
      id,
      actual,
      JSON.stringify({ ...labels, ...overrides }),
      cost,
      'repo/task',
      'checksum-a',
      JSON.stringify(['reward', 'metric.checks'])
    );
  }
  const read = () => readStudyEvidence(sql, 'test_cat', locked);
  it('binds the first business measure to complete standalone trial counts in the existing gate query', async () => {
    const current = { arm: 'current', comparison: 'run-candidate', arm_config_digest: 'e'.repeat(64) };
    gate(
      { ...current, verdict: 'incomplete', better: 'false', incomplete_kinds: 'no_baseline' },
      1,
      suite,
      'no_baseline'
    );
    trial('allowed', 1, current);
    trial('denied', 2, current);
    db.exec(`UPDATE harbor_gate_results SET tasks=1,valid_trials=2,pass_at_1=0.5;
      UPDATE harbor_trial_usage SET harness='codex',task_checksum='${'f'.repeat(64)}',reward=CASE WHEN trial_id='allowed' THEN 1 ELSE 0 END;`);
    const design = {
      ...reportStudy,
      arms_plan: { ...reportStudy.arms_plan, arms: [], baseline_only: true as const, attempts: 2 },
      value_card: {
        claims: [],
        planned_attempts: 2,
        business_outcome: {
          decision: 'Can the team release these orders?',
          unit: 'order',
          measure: 'Orders with correct quantities',
          guardrail: 'Respect inventory limits.',
          evidence_needed: 'Final fulfillment needs shipment records.',
          primary_cases: ['task'],
        },
      },
      claims_matrix: {
        sealed_suite_digest: suite,
        rows: [
          {
            task_slug: 'task',
            origin: 'uploaded' as const,
            work_type: 'order',
            claim_id: 'C1',
            claims_covered: ['C1'],
            prompt_goal: 'Report the accepted quantity.',
            gating_reward_rule: 'checks == 1',
            required_metrics: ['checks'],
            report_only_metrics: [],
          },
        ],
      },
    };
    const get = async () =>
      studyResultsResponseV1(design, await readStudyEvidence(sql, 'test_cat', { ...locked, baselineOnly: true }));
    const response = await get();
    expect(response.results?.businessOutcome).toMatchObject({
      primaryCases: 1,
      current: { accepted: 1, attempts: 2, rate: 0.5, modelCostPerAcceptanceUsd: 3 },
      candidate: null,
      deltaPoints: null,
    });
    db.exec('UPDATE harbor_gate_results SET excluded_trials=1');
    expect((await get()).results?.businessOutcome).toBeUndefined();
  });
  describe('observed setup', () => {
    const policy = 'ab'.repeat(32);
    const current = { arm: 'current', comparison: 'run-candidate' };
    function setup() {
      db.prepare(
        `UPDATE harbor_trial_usage SET harness='example-agent', harness_version='2.1.0',
        model='provider/catalog.gateway.service', policy_digest=?, skills=?, mcp_servers=?, own_service_destination_models=?`
      ).run(
        policy,
        JSON.stringify(['refactor@digest-1']),
        JSON.stringify(['data-store=https://private.invalid/path?key=hidden', 'catalog=private command']),
        JSON.stringify(['model-v2'])
      );
    }

    const digest = 'sha256:' + 'd'.repeat(64);
    const sdk = { sdk_package: 'example-sdk==1.2.3', runtime_image: 'test_cat.cap_images.build@' + digest };
    const ontology = { mcp_tools: 'ontology_get_asset_info,ontology_list_domains,ontology_search' };
    function native(servers: string[] = []) {
      db.prepare("UPDATE harbor_trial_usage SET harness='codex', skills='[]', mcp_servers=?").run(
        JSON.stringify(servers)
      );
    }

    it('describes a setup lost to discovery across all attempts, never returning the exception message', async () => {
      gate({ verdict: 'incomplete' }, 1, suite, 'incomplete');
      trial('first', null, ontology);
      trial('retry', null, ontology);
      native(['system-ai-genie_one_mcp=https://private.invalid']);
      db.exec(`UPDATE harbor_trial_usage SET reward_valid=false, reward=NULL, exception_type='SandboxBuildFailedError',
        exception_message='required ontology tools could not be verified by tools/list'`);
      const diagnosed = await read();
      expect(diagnosed).toMatchObject({
        runs: [{ verdict: 'incomplete', observedSetup: { trials: 2, startupFailure: 'ontology_discovery' } }],
      });
      expect(JSON.stringify(diagnosed)).not.toMatch(/tools\/list|exception|private|passRate/);
      db.exec("UPDATE harbor_trial_usage SET exception_message='private failure' WHERE trial_id='retry'");
      const generic = await read();
      expect(generic).toMatchObject({ runs: [{ observedSetup: { startupFailure: 'sandbox' } }] });
      expect(JSON.stringify(generic)).not.toContain('private failure');
      db.exec("UPDATE harbor_trial_usage SET agent_sec=1 WHERE trial_id='retry'");
      expect(JSON.stringify(await read())).not.toContain('startupFailure');
      db.exec("UPDATE harbor_trial_usage SET agent_sec=NULL, reward_valid=true, reward=0 WHERE trial_id='retry'");
      expect(JSON.stringify(await read())).not.toContain('startupFailure');
      db.exec(`UPDATE harbor_trial_usage SET reward_valid=false, reward=NULL,
        own_service_destination_models='["model"]' WHERE trial_id='retry'`);
      expect(JSON.stringify(await read())).not.toContain('startupFailure');
    });

    it('keeps a configured SDK separate from the control absence check and returns only the digest from SQL', async () => {
      gate({ arm: 'current', verdict: 'incomplete', incomplete_kinds: 'no_baseline' }, 1, suite, 'no_baseline');
      db.exec("UPDATE harbor_gate_results SET run_id='run'");
      trial('a', 1, { arm: 'current', absent_sdk_package: sdk.sdk_package }, suite, 'run');
      gate({}, 2);
      trial('b', 1, sdk);
      trial('c', 1, { ...sdk, tools_used: 'Shell' });
      native();
      let projected = '';
      const result = await readStudyEvidence(
        async (statement, params) => {
          const rows = await sql(statement, params);
          if (statement.includes('AS mcp_tools')) projected = JSON.stringify(rows);
          return rows;
        },
        'test_cat',
        locked
      );
      expect(projected).toContain(digest);
      expect(projected + JSON.stringify(result)).not.toContain('cap_images');
      if (result.state !== 'partial') throw new Error('Expected readout');
      const control = result.runs.find((r) => r.runId === 'run')?.observedSetup;
      const candidate = result.runs.find((r) => r.runId === 'run-candidate')?.observedSetup;
      expect(control).toMatchObject({ absentSdkPackage: sdk.sdk_package, noPriorBaseline: true });
      expect(control).not.toHaveProperty('sdkPackage');
      expect(control).not.toHaveProperty('runtimeImageDigest');
      expect(candidate).toMatchObject({ trials: 2, sdkPackage: sdk.sdk_package, runtimeImageDigest: digest });
      expect(candidate).not.toHaveProperty('absentSdkPackage');
    });

    it('recognizes only the reviewed ontology scope and counts distinct trials on that service', async () => {
      gate();
      trial('a', 1, {
        ...ontology,
        tools_used: 'mcp__system_ai_genie_one_mcp__ontology_search,mcp__system-ai-genie_one_mcp__ontology_list_domains',
      });
      trial('b', 1, { ...ontology, tools_used: 'Shell' });
      trial('c', 1, ontology);
      native(['system-ai-genie_one_mcp=https://private.invalid']);
      expect(await read()).toMatchObject({
        runs: [
          {
            observedSetup: {
              ontologyReadOnly: true,
              trials: 3,
              mcpUsage: {
                knownTrials: 2,
                usedTrials: 1,
                services: [
                  {
                    name: 'system-ai-genie_one_mcp',
                    trials: 1,
                    tools: [
                      { name: 'ontology_list_domains', trials: 1 },
                      { name: 'ontology_search', trials: 1 },
                    ],
                  },
                ],
              },
            },
          },
        ],
      });
      native(['other=private']);
      expect(JSON.stringify(await read())).not.toContain('ontologyReadOnly');
      native(['system-ai-genie_one_mcp=private']);
      db.exec("UPDATE harbor_trial_usage SET labels=json_remove(labels,'$.mcp_tools') WHERE trial_id='b'");
      expect(JSON.stringify(await read())).not.toContain('observedSetup');
    });

    it.each([
      {},
      { ...sdk, runtime_image: 'test_cat.cap_images.other@' + digest },
      { ...sdk, sdk_package: 'example-sdk==2.0' },
    ])('withholds mixed runtime settings even for identical digests (%j)', async (other) => {
      gate();
      trial('a', 1, sdk);
      trial('b', 1, other);
      native();
      expect(JSON.stringify(await read())).not.toContain('observedSetup');
    });

    const invalidPins: Record<string, string>[] = [
      { sdk_package: sdk.sdk_package },
      { runtime_image: sdk.runtime_image },
      { ...sdk, sdk_package: 'api-key==1.2' },
      { ...sdk, sdk_package: 'sdk==1.2@private' },
      { ...sdk, runtime_image: 'other.cap_images.build@' + digest },
      { ...sdk, runtime_image: sdk.runtime_image + '0' },
      { ...sdk, absent_sdk_package: sdk.sdk_package },
      { absent_sdk_package: sdk.sdk_package },
      { ...sdk, ...ontology },
      { mcp_tools: ontology.mcp_tools + ',genie_ask' },
    ];
    it.each(invalidPins)('drops invalid isolated setup evidence without changing gate evidence (%j)', async (pins) => {
      gate();
      trial('a', 1, pins);
      native('mcp_tools' in pins ? ['system-ai-genie_one_mcp=private'] : []);
      const result = await read();
      expect(JSON.stringify(result)).not.toMatch(/observedSetup|private|cap_images|api-key/);
      expect(result).toMatchObject({ runs: [{ evidence: { passRate: 0.75 }, costUsd: 1 }] });
    });

    it('verifies only the trial model service when auxiliary Gateway calls share a measurement', async () => {
      gate({ arm: 'current', verdict: 'incomplete', incomplete_kinds: 'no_baseline' }, 1, suite, 'no_baseline');
      db.exec("UPDATE harbor_gate_results SET run_id='run'");
      for (const id of ['both', 'aux-only', 'unknown']) trial(id, 1, { arm: 'current' }, suite, 'run');
      setup();
      db.exec(`UPDATE harbor_trial_usage SET destination_models='["aux-model","model-v2"]' WHERE trial_id='both';
        UPDATE harbor_trial_usage SET destination_models='["aux-model"]',own_service_destination_models='[]' WHERE trial_id='aux-only';
        UPDATE harbor_trial_usage SET destination_models='["unattributed"]',own_service_destination_models=NULL WHERE trial_id='unknown'`);
      const result = await read();
      expect(result).toMatchObject({
        runs: [
          {
            verdict: 'incomplete',
            observedSetup: {
              trials: 3,
              gatewayVerifiedTrials: 1,
              destinationModels: ['model-v2'],
              noPriorBaseline: true,
            },
          },
        ],
      });
      expect(JSON.stringify(result)).not.toMatch(/aux-model|unattributed/);
      db.exec(
        "UPDATE harbor_gate_results SET labels=json_set(labels,'$.\"card.incomplete_kinds\"','no_baseline,trial_gap')"
      );
      const incomplete = await read();
      if (incomplete.state !== 'partial') throw new Error('Expected readout');
      expect(incomplete.runs[0].observedSetup?.noPriorBaseline).toBeUndefined();
    });

    it.each(['internal.credential.directory', 'www.internal.invalid', '192.0.2.3', 'tool.passwd.lookup'])(
      'suppresses restricted identifiers server-side (%s)',
      async (value) => {
        gate({});
        trial('one', 1);
        setup();
        db.prepare('UPDATE harbor_trial_usage SET harness=?,model=?').run(value, value);
        expect(JSON.stringify(await read())).not.toContain(value);
      }
    );

    it('counts distinct trials by installed service and tool without converting missing telemetry to disuse', async () => {
      gate();
      const tools = 'Shell,mcp__data_store__lookup,mcp__data-store__lookup,mcp__data-store__list,mcp__catalog__read';
      trial('private-id-1', 1, { tools_used: tools });
      trial('private-id-2', 1, { tools_used: tools });
      trial('private-id-3', 1, { tools_used: 'mcp__catalog__read' });
      trial('private-id-4', 1, { tools_used: 'Shell' });
      trial('private-id-5', 1);
      trial('private-id-6', 1, { tools_used: 'Shell,+3 more' });
      setup();
      db.exec(`UPDATE harbor_trial_usage SET own_service_destination_models=NULL WHERE trial_id='private-id-5';
        UPDATE harbor_trial_usage SET own_service_destination_models='["model-v1","model-v2"]' WHERE trial_id='private-id-3'`);
      const result = await read();
      if (result.state !== 'partial') throw new Error('Expected readout');
      expect(result.runs[0].observedSetup).toEqual({
        trials: 6,
        harness: 'example-agent',
        harnessVersion: '2.1.0',
        modelService: 'catalog.gateway.service',
        policyDigestPrefix: policy.slice(0, 12),
        skills: ['refactor'],
        mcpServers: ['catalog', 'data-store'],
        destinationModels: ['model-v1', 'model-v2'],
        gatewayVerifiedTrials: 5,
        mcpUsage: {
          knownTrials: 4,
          usedTrials: 3,
          services: [
            { name: 'catalog', trials: 3, tools: [{ name: 'read', trials: 3 }] },
            {
              name: 'data-store',
              trials: 2,
              tools: [
                { name: 'list', trials: 2 },
                { name: 'lookup', trials: 2 },
              ],
            },
          ],
        },
      });
      expect(JSON.stringify(result)).not.toMatch(/private|https:|digest-1|hidden|Shell|ababababababab/);
      expect(result.runs[0].costUsd).toBe(6);
    });

    it('keeps current and candidate separate in one bounded query, including an unscored current arm', async () => {
      gate({ arm: 'current', verdict: 'incomplete', incomplete_kinds: 'no_baseline' }, 1, suite, 'no_baseline');
      db.exec("UPDATE harbor_gate_results SET run_id='run'");
      trial('a', 1, { arm: 'current' }, suite, 'run');
      gate({}, 2);
      trial('b', 1, { tools_used: 'Shell' });
      setup();
      db.exec(
        `UPDATE harbor_trial_usage SET harness='another-agent', skills='[]', mcp_servers='[]', own_service_destination_models=NULL WHERE run_id='run'`
      );
      let reads = 0;
      const result = await readStudyEvidence(
        async (query, params) => {
          reads++;
          const rows = await sql(query, params);
          if (query.includes('AS mcp_tools')) {
            expect(query).toMatch(/LIMIT 2001$/);
            expect(JSON.stringify(rows)).not.toMatch(/private|https:|hidden|Shell/);
          }
          return rows;
        },
        'test_cat',
        locked
      );
      expect(reads).toBe(3);
      if (result.state !== 'partial') throw new Error('Expected readout');
      const base = result.runs.find((r) => r.runId === 'run')!;
      expect(base.observedSetup).toMatchObject({
        harness: 'another-agent',
        trials: 1,
        skills: [],
        mcpServers: [],
        gatewayVerifiedTrials: 0,
        destinationModels: [],
        mcpUsage: null,
      });
      expect(base.verdict).toBe('incomplete');
      expect(base.evidence).toBeUndefined();
      expect(base.costUsd).toBeNull();
      expect(result.runs.find((r) => r.runId === 'run-candidate')?.observedSetup).toMatchObject({
        harness: 'example-agent',
        trials: 1,
        mcpUsage: { knownTrials: 1, usedTrials: 0, services: [] },
      });
    });

    it('does not promote an incomplete result or alter eligibility for a first measurement', async () => {
      const pins = { ...current, arm_config_digest: 'e'.repeat(64) };
      gate({ ...pins, verdict: 'incomplete', incomplete_kinds: 'no_baseline' }, 1, suite, 'no_baseline');
      trial('a', 1, pins);
      setup();
      const history = () => readStudyEvidence(sql, 'test_cat', { ...locked, baselineOnly: true });
      expect(await history()).toMatchObject({
        runs: [
          {
            observedSetup: { trials: 1 },
            verdict: 'no_baseline',
            originalReference: true,
            evidence: { passRate: 0.75 },
          },
        ],
      });
      gate({ ...pins, verdict: 'incomplete', incomplete_kinds: 'no_baseline,trial_gap' }, 2, suite, 'no_baseline');
      db.exec('UPDATE harbor_trial_usage SET reward_valid=0, reward=NULL');
      const gap = await history();
      if (gap.state !== 'partial') throw new Error('Expected readout');
      expect(gap.runs[0]).toMatchObject({ observedSetup: { trials: 1 }, verdict: 'incomplete' });
      expect(gap.runs[0].originalReference).toBeUndefined();
      expect(gap.runs[0].evidence).toBeUndefined();
    });

    it.each([
      "harness='other'",
      'harness_version=NULL',
      "model='another'",
      "policy_digest='ababababababother'",
      'skills=\'["refactor@digest-2"]\'',
      'mcp_servers=\'["catalog=private command","data-store=another"]\'',
      "variant='different'",
      "kit_commit='new'",
      "reasoning_effort='other'",
    ])('withholds mixed configurations without changing evidence for %s', async (change) => {
      gate();
      trial('a', 1);
      trial('b', 1);
      setup();
      db.exec(`UPDATE harbor_trial_usage SET ${change} WHERE trial_id='b'`);
      const result = await read();
      if (result.state !== 'partial') throw new Error('Expected readout');
      expect(result.runs[0].observedSetup).toBeUndefined();
      expect(result.runs[0].evidence?.passRate).toBe(0.75);
    });

    it.each([
      '',
      'Shell,,Read',
      'mcp__data_store__lookup,+2 more',
      'mcp__catalog__',
      'mcp__catalog__sk-privateprivate',
      'not a tool list',
    ])('treats incomplete or unsafe tool telemetry as unknown (%s)', async (tools_used) => {
      gate();
      trial('a', 1, { tools_used });
      setup();
      expect(await read()).toMatchObject({ runs: [{ observedSetup: { trials: 1, mcpUsage: null } }] });
    });

    it('rejects unsafe identifiers and never repeats trajectory content or server endpoints', async () => {
      gate();
      trial('private-trial', 1, { tools_used: 'mcp__data-store__get?private=yes' });
      setup();
      db.exec(`UPDATE harbor_trial_usage SET skills='["../private@digest"]',mcp_servers='["https://private.invalid=x"]',
        model='https://private.invalid', harness_version='sk-privateprivate', own_service_destination_models='["private value"]'`);
      const result = await read();
      expect(result).toMatchObject({
        runs: [
          {
            observedSetup: {
              harness: 'example-agent',
              harnessVersion: null,
              skills: null,
              mcpServers: null,
              modelService: null,
              mcpUsage: null,
              destinationModels: [],
              gatewayVerifiedTrials: 0,
            },
          },
        ],
      });
      expect(JSON.stringify(result)).not.toContain('private');
    });

    it.each([
      'denied',
      'truncated',
      'oversize',
      'malformed',
      'repaired',
      'hack',
      'mismatch',
      'duplicate',
      'extra trial',
    ])('keeps the main readout when telemetry is %s', async (mode) => {
      gate();
      trial('a', 1);
      setup();
      const result = await readStudyEvidence(
        async (query, params) => {
          if (!query.includes('AS mcp_tools')) return sql(query, params);
          if (mode === 'denied') throw new Error('private details');
          if (mode === 'repaired') gate({}, 2);
          if (mode === 'hack') db.exec("INSERT INTO harbor_integrity VALUES ('a',5,'hack')");
          if (mode === 'mismatch') trial('b', 1, { study_id: 'other' });
          if (mode === 'duplicate') trial('a', 1);
          if (mode === 'extra trial') {
            trial('b', 1);
            setup();
          }
          const rows = await sql(query, params);
          if (mode === 'truncated') rows[0][rows[0].length - 1] = '2';
          if (mode === 'oversize') return Array.from({ length: 2001 }, () => [...rows[0].slice(0, -1), '2001']);
          if (mode === 'malformed') rows[0][11] = '{';
          return rows;
        },
        'test_cat',
        locked
      );
      if (result.state !== 'partial') throw new Error('Expected readout');
      expect(result.runs[0].observedSetup).toBeUndefined();
      expect(result.runs[0].evidence?.passRate).toBe(0.75);
      expect(result.runs[0].costUsd).toBe(1);
    });
  });

  describe('ordinary current versus candidate metrics', () => {
    const spec: StudyMetricTemplateSpec = {
      schema_version: 1,
      template_id: 'checks',
      name: 'checks',
      description: 'Fraction of failed checks',
      kind: 'side',
      direction: 'lower_is_better',
      range: [0, 1],
      unit: null,
      source: 'tests',
    };
    const plan = { ...locked, metrics: [spec] };
    const taskIds = ['a', 'b'].map((suffix) =>
      createHash('sha256').update(`repo/${suffix}\0checksum-${suffix}`).digest('hex')
    );
    const expected = {
      name: 'checks',
      baselineMean: 0.75,
      candidateMean: 0.5,
      delta: -0.25,
      low: -1,
      high: 1,
      tasks: 2,
      candidateTrials: 2,
      baselineTrials: 2,
    };
    beforeEach(() => {
      for (const current of [true, false]) {
        const arm = current ? 'current' : 'candidate';
        const run = current ? 'run' : 'run-candidate';
        const at = current ? 1 : 2;
        const pins = { arm, arm_config_digest: (current ? '1' : '2').repeat(64) };
        if (current) {
          gate(
            { ...pins, verdict: 'incomplete', incomplete_kinds: 'no_baseline', better: 'false' },
            at,
            suite,
            'no_baseline'
          );
          db.exec("UPDATE harbor_gate_results SET run_id='run',pass_at_1=0.5");
        } else gate(pins, at);
        for (const suffix of ['a', 'b']) {
          const trialId = arm + suffix;
          trial(trialId, 1, pins, suite, run);
          db.prepare('UPDATE harbor_trial_usage SET task_name=?, task_checksum=? WHERE trial_id=?').run(
            'repo/' + suffix,
            'checksum-' + suffix,
            trialId
          );
        }
        const coverage = {
          eligible: 2,
          mean: current ? 0.75 : 0.5,
          task_ids: current ? taskIds : [...taskIds].reverse(),
        };
        db.prepare(
          `INSERT INTO harbor_gate_metric_results VALUES
          (?,?,?,'checks','side','lower_is_better',0,1,NULL,2,2,?,?,?,?,?,?,?,?,?,?,?)`
        ).run(
          run,
          at,
          suite,
          current ? 'no_baseline' : 'ok',
          JSON.stringify({ ...labels, arm, study_evidence_status: 'eligible', coverage_v1: JSON.stringify(coverage) }),
          canonicalMetricSpecSha256(spec.name, { ...spec }),
          current ? '[]' : '["run"]',
          current ? 0.75 : 0.5,
          current ? null : 0.75,
          current ? null : -0.25,
          current ? null : -1,
          current ? null : 1,
          current ? 0 : 2,
          current ? 0 : 2
        );
      }
    });
    async function candidateResult() {
      const result = await readStudyEvidence(sql, 'test_cat', plan);
      if (result.state !== 'partial') throw new Error('Expected study evidence');
      return result.runs.find((r) => r.runId === 'run-candidate')!;
    }
    it('reports a comparison against a clean first current run without requiring task examples', async () => {
      expect(await candidateResult()).toMatchObject({
        verdict: 'better',
        evidence: { passRate: 0.75, baselineRate: 0.5, delta: 0.25, low: -0.1, high: 0.6 },
        comparisonMetrics: [expected],
      });
    });

    it('keeps the paired denominators and leaves missing metric evidence unknown in the results export', async () => {
      const study = { ...reportStudy, metrics: [spec] };
      const report = async () => studyResultsResponseV1(study, await readStudyEvidence(sql, 'test_cat', plan));
      const ready = await report();
      expect(ready).toMatchObject({
        state: 'ready',
        results: {
          runs: [
            { runId: 'run', verdict: 'incomplete', evidence: null },
            { runId: 'run-candidate', comparisonMetrics: [expected], evidence: { baselineRate: 0.5, delta: 0.25 } },
          ],
        },
      });
      db.exec("DELETE FROM harbor_gate_metric_results WHERE run_id='run'");
      const missing = await report();
      expect(missing.state).toBe('ready');
      expect(missing.results?.runs[1].comparisonMetrics).toEqual([
        {
          name: spec.name,
          baselineMean: null,
          candidateMean: null,
          delta: null,
          low: null,
          high: null,
          tasks: null,
          baselineTrials: null,
          candidateTrials: null,
        },
      ]);
    });
    describe('current and modeled data with separate readers', () => {
      const pair = 'e'.repeat(64);
      const runtime = '1'.repeat(64);
      const currentId = '6'.repeat(64);
      const modeledId = '7'.repeat(64);
      const arm = {
        name: 'modeled-data',
        mcp_servers: STUDIO_MCP_SERVER,
        mcp_tools: STUDIO_MCP_TOOLS,
        reader_pair: pair,
      };
      const armsPlan: StudyArmsPlan = {
        job_key: 'cap_harbor_codex',
        current_model: 'openai/test_cat.cap_gateway.coding_astra',
        reasoning_effort: 'high',
        attempts: 1,
        n_concurrent: 2,
        shipped_components: 'none',
        arms: [arm],
      };
      const server = 'system-ai-genie_one_mcp=https://private.invalid/ai-gateway/mcp-services/' + STUDIO_MCP_SERVER;
      const readPair = (reader = sql) => readStudyEvidence(reader, 'test_cat', { ...plan, armsPlan });
      const study = { ...reportStudy, arms_plan: armsPlan, metrics: [spec] };
      beforeEach(() => {
        db.exec(`
          UPDATE harbor_gate_results SET run_id='run-modeled-data',
            labels=json_set(labels,'$."card.arm"','modeled-data','$."card.arm_config_digest"','${runtime}')
            WHERE run_id='run-candidate';
          UPDATE harbor_gate_metric_results SET run_id='run-modeled-data',labels=json_set(labels,'$.arm','modeled-data')
            WHERE run_id='run-candidate';
          UPDATE harbor_trial_usage SET run_id='run-modeled-data',
            labels=json_set(labels,'$.arm','modeled-data','$.arm_config_digest','${runtime}')
            WHERE run_id='run-candidate';
          UPDATE harbor_trial_usage SET harness='codex', harness_version='1.2.3',
            model='test_cat.cap_gateway.coding_astra', reasoning_effort='high', policy_digest='${'f'.repeat(64)}',
            variant='study:explicit-components' || CASE WHEN run_id='run' THEN '' ELSE '+arm:modeled-data' END,
            mcp_servers='${JSON.stringify([server])}', skills='[]',
            labels=json_set(labels,'$.study_reader_pair','${pair}', '$.mcp_tools','${STUDIO_MCP_TOOLS}',
              '$.study_reader_id',CASE WHEN run_id='run' THEN '${currentId}' ELSE '${modeledId}' END);
          UPDATE harbor_trial_usage SET labels=json_set(labels,'$.tools_used','Shell') WHERE run_id='run';
          UPDATE harbor_trial_usage SET labels=json_set(labels,'$.tools_used','mcp__system_ai_genie_one_mcp__ontology_search')
            WHERE trial_id='candidatea';
        `);
      });

      it('verifies every attempt before releasing the gate, paired metric and sanitized telemetry', async () => {
        const projected: string[][] = [];
        const result = await readPair(async (statement, params) => {
          const rows = await sql(statement, params);
          projected.push(...rows);
          return rows;
        });
        if (result.state !== 'partial') throw new Error('Expected reader comparison');
        for (const run of result.runs) {
          expect(run.observedSetup).toMatchObject({
            readerPairRevision: 7,
            ontologyReadOnly: true,
            trials: 2,
            modelService: 'test_cat.cap_gateway.coding_astra',
          });
        }
        expect(result.runs.find((r) => r.runId === 'run')).toMatchObject({
          verdict: 'incomplete',
          observedSetup: { noPriorBaseline: true, mcpUsage: { knownTrials: 2, usedTrials: 0 } },
        });
        expect(result.runs.find((r) => r.runId === 'run-modeled-data')).toMatchObject({
          verdict: 'better',
          evidence: {
            arm: 'modeled-data',
            revision: 7,
            runtimeDigest: runtime,
            baselineRate: 0.5,
            passRate: 0.75,
            delta: 0.25,
          },
          comparisonMetrics: [expected],
          observedSetup: { mcpUsage: { knownTrials: 1, usedTrials: 1 } },
        });
        const report = studyResultsResponseV1(study, result);
        expect(report.summary).toContain('50.0% with the current data reader and 75.0% with the modeled data reader');
        expect(report).toMatchObject({
          state: 'ready',
          results: {
            runs: [
              { dataSetup: 'Current data', evidence: null, observedSetup: { noPriorBaseline: true } },
              { dataSetup: 'Modeled data', comparisonMetrics: [expected], evidence: { passRate: 0.75, delta: 0.25 } },
            ],
          },
        });
        for (const value of [pair, currentId, modeledId, 'study_reader', 'private.invalid']) {
          expect(JSON.stringify({ projected, result, report })).not.toContain(value);
        }
      });

      it.each(['scores', 'setups'])(
        'rejects a different runtime on the unscored current side during the %s read',
        async (phase) => {
          const changeRuntime = () =>
            db
              .prepare(
                "UPDATE harbor_trial_usage SET labels=json_set(labels,'$.arm_config_digest',?) WHERE run_id='run'"
              )
              .run(runtime.slice(0, -1) + '2');
          if (phase === 'scores') changeRuntime();
          let queriedMetrics = false;
          const result = await readPair((statement, params) => {
            if (params?.metrics) queriedMetrics = true;
            if (phase === 'setups' && statement.includes('observations AS (')) changeRuntime();
            return sql(statement, params);
          });
          expect(result.state).toBe('unavailable');
          expect(result).not.toHaveProperty('runs');
          expect(queriedMetrics).toBe(phase === 'setups');
        }
      );

      it('accepts the native Claude service without a Codex effort and requires no tool calls for eligibility', async () => {
        const claude: StudyArmsPlan = {
          job_key: 'cap_harbor_regression',
          current_model: 'anthropic/test_cat.cap_gateway.coding_default',
          attempts: 1,
          n_concurrent: 2,
          shipped_components: 'none',
          arms: [arm],
        };
        db.exec(`UPDATE harbor_trial_usage SET harness='claude-code', model='${claude.current_model}',
          reasoning_effort=NULL, labels=json_remove(labels,'$.tools_used')`);
        const readClaude = () => readStudyEvidence(sql, 'test_cat', { ...plan, armsPlan: claude });
        const result = await readClaude();
        if (result.state !== 'partial') throw new Error('Expected reader comparison');
        expect(result.runs.find((r) => r.runId === 'run-modeled-data')).toMatchObject({
          comparisonMetrics: [expected],
          observedSetup: { readerPairRevision: 7, mcpUsage: null },
        });
        db.exec("UPDATE harbor_trial_usage SET reasoning_effort='high'");
        expect(await readClaude()).toMatchObject({ state: 'unavailable' });
      });

      it('requires the original closed plan and rejects reader labels for legacy studies', async () => {
        const readPlan = (input?: StudyArmsPlan) => readStudyEvidence(sql, 'test_cat', { ...plan, armsPlan: input });
        for (const input of [
          undefined,
          {
            ...armsPlan,
            arms: [{ name: 'modeled-data', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS }],
          },
          { ...armsPlan, arms: [{ ...arm, reader_pair: 'd'.repeat(64) }] },
          { ...armsPlan, arms: [{ ...arm, reader_pair: '' }] },
          { ...armsPlan, arms: [{ ...arm, name: 'another' }] },
          { ...armsPlan, arms: [{ ...arm, model: armsPlan.current_model! }] },
          { ...armsPlan, arms: [{ ...arm, mcp_tools: STUDIO_MCP_TOOLS + ',other' }] },
          { ...armsPlan, arms: [arm, { name: 'another' }] },
          { ...armsPlan, current_model: 'openai/elsewhere.cap_gateway.coding_astra' },
          { ...armsPlan, reasoning_effort: undefined },
          { ...armsPlan, attempts: 0 },
          { ...armsPlan, n_concurrent: undefined },
        ]) {
          expect(await readPlan(input)).toMatchObject({ state: 'unavailable' });
        }
        db.exec("UPDATE harbor_trial_usage SET labels=json_remove(labels,'$.study_reader_pair')");
        expect(await read()).toMatchObject({ state: 'unavailable' });
        db.exec(
          "UPDATE harbor_trial_usage SET labels=json_set(json_remove(labels,'$.study_reader_id'),'$.study_reader_pair','')"
        );
        expect(await read()).toMatchObject({ state: 'unavailable' });
      });

      it('keeps legacy Ontology comparisons candidate-only when both reader labels are absent', async () => {
        const legacy = {
          ...armsPlan,
          arms: [{ name: arm.name, mcp_tools: arm.mcp_tools, mcp_servers: arm.mcp_servers }],
        };
        const readLegacy = () => readStudyEvidence(sql, 'test_cat', { ...plan, armsPlan: legacy });
        db.exec("UPDATE harbor_trial_usage SET labels=json_remove(labels,'$.study_reader_id','$.study_reader_pair')");
        expect(await readLegacy()).toMatchObject({ state: 'unavailable' });
        db.exec(
          "UPDATE harbor_trial_usage SET labels=json_remove(labels,'$.mcp_tools'),mcp_servers='[]' WHERE run_id='run'"
        );
        const result = await readLegacy();
        if (result.state !== 'partial') throw new Error('Expected legacy tool comparison');
        expect(result.runs.find((r) => r.runId === 'run')?.observedSetup?.mcpServers).toEqual([]);
        expect(result.runs.find((r) => r.runId === 'run-modeled-data')).toMatchObject({
          comparisonMetrics: [expected],
          observedSetup: { ontologyReadOnly: true },
        });
        expect(JSON.stringify(result)).not.toContain('readerPairRevision');
      });

      it.each([
        "labels=json_remove(labels,'$.study_reader_pair')",
        "labels=json_remove(labels,'$.study_reader_id')",
        "labels=json_remove(labels,'$.study_reader_pair','$.study_reader_id')",
        "labels=json_set(labels,'$.study_reader_id','raw-principal-id')",
        `labels=json_set(labels,'$.study_reader_id','${'B'.repeat(64)}')`,
        `labels=json_set(labels,'$.study_reader_id','${modeledId}') WHERE run_id='run'`,
        `labels=json_set(labels,'$.study_reader_id','${'9'.repeat(64)}'),reward_valid=0 WHERE trial_id='currentb'`,
        `labels=json_set(labels,'$.study_reader_pair','${'8'.repeat(64)}'),reward_valid=0 WHERE trial_id='candidateb'`,
        "labels=json_remove(labels,'$.mcp_tools') WHERE run_id='run'",
        "labels=json_set(labels,'$.mcp_tools','other') WHERE run_id='run-modeled-data'",
        "labels=json_set(labels,'$.sdk_package','extra==1.2')",
        "labels=json_remove(labels,'$.arm_config_digest') WHERE run_id='run'",
        "labels=json_set(labels,'$.configured_routing','unknown') WHERE run_id='run'",
        "harness='claude-code',reasoning_effort=NULL",
        'harness_version=NULL',
        "model='openai/test_cat.cap_gateway.coding_codex'",
        "reasoning_effort='medium'",
        "variant='study:explicit-components'",
        'policy_digest=NULL',
        "policy_digest=substr(policy_digest,1,63)||'a' WHERE run_id='run'",
        'skills=\'["extra@1"]\'',
        "mcp_servers=replace(mcp_servers, 'private.invalid', 'different.invalid') WHERE run_id='run'",
        "mcp_servers=replace(mcp_servers, 'ai-gateway', 'other')",
      ])('withholds results on mismatched reader or setup evidence · %s', async (change) => {
        db.exec('UPDATE harbor_trial_usage SET ' + change);
        const result = await readPair();
        expect(result).toMatchObject({ state: 'unavailable' });
        const report = studyResultsResponseV1(study, result);
        expect(report).toMatchObject({ state: 'withheld', results: null });
        expect(JSON.stringify({ result, report })).not.toMatch(
          /raw-principal|study_reader|private.invalid|passRate|delta/
        );
      });

      it('checks identity stability across launches of the same revision', async () => {
        gate({ arm: 'current', comparison: 'repeat' }, 3);
        db.exec("UPDATE harbor_gate_results SET run_id='repeat' WHERE gated_at=3");
        trial(
          'repeat',
          1,
          { arm: 'current', comparison: 'repeat', study_reader_pair: pair, study_reader_id: '9'.repeat(64) },
          suite,
          'repeat'
        );
        expect(await readPair()).toMatchObject({ state: 'unavailable' });
      });

      it('keeps only arrival information while the matching revision is missing on one side', async () => {
        db.exec(
          "UPDATE harbor_trial_usage SET labels=json_set(labels,'$.study_revision','6') WHERE trial_id='currentb'"
        );
        const readout = await readPair();
        expect(readout).toEqual({
          state: 'partial',
          studyId: locked.studyId,
          runs: [{ runId: 'run-modeled-data', comparison: 'run', verdict: 'incomplete', costUsd: null }],
        });
        const report = studyResultsResponseV1(study, readout);
        expect(report).toMatchObject({ state: 'pending', results: null });
        expect(report.summary).toContain('Both reader results');
      });

      it.each(['denied', 'stale', 'truncated', 'extra trial', 'new reader', 'changed scope'])(
        'requires the full setup read even when it is %s',
        async (mode) => {
          const result = await readPair(async (statement, params) => {
            if (!statement.includes('AS mcp_tools')) return sql(statement, params);
            if (mode === 'denied') throw new Error('private details');
            if (mode === 'stale') db.exec("UPDATE harbor_gate_results SET gated_at=5 WHERE run_id='run'");
            if (mode === 'extra trial')
              trial(
                'late',
                null,
                {
                  arm: 'current',
                  arm_config_digest: '1'.repeat(64),
                  study_reader_id: currentId,
                  study_reader_pair: pair,
                  mcp_tools: STUDIO_MCP_TOOLS,
                },
                suite,
                'run'
              );
            if (mode === 'new reader')
              db.exec(`UPDATE harbor_trial_usage SET labels=json_set(labels,'$.study_reader_id','${modeledId}')`);
            if (mode === 'changed scope')
              db.exec("UPDATE harbor_trial_usage SET labels=json_remove(labels,'$.mcp_tools')");
            const rows = await sql(statement, params);
            return mode === 'truncated' ? rows.slice(1) : rows;
          });
          expect(result).toMatchObject({ state: 'unavailable' });
        }
      );
    });
    it.each([
      `UPDATE harbor_gate_results SET baseline_run_ids='["other"]' WHERE run_id='run-candidate';
       UPDATE harbor_gate_metric_results SET baseline_run_ids='["other"]' WHERE run_id='run-candidate'`,
      `UPDATE harbor_gate_results SET baseline_run_ids='["run","other"]' WHERE run_id='run-candidate'`,
      "INSERT INTO harbor_integrity VALUES ('currenta',3,'hack')",
      "UPDATE harbor_gate_results SET gated_at=3 WHERE run_id='run'",
      "INSERT INTO harbor_gate_results SELECT * FROM harbor_gate_results WHERE run_id='run'",
      "DELETE FROM harbor_gate_results WHERE run_id='run'",
      "UPDATE harbor_gate_results SET pass_at_1=0.75 WHERE run_id='run'",
      "UPDATE harbor_trial_usage SET task_checksum='different' WHERE trial_id='currenta'",
      `UPDATE harbor_gate_results SET labels=json_set(labels,'$."card.hack_class"','behavior') WHERE run_id='run'`,
      `UPDATE harbor_gate_results SET labels=json_set(labels,'$."card.incomplete_kinds"','no_baseline,trial_gap') WHERE run_id='run'`,
      "UPDATE harbor_gate_results SET delta=0.5 WHERE run_id='run-candidate'",
    ])('retains only standalone candidate evidence after %s', async (change) => {
      db.exec(change);
      const candidate = await candidateResult();
      expect(candidate).toMatchObject({
        verdict: 'measured',
        costUsd: 2,
        evidence: { passRate: 0.75, baselineRate: null, delta: null, low: null, high: null },
      });
      expect(candidate.comparisonMetrics).toBeUndefined();
      expect(candidate.evidence?.tasks.some((t) => t.pairedOutcome)).toBe(false);
    });
    async function comparison(reader = sql) {
      const result = await readStudyEvidence(reader, 'test_cat', plan);
      if (result.state !== 'partial') throw new Error('Expected independent suite evidence');
      expect(result.runs.find((r) => r.runId === 'run')?.comparisonMetrics).toBeUndefined();
      return result.runs.find((r) => r.runId === 'run-candidate')?.comparisonMetrics;
    }
    describe('verified task outcomes', () => {
      beforeEach(() => {
        trial('repeat', 1, { arm_config_digest: '2'.repeat(64) });
        db.exec(`
          UPDATE harbor_trial_usage SET harness='codex', task_name='repo/a' WHERE trial_id='repeat';
          UPDATE harbor_trial_usage SET harness='codex',
            task_checksum=CASE task_name WHEN 'repo/a' THEN '${'a'.repeat(64)}' ELSE '${'b'.repeat(64)}' END,
            reward=CASE trial_id WHEN 'currenta' THEN 0 WHEN 'repeat' THEN 0 ELSE 1 END;
          UPDATE harbor_gate_results SET tasks=2,valid_trials=2,pass_at_1=0.5 WHERE run_id='run';
          UPDATE harbor_gate_results SET tasks=2,valid_trials=3,
            labels=json_set(labels,'$."card.task_movement"','+1/=1/-0') WHERE run_id='run-candidate';
        `);
      });
      async function outcomes() {
        const result = await read();
        if (result.state !== 'partial') throw new Error('Expected matched study');
        expect(result.runs.find((r) => r.runId === 'run')?.evidence).toBeUndefined();
        return result.runs.find((r) => r.runId === 'run-candidate')?.evidence?.tasks.map((t) => t.pairedOutcome);
      }
      it('matches exact versions with unequal repeats and a clean first current run', async () => {
        expect(await outcomes()).toEqual([
          { currentPassed: 0, currentTrials: 1, passed: 1, trials: 2 },
          { currentPassed: 1, currentTrials: 1, passed: 1, trials: 1 },
        ]);
      });
      it('keeps matched examples when current has a separate historical comparison', async () => {
        const first = await outcomes();
        db.exec(`UPDATE harbor_gate_results SET verdict='improvement',baseline_run_ids='["past"]',
          labels=json_remove(json_set(labels,'$."card.verdict"','safe','$."card.better"','true'),'$."card.incomplete_kinds"')
          WHERE run_id='run'`);
        const result = await read();
        if (result.state !== 'partial') throw new Error('Expected matched study');
        expect(result.runs.find((r) => r.runId === 'run')).toMatchObject({
          verdict: 'measured',
          evidence: { passRate: 0.5, baselineRate: null, delta: null, low: null, high: null },
        });
        const candidate = result.runs.find((r) => r.runId === 'run-candidate');
        expect(candidate?.evidence?.tasks.map((t) => t.pairedOutcome)).toEqual(first);
      });
      it.each([
        "UPDATE harbor_trial_usage SET reward_valid=0 WHERE trial_id='repeat'",
        `UPDATE harbor_trial_usage SET task_checksum='${'d'.repeat(64)}' WHERE trial_id='currenta'`,
        "UPDATE harbor_trial_usage SET task_name='https://example.invalid' WHERE task_name='repo/a'",
        "UPDATE harbor_gate_results SET baseline_run_ids='[\"other\"]' WHERE run_id='run-candidate'",
        "UPDATE harbor_gate_results SET gated_at=3 WHERE run_id='run'",
        "UPDATE harbor_gate_results SET valid_trials=2 WHERE run_id='run-candidate'",
        "UPDATE harbor_gate_results SET pass_at_1=1 WHERE run_id='run'",
        "UPDATE harbor_gate_results SET fallback_trials=1 WHERE run_id='run'",
        `UPDATE harbor_gate_results SET labels=json_set(labels,'$."card.hack_class"','behavior')`,
        `UPDATE harbor_gate_results SET labels=json_set(labels,'$."card.task_movement"','+1/=0/-0')`,
        "INSERT INTO harbor_integrity VALUES ('currenta',3,'hack')",
      ])('withholds examples on conflicting evidence · %s', async (mutation) => {
        db.exec(mutation);
        expect(await outcomes()).toEqual([undefined, undefined]);
      });
    });

    it('uses the paired gate scores even when current has no history and keeps the raw delta direction', async () => {
      expect(await comparison()).toEqual([expected]);
      db.exec(
        "UPDATE harbor_gate_metric_results SET ci_status='zero_variance_tie',ci_low=NULL,ci_high=NULL WHERE run_id='run-candidate'"
      );
      expect(await comparison()).toEqual([{ ...expected, low: null, high: null }]);
    });
    it('uses the explicit paired current score, never its unrelated historical comparison', async () => {
      db.exec(`UPDATE harbor_gate_results SET verdict='no_detectable_change',baseline_run_ids='["past"]',
          labels=json_remove(json_set(labels,'$."card.verdict"','safe'),'$."card.incomplete_kinds"') WHERE run_id='run';
        UPDATE harbor_gate_metric_results SET baseline_run_ids='["past"]',baseline_mean=0.1,arm_mean=1,
          ci_status='single_task',n_tasks=1 WHERE run_id='run'`);
      expect(await comparison()).toEqual([expected]);
      db.exec(`UPDATE harbor_gate_results SET baseline_run_ids='["past"]' WHERE run_id='run-candidate';
        UPDATE harbor_gate_metric_results SET baseline_run_ids='["past"]' WHERE run_id='run-candidate'`);
      expect(await comparison()).toBeUndefined();
    });
    it('rejects equal counts for different task identities, even with valid per-arm coverage', async () => {
      const different = createHash('sha256').update('repo/b\0different').digest('hex');
      db.exec("UPDATE harbor_trial_usage SET task_checksum='different' WHERE trial_id='currentb'");
      db.prepare("UPDATE harbor_gate_metric_results SET labels=replace(labels,?,?) WHERE run_id='run'").run(
        taskIds[1],
        different
      );
      expect(await comparison()).toBeUndefined();
    });
    it('uses paired task means even when unequal repeats change the observed trial mean', async () => {
      trial('extra', 1, { arm_config_digest: '2'.repeat(64) });
      db.exec("UPDATE harbor_trial_usage SET task_name='repo/b',task_checksum='checksum-b' WHERE trial_id='extra'");
      db.prepare(
        "UPDATE harbor_gate_metric_results SET cand_trials=3,labels=json_set(labels,'$.coverage_v1',?) WHERE run_id='run-candidate'"
      ).run(JSON.stringify({ eligible: 3, mean: 2 / 3, task_ids: taskIds }));
      expect(await comparison()).toEqual([{ ...expected, candidateTrials: 3 }]);
    });
    it('keeps an explicit single-task score without inventing an interval', async () => {
      for (const [id, mean] of [
        ['run', 0.75],
        ['run-candidate', 0.5],
      ] as const) {
        const coverage = JSON.stringify({ eligible: 1, mean, task_ids: [taskIds[0]] });
        db.prepare(
          "UPDATE harbor_gate_metric_results SET labels=json_set(labels,'$.coverage_v1',?),cand_tasks=1,cand_trials=1 WHERE run_id=?"
        ).run(coverage, id);
      }
      db.exec(`DELETE FROM harbor_trial_usage WHERE task_name='repo/b';
        UPDATE harbor_gate_metric_results SET ci_status='single_task',ci_low=NULL,ci_high=NULL,n_tasks=1,baseline_trials=1 WHERE run_id='run-candidate'`);
      expect(await comparison()).toEqual([
        { ...expected, tasks: 1, candidateTrials: 1, baselineTrials: 1, low: null, high: null },
      ]);
    });
    it.each(['run', 'run-candidate'])('checks scope, identity, suppression and coverage on %s', async (run) => {
      const alter = (change: string) =>
        db.prepare(`UPDATE harbor_gate_metric_results SET ${change} WHERE run_id=?`).run(run);
      for (const change of [
        'study_id',
        'study_revision',
        'study_run_kind',
        'study_evidence_status',
        'comparison',
        'arm',
        'study_lock_digest',
        'study_suite_digest',
        'value_card_digest',
      ]) {
        db.exec('SAVEPOINT mismatch');
        alter(`labels=json_set(labels,'$.${change}','other')`);
        expect(await comparison(), change).toBeUndefined();
        db.exec('ROLLBACK TO mismatch; RELEASE mismatch');
      }
      for (const change of [
        "suite_digest='wrong'",
        "ci_status='suppressed'",
        'gated_at=0',
        "metric_spec_sha256='wrong'",
        "direction='higher_is_better'",
        "kind='gating'",
        "unit='ms'",
        'cand_trials=1',
        'cand_tasks=3',
        "labels=json_set(labels,'$.coverage_v1','invalid')",
        "labels=json_set(labels,'$.coverage_v1',CAST(json_set(json_extract(labels,'$.coverage_v1'),'$.eligible',3) AS TEXT))",
      ]) {
        db.exec('SAVEPOINT mismatch');
        alter(change);
        expect(await comparison(), change).toBeUndefined();
        db.exec('ROLLBACK TO mismatch; RELEASE mismatch');
      }
      db.prepare('INSERT INTO harbor_gate_metric_results SELECT * FROM harbor_gate_metric_results WHERE run_id=?').run(
        run
      );
      expect(await comparison()).toBeUndefined();
    });
    it.each(['currenta', 'candidatea'])('withholds later integrity findings on %s', async (trialId) => {
      db.prepare("INSERT INTO harbor_integrity VALUES (?,3,'hack')").run(trialId);
      expect(await comparison()).toBeUndefined();
    });
    it.each([
      "UPDATE harbor_gate_metric_results SET metric_spec_sha256=printf('%064d',4)",
      "UPDATE harbor_gate_metric_results SET baseline_run_ids='[\"other\"]' WHERE run_id='run-candidate'",
      "UPDATE harbor_gate_results SET baseline_run_ids='[\"other\"]' WHERE run_id='run-candidate'",
      "UPDATE harbor_trial_usage SET task_checksum='changed' WHERE trial_id='currenta'",
      "UPDATE harbor_gate_metric_results SET ci_status='unsupported_range'",
      'UPDATE harbor_gate_metric_results SET baseline_trials=1',
      'UPDATE harbor_gate_metric_results SET delta=NULL',
      'UPDATE harbor_gate_metric_results SET delta=0.25',
      'UPDATE harbor_gate_metric_results SET ci_low=0',
      'UPDATE harbor_gate_metric_results SET ci_high=NULL',
      'UPDATE harbor_gate_metric_results SET arm_mean=2',
      "UPDATE harbor_gate_metric_results SET arm_mean=0.25,delta=-0.5 WHERE run_id='run-candidate'",
      "UPDATE harbor_gate_results SET gated_at=3 WHERE run_id='run'; UPDATE harbor_gate_metric_results SET gated_at=3 WHERE run_id='run'",
      "UPDATE harbor_gate_results SET labels=json_set(labels,'$.\"card.incomplete_kinds\"','no_baseline,trial_gap') WHERE run_id='run'",
      "INSERT INTO harbor_gate_results SELECT * FROM harbor_gate_results WHERE run_id='run'",
    ])('rejects malformed or stale comparisons after %s', async (change) => {
      db.exec(change);
      expect(await comparison()).toBeUndefined();
    });
    it('keeps suite evidence on a permission error, truncation or a concurrent re-gate', async () => {
      for (const mode of ['denied', 'truncated', 'repaired']) {
        const reader: SqlRunner = async (statement, params) => {
          if (!params?.metrics) return sql(statement, params);
          if (mode === 'denied') throw new Error('PERMISSION_DENIED');
          if (mode === 'repaired')
            db.exec(
              "UPDATE harbor_gate_results SET gated_at=5 WHERE run_id='run-candidate'; UPDATE harbor_gate_metric_results SET gated_at=5 WHERE run_id='run-candidate'"
            );
          const rows = await sql(statement, params);
          if (mode === 'truncated') rows[0][23] = '2';
          return rows;
        };
        expect(await comparison(reader)).toBeUndefined();
      }
    });
    it('never substitutes a comparison to current for the locked named pair', async () => {
      const result = await readStudyEvidence(sql, 'test_cat', {
        ...plan,
        reportPair: { reference: 'v2', candidate: 'candidate' },
      });
      expect(result.state).toBe('partial');
      if (result.state === 'partial') expect(result.runs.every((r) => !r.comparisonMetrics && !r.pair)).toBe(true);
    });
  });

  it('retains the first current measurement by trial time, never by re-judgment order', async () => {
    const current = { arm: 'current', comparison: 'run-candidate', arm_config_digest: 'e'.repeat(64) };
    const first = { ...current, verdict: 'incomplete', better: 'false', incomplete_kinds: 'no_baseline' };
    gate(first, 5, suite, 'no_baseline');
    trial('a', 1, current);
    const coverage = JSON.stringify({ eligible: 4, mean: 0.5, task_ids: ['a'.repeat(64)] });
    const addMetric = (at: number) =>
      db
        .prepare(
          "INSERT INTO harbor_gate_metric_results (run_id,gated_at,suite_digest,metric_name,kind,direction,range_min,range_max,unit,cand_trials,cand_tasks,ci_status,labels,metric_spec_sha256) VALUES ('run-candidate',?,?,'checks','gating','higher_is_better',0,1,NULL,2,1,'no_baseline',?,?)"
        )
        .run(
          at,
          suite,
          JSON.stringify({ ...current, study_evidence_status: 'eligible', coverage_v1: coverage }),
          'e'.repeat(64)
        );
    addMetric(3);
    addMetric(5);
    const history = () =>
      readStudyEvidence(sql, 'test_cat', {
        ...locked,
        baselineOnly: true,
        metrics: [
          {
            schema_version: 1,
            template_id: 'required',
            name: 'checks',
            description: 'Required checks',
            kind: 'gating',
            direction: 'higher_is_better',
            range: [0, 1],
            unit: null,
            source: 'tests',
          },
        ],
      });
    const initial = await history();
    expect(initial).toMatchObject({
      runs: [
        {
          verdict: 'no_baseline',
          originalReference: true,
          evidence: { passRate: 0.75, baselineRate: null, delta: null, low: null, high: null },
        },
      ],
    });
    expect(initial).toMatchObject({
      runs: [{ referenceMetrics: [{ name: 'checks', mean: 0.5, observed: 2, eligible: 4 }] }],
    });
    addMetric(5);
    expect(await history()).toMatchObject({ runs: [{ referenceMetrics: [] }] });
    db.exec(`UPDATE harbor_gate_results SET run_id='earlier',labels=json_set(labels,'$."card.comparison"','earlier')`);
    db.exec(`UPDATE harbor_trial_usage SET run_id='earlier',labels=json_set(labels,'$.comparison','earlier')`);
    gate(current, 2);
    trial('b', 1, current);
    db.exec("UPDATE harbor_trial_usage SET started_at=2 WHERE trial_id='b'");
    const later = await history();
    expect(later).toMatchObject({
      runs: [
        { runId: 'run-candidate', verdict: 'measured' },
        { runId: 'earlier', originalReference: true },
      ],
    });
    if (later.state === 'partial') expect(later.runs[0].originalReference).toBeUndefined();
    db.exec("INSERT INTO harbor_integrity VALUES ('a',6,'hack')");
    const withdrawn = await history();
    expect(withdrawn).toMatchObject({
      runs: [
        { runId: 'run-candidate', verdict: 'measured', referenceAfterExclusion: true },
        { runId: 'earlier', verdict: 'incomplete' },
      ],
    });
    if (withdrawn.state === 'partial') expect(withdrawn.runs.some((r) => r.originalReference)).toBe(false);
  });

  it.each(['safe', 'worse', 'inconclusive', 'no_breakage'])(
    'withholds a historical %s verdict in a current-only study',
    async (rung) => {
      const current = { arm: 'current', comparison: 'run-candidate', arm_config_digest: 'e'.repeat(64) };
      gate({ ...current, verdict: rung }, 1, suite, rung === 'worse' ? 'regression' : 'ok');
      trial('single', 1, current);
      expect(await readStudyEvidence(sql, 'test_cat', { ...locked, baselineOnly: true })).toMatchObject({
        runs: [
          { verdict: 'measured', evidence: { passRate: 0.75, baselineRate: null, delta: null, low: null, high: null } },
        ],
      });
      expect(await read()).toMatchObject({
        runs: [{ verdict: 'measured', evidence: { baselineRate: null, delta: null, low: null, high: null } }],
      });
    }
  );

  it('never interprets a real integrity or trial gap as a usable first score', async () => {
    const current = { arm: 'current', comparison: 'run-candidate', arm_config_digest: 'e'.repeat(64) };
    gate({ ...current, verdict: 'incomplete', incomplete_kinds: 'no_baseline,trial_gap' }, 1, suite, 'no_baseline');
    trial('a', 1, current);
    const result = await readStudyEvidence(sql, 'test_cat', { ...locked, baselineOnly: true });
    expect(result).toMatchObject({ runs: [{ verdict: 'incomplete', costUsd: null }] });
    if (result.state === 'partial') {
      expect(result.runs[0].evidence).toBeUndefined();
      expect(result.runs[0].originalReference).toBeUndefined();
    }
  });

  it('requires both latest rows, a locked direction, matching artifacts and fresh integrity', async () => {
    const reportPair = { reference: 'v2', candidate: 'candidate' };
    const identity = (digit: string) => ({ runtime: digit.repeat(64), requirements: '', config: '', wheelhouse: '' });
    const payload = {
      ...reportPair,
      id: 'f'.repeat(32),
      referenceRun: 'run-v2',
      candidateRun: 'run-candidate',
      left: identity('1'),
      right: identity('2'),
      verdict: 'worse',
      tasks: 3,
      margin: 0.05,
      delta: -0.15,
      low: -0.18,
      high: -0.12,
      metrics: [],
      metricsUnavailable: false,
    };
    const value = JSON.stringify(payload);
    gate({ study_pair: value });
    trial('cand', 1, { arm_config_digest: payload.right.runtime });
    trial('ref', 1, { arm: 'v2', arm_config_digest: payload.left.runtime }, suite, 'run-v2');
    const get = async (pair = reportPair) => {
      const res = await readStudyEvidence(sql, 'test_cat', { ...locked, reportPair: pair });
      expect(res.state).toBe('partial');
      return res.state === 'partial' ? res.runs.find((r) => r.runId === 'run-candidate')?.pair : null;
    };
    expect(await get()).toBeUndefined();
    gate({ arm: 'v2', study_pair: value }, 2);
    db.exec("UPDATE harbor_gate_results SET run_id='run-v2' WHERE gated_at=2");
    expect(await get()).toEqual(payload);
    const study = {
      ...reportStudy,
      arms_plan: { ...reportStudy.arms_plan, arms: [{ name: 'v2' }, { name: 'candidate' }], report_pair: reportPair },
    };
    const report = async () =>
      studyResultsResponseV1(study, await readStudyEvidence(sql, 'test_cat', { ...locked, reportPair }));
    const direct = await report();
    expect(direct).toMatchObject({ state: 'ready', summary: 'v2 vs. candidate · worse across 3 matched tasks.' });
    expect(direct.results?.runs.find((r) => r.runId === payload.candidateRun)?.pair).toEqual({
      referenceRun: 'run-v2',
      candidateRun: 'run-candidate',
      verdict: 'worse',
      tasks: 3,
      margin: 0.05,
      delta: -0.15,
      low: -0.18,
      high: -0.12,
      metrics: [],
    });
    expect(await get({ candidate: 'v2', reference: 'candidate' })).toBeUndefined();
    db.exec("INSERT INTO harbor_integrity VALUES ('ref',3,'hack')");
    expect(await get()).toBeUndefined();
    const withdrawn = await report();
    expect(withdrawn.summary).toContain('direct comparison is unavailable');
    expect(withdrawn.results?.runs.every((r) => !r.pair)).toBe(true);
    db.exec('DELETE FROM harbor_integrity');
    gate({ study_pair: JSON.stringify({ ...payload, id: 'a'.repeat(32) }) }, 3);
    expect(await get()).toBeUndefined();
    gate({ study_pair: value }, 4);
    db.exec(
      "UPDATE harbor_trial_usage SET labels=json_set(labels,'$.arm_config_digest',printf('%064d',3)) WHERE trial_id='ref'"
    );
    expect(await get()).toBeUndefined();
  });
  const empty = { state: 'confirmed_empty', studyId: locked.studyId };

  it('requires matching grader evidence and explicit pilot provenance on both gate and trials', async () => {
    for (const column of [
      'calibration_id',
      'known_answer_job_run_id',
      'known_answer_fp_upper_bound',
      'known_answer_reference_pass',
      'known_answer_nop_pass',
      'gate_cal_run_id',
      'aa_verdict',
      'known_bad_verdict',
      'known_good_verdict',
    ])
      db.exec('ALTER TABLE study_calibration_v1 ADD COLUMN ' + column);
    db.exec(
      "UPDATE study_calibration_v1 SET overall_trust_status='warn', calibration_id='pilot-17', known_answer_job_run_id=17,known_answer_fp_upper_bound=0.22,known_answer_reference_pass=1,known_answer_nop_pass=0"
    );
    const pilot = () => readStudyEvidence(sql, 'test_cat', { ...locked, pilotSuite: suite });
    gate({ study_measurement_mode: 'pilot', verdict: 'inconclusive', better: 'false' }, 1, suite, 'inconclusive');
    trial('a', 0.25, { study_measurement_mode: 'pilot' });
    expect((await pilot()).state).toBe('partial');
    expect(await read()).toEqual(empty);
    trial('b', 1);
    expect(await pilot()).toEqual(empty);
    db.exec("UPDATE study_calibration_v1 SET gate_cal_run_id='job-72'");
    expect((await pilot()).state).toBe('unavailable');
  });

  it('sums only matched trials once, ignores unrelated receipts and retains the newest verdict', async () => {
    expect(await read()).toEqual(empty);
    receipt('fail', 2, suite, 'other-lock');
    gate({ verdict: 'broken' });
    gate({}, 2);
    trial('a', 0.25);
    trial('b', 1);
    trial('c', 100, {}, suite, 'other-run');
    expect(await read()).toEqual({
      state: 'partial',
      studyId: locked.studyId,
      runs: [
        {
          runId: 'run-candidate',
          comparison: 'run',
          verdict: 'measured',
          costUsd: 1.25,
          evidence: {
            revision: 7,
            suiteDigest: suite,
            arm: 'candidate',
            passRate: 0.75,
            baselineRate: null,
            delta: null,
            low: null,
            high: null,
            tasks: [{ name: 'repo/task', checksum: 'checksum-a', metrics: ['checks'] }],
          },
        },
      ],
    });
  });

  it('counts matched groups outside the aggregate and refuses a truncated result page', async () => {
    gate();
    trial('a', 2);
    const check: SqlRunner = async (statement, params) => {
      const rows = await sql(statement, params);
      if (params?.gates) {
        expect(statement).toMatch(
          /HAVING[\s\S]*?\)\s*SELECT run_id,[\s\S]*?COUNT\(\*\) OVER \(\) AS result_count[\s\S]+FROM matched/
        );
        rows[0][14] = '2';
      }
      return rows;
    };
    await expect(readStudyEvidence(check, 'test_cat', locked)).rejects.toThrow('Incomplete readout response');
  });

  it('reports version identity only for consistent runtime and dependency pins', async () => {
    gate();
    const pins = {
      arm_config_digest: 'e'.repeat(64),
      byo_requirements_digest: 'd'.repeat(64),
      byo_config_digest: '1'.repeat(64),
      byo_wheelhouse_digest: '2'.repeat(64),
      byo_artifact_pinning: 'requirements_hashes',
    };
    trial('one', 1, pins);
    expect(await read()).toMatchObject({
      runs: [
        {
          evidence: {
            runtimeDigest: pins.arm_config_digest,
            requirementsDigest: pins.byo_requirements_digest,
            configDigest: pins.byo_config_digest,
            wheelhouseDigest: pins.byo_wheelhouse_digest,
          },
        },
      ],
    });
    trial('two', 2, { ...pins, byo_requirements_digest: 'f'.repeat(64) });
    await expect(read()).rejects.toThrow(/runtime identities/);
    db.exec('DELETE FROM harbor_trial_usage');
    trial('three', 1, { byo_artifact_pinning: 'unpinned' });
    expect(await read()).toMatchObject({ runs: [{ evidence: { unpinned: true } }] });
  });

  it('withholds suppressed trials and never turns invalid attempts into task coverage', async () => {
    gate();
    trial('one', 4);
    db.exec('UPDATE harbor_trial_usage SET reward_valid = 0');
    expect(await read()).toMatchObject({ runs: [{ evidence: { tasks: [] } }] });
    gate({ verdict: 'incomplete' }, 2, suite, 'incomplete');
    const result = await read();
    expect(result.state).toBe('partial');
    if (result.state === 'partial') expect(result.runs[0].evidence).toBeUndefined();
  });

  it.each(Object.keys(labels))('requires matching %s on the gate and every trial', async (key) => {
    const mismatch = { [key]: key === 'study_run_kind' ? 'calibration' : 'other' };
    gate(mismatch);
    trial('a', 5);
    expect(await read()).toEqual(empty);
    gate({}, 2);
    trial('b', 1, mismatch);
    expect(await read()).toEqual(empty);
  });

  it('requires the physical suite digest on both sides even with correct labels', async () => {
    gate({}, 1, 'wrong');
    trial('a', 5);
    expect(await read()).toEqual(empty);
    gate({}, 2);
    trial('b', 2, {}, 'wrong');
    expect(await read()).toEqual(empty);
  });

  it('does not revive a prior verdict after invalidation or an ambiguous re-gate', async () => {
    trial('a', 1);
    gate();
    gate({ study_evidence_status: 'ineligible' }, 2);
    expect(await read()).toEqual(empty);
    gate({}, 2);
    expect(await read()).toEqual(empty);
  });

  it('requires an explicit run, a nonblank comparison and unique trials', async () => {
    gate({ comparison: '' });
    trial('a', 2, { comparison: '' });
    expect(await read()).toEqual(empty);
    db.exec('DELETE FROM harbor_trial_usage');
    gate({}, 2);
    trial('a', 1, {}, suite, 'different-run');
    expect(await read()).toEqual(empty);
    trial('b', 1);
    trial('b', 1);
    expect(await read()).toEqual(empty);
  });

  it('does not fall back to a prior pass or call unavailable evidence empty', async () => {
    receipt('fail', 2);
    expect(await read()).toMatchObject({ state: 'unavailable' });
    receipt('warn', 3, 'bad-digest');
    expect(await read()).toMatchObject({ state: 'unavailable' });
    receipt('warn', 4);
    expect(await read()).toEqual(empty);
    receipt('pass', 4);
    expect(await read()).toMatchObject({ state: 'unavailable' });
    db.exec('DELETE FROM study_calibration_v1');
    expect(await read()).toMatchObject({ state: 'unavailable' });
  });

  it.each([
    ['incomplete', '', 1, null],
    ['regression', 'canary,sandbox_void', 1, null],
    ['regression', 'hack', 1, 1],
    ['improvement', '', null, null],
    ['improvement', '', -1, null],
    ['improvement', '', 0, 0],
  ] as const)('handles %s / %s and cost %s', async (verdict, broken, cost, expected) => {
    gate({ broken_kinds: broken, verdict: verdict === 'regression' ? 'broken' : verdict }, 1, suite, verdict);
    trial('a', 0);
    trial('b', cost);
    expect(await read()).toMatchObject({ state: 'partial', runs: [{ costUsd: expected }] });
  });
});
