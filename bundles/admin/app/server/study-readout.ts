import { createHash } from 'node:crypto';
import { z } from 'zod';
import { EXPLICIT_COMPONENTS } from '../shared/action-types';
import { canonicalMetricSpecSha256 } from '../shared/metric-lock';
import { pilotReceiptFromRow } from '../shared/study-calibration';
import { READOUT_UNAVAILABLE, isGenieService, validReaderPlan } from '../shared/study-results-readout';
import {
  READER_ARM,
  READER_PIN,
  STUDIO_MCP_SERVER,
  STUDIO_MCP_TOOLS,
  STUDIO_RUNTIME_IMAGE_RE,
  STUDIO_SDK_PACKAGE_RE,
} from '../shared/studio-arm-pins';
import {
  STUDY_CALIBRATION_TABLE,
  isSafeObservedName,
  type StudyObservedSetup,
  type StudyArmsPlan,
  type StudyMetricTemplateSpec,
  type StudyReadoutResponse,
  type StudyReadoutRun,
  type StudyTaskObservation,
} from '../shared/study-types';
import type { SqlRunner } from './install-record';
import { redactSecrets } from './redact';
import { studyPairSchema, type StudyPairResult } from '../shared/study-pair';

interface LockedIdentity {
  pilotSuite?: string;
  protectedGrading?: true;
  studyId: string;
  revision: number;
  lockDigest: string;
  cardDigest: string;
  armsPlan?: StudyArmsPlan;
  reportPair?: StudyArmsPlan['report_pair'];
  baselineOnly?: boolean;
  metrics?: StudyMetricTemplateSpec[];
}

// Rank before checking eligibility. Re-gating a run can invalidate previously published evidence.
// Databricks needs a separate projection for the window count after the grouped collection.
// The usage view projects every harbor_trials row, including trials without a price.
// Check every trial of the run, so a mixed run cannot become eligible by dropping mismatches.
const MATCHED_SQL = `
WITH ranked AS (
  SELECT run_id, gated_at, suite_digest, verdict, labels, baseline_run_ids, pass_at_1, baseline_pass_at_1, delta, ci_low, ci_high,
         tasks, valid_trials, excluded_trials, fallback_trials,
         RANK() OVER (PARTITION BY run_id ORDER BY gated_at DESC) AS recency,
         COUNT(*) OVER (PARTITION BY run_id, gated_at) AS copies
  FROM IDENTIFIER(:gates)
  WHERE run_id IN (
    SELECT run_id FROM IDENTIFIER(:gates) WHERE labels['card.study_id'] = :study_id
  )
), eligible AS (
  SELECT run_id, gated_at, verdict, baseline_run_ids, pass_at_1, baseline_pass_at_1, delta, ci_low, ci_high, labels['card.comparison'] AS comparison_id,
         labels['card.arm'] AS arm, labels['card.verdict'] AS rung,
         labels['card.study_pair'] AS pair_result, labels['card.incomplete_kinds'] AS incomplete_kinds,
         labels['card.better'] AS better, labels['card.broken_kinds'] AS broken_kinds,
         tasks, valid_trials, excluded_trials, fallback_trials,
         labels['card.hack_class'] AS hack_class, labels['card.task_movement'] AS movement
  FROM ranked
  WHERE recency = 1 AND copies = 1
    AND TRIM(run_id) <> '' AND TRIM(labels['card.comparison']) <> ''
    AND labels['card.study_evidence_status'] = 'eligible'
    AND labels['card.study_run_kind'] = 'measurement'
    AND ((:measurement_mode = '' AND labels['card.study_measurement_mode'] IS NULL)
      OR (:measurement_mode = 'pilot' AND labels['card.study_measurement_mode'] = 'pilot'))
    AND labels['card.study_id'] = :study_id
    AND labels['card.study_revision'] = :revision
    AND labels['card.study_lock_digest'] = :lock_digest
    AND labels['card.value_card_digest'] = :card_digest
    AND labels['card.study_suite_digest'] = :suite_digest
    AND suite_digest = :suite_digest
), bound AS (
SELECT g.gated_at, MIN(COALESCE(t.started_at, t.recorded_at)) AS started, g.run_id, g.comparison_id, g.verdict, g.rung, g.better, g.broken_kinds,
       CASE WHEN COUNT(t.est_list_cost) = COUNT(*) AND MIN(t.est_list_cost) >= 0
            THEN SUM(t.est_list_cost) END AS estimated_usd,
       g.arm, g.baseline_run_ids, g.pass_at_1, g.baseline_pass_at_1, g.delta, g.ci_low, g.ci_high,
       to_json(collect_set(CASE WHEN t.reward_valid AND t.reward IS NOT NULL AND t.task_name IS NOT NULL AND t.task_checksum IS NOT NULL
          THEN named_struct('name',t.task_name,'checksum',t.task_checksum,'metrics',array_sort(map_keys(t.rewards))) END)) AS observed,
       MIN(COALESCE(t.labels['arm_config_digest'],'')) AS runtime_min, MAX(COALESCE(t.labels['arm_config_digest'],'')) AS runtime_max,
       MIN(COALESCE(t.labels['byo_requirements_digest'],'')) AS requirements_min, MAX(COALESCE(t.labels['byo_requirements_digest'],'')) AS requirements_max,
       MIN(COALESCE(t.labels['byo_artifact_pinning'],'')) AS pinning_min, MAX(COALESCE(t.labels['byo_artifact_pinning'],'')) AS pinning_max,
       MIN(COALESCE(t.labels['byo_config_digest'],'')) AS config_min, MAX(COALESCE(t.labels['byo_config_digest'],'')) AS config_max,
       MIN(COALESCE(t.labels['byo_wheelhouse_digest'],'')) AS wheelhouse_min, MAX(COALESCE(t.labels['byo_wheelhouse_digest'],'')) AS wheelhouse_max,
       CASE WHEN MAX(i.last_hack) > g.gated_at THEN NULL ELSE MAX(g.pair_result) END AS pair_result,
       MAX(g.incomplete_kinds) AS incomplete_kinds,
       CASE WHEN MAX(i.last_hack) > g.gated_at THEN 1 ELSE 0 END AS needs_review,
       COUNT(*) AS trial_count,
       MIN(CASE WHEN :reader_pair = '' AND t.labels['study_reader_pair'] IS NULL AND t.labels['study_reader_id'] IS NULL
                 AND (g.arm <> 'current' OR t.labels['mcp_tools'] IS NULL) THEN 1
                WHEN :reader_pair <> '' AND g.arm IN ('current','${READER_ARM}')
                 AND t.labels['study_reader_pair'] = :reader_pair
                 AND length(t.labels['study_reader_id']) = 64
                 AND regexp_like(t.labels['study_reader_id'], '${READER_PIN.source}')
                THEN 1 ELSE 0 END) AS reader_labels_ok,
       MIN(t.labels['study_reader_id']) AS reader_min, MAX(t.labels['study_reader_id']) AS reader_max
FROM eligible g JOIN IDENTIFIER(:usage) t ON g.run_id = t.run_id
LEFT JOIN (
  SELECT trial_id, MAX(scanned_at) AS last_hack FROM IDENTIFIER(:integrity)
  WHERE verdict = 'hack' GROUP BY trial_id
) i ON i.trial_id = t.trial_id
GROUP BY g.run_id, g.comparison_id, g.gated_at, g.verdict, g.rung, g.better, g.broken_kinds,
         g.arm, g.baseline_run_ids, g.pass_at_1, g.baseline_pass_at_1, g.delta, g.ci_low, g.ci_high
HAVING COUNT(DISTINCT t.trial_id) = COUNT(*)
   AND MIN(CASE WHEN t.labels['comparison'] = g.comparison_id
                 AND t.labels['arm'] = g.arm
                 AND t.labels['study_run_kind'] = 'measurement'
                 AND ((:measurement_mode = '' AND t.labels['study_measurement_mode'] IS NULL)
                   OR (:measurement_mode = 'pilot' AND t.labels['study_measurement_mode'] = 'pilot'))
                 AND (CASE WHEN :reader_pair <> '' AND :measurement_mode = 'pilot'
                           THEN CASE WHEN t.reward_valid THEN t.labels['protected_grade']='verified' AND
                                  regexp_like(t.labels['reference_version'], '^(0|[1-9][0-9]{0,18})$')
                                ELSE t.labels['protected_grade'] IS NULL END
                           ELSE t.labels['protected_grade'] IS NULL END)
                 AND t.labels['study_id'] = :study_id
                 AND t.labels['study_revision'] = :revision
                 AND t.labels['study_lock_digest'] = :lock_digest
                 AND t.labels['value_card_digest'] = :card_digest
                 AND t.labels['study_suite_digest'] = :suite_digest
                 AND t.suite_digest = :suite_digest
                THEN 1 ELSE 0 END) = 1
), matched AS (
  -- One stable identity per side across the sealed revision, including failed
  -- attempts and repeats. Only the verification result leaves the warehouse.
  SELECT bound.*,
         CASE WHEN reader_labels_ok = 0 THEN 'invalid'
              WHEN :reader_pair = '' THEN 'legacy'
              WHEN MIN(reader_min) OVER (PARTITION BY arm) <> MAX(reader_max) OVER (PARTITION BY arm) THEN 'invalid'
              WHEN COUNT(*) OVER (PARTITION BY comparison_id) = 1 THEN 'pending'
              WHEN MIN(reader_min) OVER () = MAX(reader_max) OVER () THEN 'invalid'
              ELSE 'paired' END AS reader_status
  FROM bound
)`;

// Reconstruct counts only when every trial was graded and counted. The gate can
// exclude retries, fallback models and quarantines, or count an ungraded crash as
// a failure. Never guess which attempts survived those decisions.
const RUNS_SQL = `${MATCHED_SQL}, linked AS (
  SELECT g.run_id, b.run_id AS current_id
  FROM eligible g JOIN eligible b ON b.run_id=g.comparison_id AND b.arm='current'
    AND b.comparison_id=b.run_id AND b.gated_at<=g.gated_at
  WHERE g.hack_class IS NULL AND b.hack_class IS NULL
    AND (g.arm='current' OR (size(g.baseline_run_ids)=1 AND try_element_at(g.baseline_run_ids,1)=b.run_id))
), task_counts AS (
  SELECT t.run_id, t.task_name, t.task_checksum, COUNT(*) AS attempts,
         SUM(CASE WHEN t.reward >= 1 THEN 1 ELSE 0 END) AS passed
  FROM IDENTIFIER(:usage) t JOIN eligible g ON g.run_id=t.run_id
  WHERE t.reward_valid AND t.reward BETWEEN 0 AND 1
    AND g.excluded_trials=0 AND g.fallback_trials=0 AND g.hack_class IS NULL
  GROUP BY t.run_id, t.task_name, t.task_checksum
), outcomes AS (
  SELECT g.run_id, MAX(g.movement) AS movement,
         to_json(collect_list(named_struct('name',c.task_name,'checksum',c.task_checksum,
                   'passed',c.passed,'trials',c.attempts))) AS counts
  FROM task_counts c JOIN eligible g ON c.run_id=g.run_id
  GROUP BY g.run_id
  HAVING COUNT(*)=MAX(g.tasks) AND SUM(c.attempts)=MAX(g.valid_trials)
)
SELECT run_id, comparison_id, verdict, rung, better, broken_kinds, estimated_usd,
       arm, pass_at_1, baseline_pass_at_1, delta, ci_low, ci_high, observed,
       COUNT(*) OVER () AS result_count, runtime_min, runtime_max, requirements_min, requirements_max,
       pinning_min, pinning_max, config_min, config_max, wheelhouse_min, wheelhouse_max, pair_result, incomplete_kinds, started, needs_review, CAST(gated_at AS STRING) AS gate_time,
       trial_count, counts, movement, current_id, reader_status
FROM matched LEFT JOIN outcomes USING (run_id) LEFT JOIN linked USING (run_id)
ORDER BY started DESC, run_id
LIMIT 201`;

// One OBO read for the entire report, required for reader comparisons. Reuse the all-trials binding and latest
// gate checks. Group identical observations instead of collecting trajectories or
// returning trial IDs. Compare the full installed entries (including skill versions
// and server endpoints) and raw pins by hash. Never project a runtime image name.
// Keep malformed pins distinct from missing labels so a conflict can't look valid.
const SETUPS_SQL = `${MATCHED_SQL}, observations AS (
  SELECT g.run_id, g.comparison_id, g.arm, CAST(g.gated_at AS STRING) AS gate_time,
         t.trial_id, t.harness, t.harness_version, t.model, t.policy_digest,
         sha2(to_json(array(t.harness,t.harness_version,t.model,t.policy_digest,
              t.kit_commit,CASE WHEN :reader_pair = '' THEN t.variant ELSE t.labels['arm_config_digest'] END,
              t.reasoning_effort,t.labels['configured_primary_model'],
              CASE WHEN :reader_pair <> '' THEN t.labels['configured_fallback_models'] END,
              CASE WHEN :reader_pair <> '' THEN t.labels['configured_routing'] END,
              CASE WHEN :reader_pair <> '' THEN t.labels['configured_aux_services'] END,
              t.labels['runtime_image'],t.labels['sdk_package'],t.labels['absent_sdk_package'],t.labels['mcp_tools'],
              to_json(array_sort(t.skills)),to_json(array_sort(t.mcp_servers)))),256) AS settings_hash,
         to_json(transform(array_sort(t.skills), x -> CASE WHEN instr(x,'@')>1 THEN split_part(x,'@',1) END)) AS skill_names,
         to_json(transform(array_sort(t.mcp_servers), x -> CASE WHEN instr(x,'=')>1 THEN split_part(x,'=',1) END)) AS server_names,
         -- Auxiliary requests contribute to cost but cannot verify the trial's model service.
         to_json(t.own_service_destination_models) AS destinations,
         CASE WHEN length(t.labels['tools_used']) BETWEEN 1 AND 2048
                   AND regexp_like(t.labels['tools_used'], '^[A-Za-z0-9_.-]+(,[A-Za-z0-9_.-]+){0,49}$')
              THEN to_json(filter(split(t.labels['tools_used'],','), x -> startswith(x,'mcp__')))
         END AS mcp_tools,
         CASE WHEN length(t.labels['sdk_package']) <= 255 AND regexp_like(t.labels['sdk_package'], :package_pattern)
              THEN t.labels['sdk_package'] WHEN t.labels['sdk_package'] IS NOT NULL THEN 'invalid' END AS sdk_pin,
         CASE WHEN length(t.labels['absent_sdk_package']) <= 255 AND regexp_like(t.labels['absent_sdk_package'], :package_pattern)
              THEN t.labels['absent_sdk_package'] WHEN t.labels['absent_sdk_package'] IS NOT NULL THEN 'invalid' END AS absent_pin,
         CASE WHEN regexp_like(t.labels['runtime_image'], :image_pattern)
                   AND split_part(t.labels['runtime_image'],'.',1) = :image_catalog
              THEN substr(t.labels['runtime_image'],-71) WHEN t.labels['runtime_image'] IS NOT NULL THEN 'invalid' END AS image_digest,
         -- Mark an invalid trial instead of filtering it out. A late attempt
         -- must still count when reconciling this read with the gate summary.
         CASE WHEN t.labels['mcp_tools'] = :ontology_tools AND (g.reader_status='legacy' OR (
                   t.variant=CASE WHEN g.arm='current' THEN :current_variant ELSE :modeled_variant END
                   AND ((t.harness='codex' AND t.reasoning_effort='high') OR (t.harness='claude-code' AND t.reasoning_effort IS NULL))
                   AND regexp_like(try_element_at(t.mcp_servers,1), :ontology_server_pattern)
                   AND t.labels['study_skill_path'] IS NULL AND t.labels['study_skill_digest'] IS NULL
                   AND t.labels['ontology_control'] IS NULL AND t.labels['ontology_domain'] IS NULL AND t.labels['ontology_access'] IS NULL
                   AND t.labels['byo_requirements_digest'] IS NULL AND t.labels['byo_artifact_pinning'] IS NULL
                   AND t.labels['byo_config_digest'] IS NULL AND t.labels['byo_wheelhouse_digest'] IS NULL))
              THEN 'ontology'
              WHEN t.labels['mcp_tools'] IS NOT NULL THEN 'invalid' END AS tool_scope,
         -- No exception text leaves the warehouse. Zero in any group suppresses
         -- the all-attempts diagnosis. Only the exact provider marker identifies discovery.
         CASE WHEN t.exception_type = 'SandboxBuildFailedError'
                   AND t.reward_valid = false AND t.reward IS NULL AND t.agent_sec IS NULL
              THEN CASE WHEN t.exception_message = 'required ontology tools could not be verified by tools/list'
                             AND t.labels['mcp_tools'] = :ontology_tools THEN 2 ELSE 1 END
              ELSE 0 END AS startup_failure
  FROM matched g JOIN IDENTIFIER(:usage) t ON g.run_id=t.run_id
  WHERE g.needs_review=0 AND g.runtime_min=g.runtime_max AND g.requirements_min=g.requirements_max
    AND g.pinning_min=g.pinning_max AND g.config_min=g.config_max AND g.wheelhouse_min=g.wheelhouse_max
    AND g.reader_status IN ('legacy','paired')
), grouped AS (
  SELECT run_id, comparison_id, arm, gate_time, harness, harness_version, model, policy_digest,
         settings_hash, skill_names, server_names, destinations, mcp_tools, COUNT(DISTINCT trial_id) AS trials,
         sdk_pin, absent_pin, image_digest, tool_scope, MIN(startup_failure) AS failed_start
  FROM observations
  GROUP BY run_id, comparison_id, arm, gate_time, harness, harness_version, model, policy_digest,
           settings_hash, skill_names, server_names, destinations, mcp_tools, sdk_pin, absent_pin, image_digest, tool_scope
)
SELECT grouped.*, COUNT(*) OVER () AS result_count
FROM grouped ORDER BY run_id LIMIT 2001`;

// Optional, bounded OBO read. Count duplicates before filtering metric labels. Recheck
// both latest gates and integrity here in case either changed since the run summary.
const COMPARISONS_SQL = `${MATCHED_SQL}, counted AS (
  SELECT m.*, g.arm, g.comparison_id, g.baseline_run_ids AS gate_baselines,
         COUNT(*) OVER (PARTITION BY m.run_id, m.metric_name) AS copies
  FROM matched g JOIN IDENTIFIER(:metrics) m ON m.run_id=g.run_id AND m.gated_at=g.gated_at
  WHERE g.needs_review=0 AND g.reader_status IN ('legacy','paired')
), verified AS (
  SELECT * FROM counted
  WHERE copies=1 AND suite_digest=:suite_digest
    AND labels['study_evidence_status']='eligible' AND labels['study_run_kind']='measurement'
    AND ((:measurement_mode = '' AND labels['study_measurement_mode'] IS NULL)
      OR (:measurement_mode = 'pilot' AND labels['study_measurement_mode'] = 'pilot'))
    AND labels['study_id']=:study_id AND labels['study_revision']=:revision
    AND labels['study_lock_digest']=:lock_digest AND labels['value_card_digest']=:card_digest
    AND labels['study_suite_digest']=:suite_digest
    AND labels['arm']=arm AND labels['comparison']=comparison_id
    AND baseline_run_ids=gate_baselines
    AND ci_status IN ('ok','zero_variance_tie','single_task','no_baseline')
)
SELECT c.run_id, CAST(c.gated_at AS STRING) AS candidate_time, b.run_id AS current_id,
       CAST(b.gated_at AS STRING) AS current_time, c.arm, c.metric_name, c.kind, c.direction,
       c.range_min, c.range_max, c.unit, c.metric_spec_sha256, c.ci_status,
       c.baseline_mean, c.arm_mean, c.delta, c.ci_low, c.ci_high,
       c.n_tasks, c.cand_trials, c.baseline_trials, c.labels['coverage_v1'] AS candidate_coverage,
       b.labels['coverage_v1'] AS current_coverage, COUNT(*) OVER () AS result_count
FROM verified c JOIN verified b ON b.run_id=c.comparison_id AND b.metric_name=c.metric_name
WHERE b.arm='current' AND b.comparison_id=b.run_id AND c.arm<>'current'
  AND c.gated_at>=b.gated_at AND size(c.baseline_run_ids)=1 AND try_element_at(c.baseline_run_ids,1)=b.run_id
  AND c.kind=b.kind AND c.direction=b.direction AND c.metric_spec_sha256=b.metric_spec_sha256
  AND c.range_min=b.range_min AND c.range_max=b.range_max AND COALESCE(c.unit,'')=COALESCE(b.unit,'')
  AND c.n_tasks=c.cand_tasks AND c.n_tasks=b.cand_tasks AND c.baseline_trials=b.cand_trials
ORDER BY c.run_id, c.metric_name
LIMIT 2001`;

// Treat names (including trajectory function names) as untrusted. Never pass
// through paths, arguments, addresses, tokens, trial UUIDs or arbitrary text.
function safeName(value: string): boolean {
  return isSafeObservedName(value) && redactSecrets(value) === value;
}

const nameList = z.array(z.string().max(128).refine(safeName)).max(64);
function observedNames(raw: string): string[] | null {
  if (!raw || raw.length > 8192) return null;
  const names = nameList.safeParse(JSON.parse(raw));
  if (!names.success || new Set(names.data).size !== names.data.length) return null;
  return names.data.sort();
}

// results.py records a distinct set of function names per trial, never call
// multiplicity. SQL leaves missing, malformed and "+N more" lists unknown
// before filtering out unrelated tools. Only a complete list can show disuse.
const toolList = z.array(z.string().max(256)).max(50);
function observedMcp(rows: string[][], servers: string[] | null): StudyObservedSetup['mcpUsage'] {
  let knownTrials = 0;
  let usedTrials = 0;
  const services = new Map<string, { trials: number; tools: Map<string, number> }>();
  for (const row of rows) {
    const raw = row[12];
    if (!raw || raw.length > 4096) continue;
    const parsed = toolList.safeParse(JSON.parse(raw));
    if (!parsed.success) continue;
    const called = new Map<string, Set<string>>();
    const complete = parsed.data.every((entry) => {
      const [prefix, server, tool, extra] = entry.split('__');
      if (prefix !== 'mcp' || extra !== undefined || !server || !tool || !safeName(server) || !safeName(tool))
        return false;
      // Match the gate's hyphen/underscore spelling, without guessing on collisions.
      const matches = servers?.filter((name) => name === server || name.replace(/-/g, '_') === server) ?? [];
      if (matches.length > 1) return false;
      const name = matches[0] ?? server;
      const tools = called.get(name) ?? new Set<string>();
      tools.add(tool);
      called.set(name, tools);
      return true;
    });
    if (!complete) continue;
    const count = Number(row[13]);
    knownTrials += count;
    if (called.size) usedTrials += count;
    for (const [name, tools] of called) {
      const service = services.get(name) ?? { trials: 0, tools: new Map<string, number>() };
      service.trials += count;
      for (const tool of tools) service.tools.set(tool, (service.tools.get(tool) ?? 0) + count);
      services.set(name, service);
      if (services.size > 64 || service.tools.size > 50) return null;
    }
  }
  if (!knownTrials) return null;
  return {
    knownTrials,
    usedTrials,
    services: [...services.keys()].sort().map((name) => {
      const { trials, tools } = services.get(name)!;
      return {
        name,
        trials,
        tools: [...tools.keys()].sort().map((tool) => ({ name: tool, trials: tools.get(tool)! })),
      };
    }),
  };
}

function safePackage(pin: string) {
  return (
    !!pin && pin.length <= 255 && STUDIO_SDK_PACKAGE_RE.test(pin) && safeName(pin.split('==')[0]) && !/\d{32}/.test(pin)
  );
}

function observedSetup(gate: string[], rows: string[][], readerPlan?: StudyArmsPlan): StudyObservedSetup | undefined {
  const [id, comparison, arm, at, harness, version, model, policy, hash, skills, servers] = rows[0];
  if (
    !arm ||
    !at ||
    gate[28] !== '0' ||
    gate[29] !== at ||
    gate[7] !== arm ||
    gate[1] !== comparison ||
    id !== (arm === 'current' ? comparison : `${comparison}-${arm}`) ||
    !/^[0-9a-f]{64}$/.test(hash) ||
    rows.some((row) => row.some((field, i) => (i < 11 || (i >= 14 && i < 18)) && field !== rows[0][i]))
  )
    return;

  let trials = 0;
  let gatewayVerifiedTrials = 0;
  const destinations = new Set<string>();
  for (const row of rows) {
    const count = Number(row[13]);
    if (!Number.isSafeInteger(count) || count <= 0) return;
    trials += count;
    const names = observedNames(row[11]);
    if (names?.length) {
      gatewayVerifiedTrials += count;
      for (const name of names) destinations.add(name);
    }
  }
  if (trials !== Number(gate[30]) || destinations.size > 64) return;
  const service = model?.replace(/^[A-Za-z0-9_-]+\//, '');
  const mcpServers = observedNames(servers);
  const setup: StudyObservedSetup = {
    trials,
    harness: harness && safeName(harness) ? harness : null,
    harnessVersion: version && safeName(version) ? version : null,
    modelService: service && safeName(service) ? service : null,
    destinationModels: [...destinations].sort(),
    gatewayVerifiedTrials,
    policyDigestPrefix: policy && /^[a-f0-9]{64}$/.test(policy) ? policy.slice(0, 12) : null,
    skills: observedNames(skills),
    mcpServers,
    mcpUsage: observedMcp(rows, mcpServers),
  };
  const [sdk, absent, image, scope] = rows[0].slice(14, 18);
  if (
    readerPlan &&
    (scope !== 'ontology' ||
      !setup.policyDigestPrefix ||
      !setup.harnessVersion ||
      setup.harness !== (readerPlan.job_key === 'cap_harbor_codex' ? 'codex' : 'claude-code') ||
      !setup.modelService ||
      (model !== readerPlan.current_model && model !== readerPlan.current_model?.split('/')[1]))
  )
    return;
  if (sdk || absent || image || scope) {
    if (setup.skills?.length !== 0) return;
    if (scope) {
      if (
        scope !== 'ontology' ||
        (arm === 'current' && !readerPlan) ||
        sdk ||
        absent ||
        image ||
        mcpServers?.length !== 1 ||
        !isGenieService(mcpServers[0])
      )
        return;
      setup.ontologyReadOnly = true;
    } else if (absent) {
      if (arm !== 'current' || sdk || image || mcpServers?.length !== 0 || !safePackage(absent)) return;
      setup.absentSdkPackage = absent;
    } else {
      if (arm === 'current' || mcpServers?.length !== 0 || !safePackage(sdk) || !/^sha256:[0-9a-f]{64}$/.test(image))
        return;
      setup.sdkPackage = sdk;
      setup.runtimeImageDigest = image;
    }
  }
  if (
    gate[2] === 'incomplete' &&
    gate[3] === 'incomplete' &&
    !gatewayVerifiedTrials &&
    !setup.mcpUsage?.usedTrials &&
    rows.every((row) => row[18] === '1' || row[18] === '2')
  ) {
    setup.startupFailure =
      setup.ontologyReadOnly && rows.every((row) => row[18] === '2') ? 'ontology_discovery' : 'sandbox';
  }
  if (
    setup.harness ||
    setup.modelService ||
    setup.policyDigestPrefix ||
    setup.skills ||
    mcpServers ||
    setup.mcpUsage ||
    destinations.size
  )
    return setup;
  return undefined;
}

function addObservedSetups(
  gates: string[][],
  runs: StudyReadoutRun[],
  results: string[][],
  readerPlan?: StudyArmsPlan
) {
  if (results.length > 2000 || results.some((r) => r.length !== 20 || Number(r[19]) !== results.length)) return false;
  const byRun = new Map<string, string[][]>();
  for (const row of results) {
    const group = byRun.get(row[0]) ?? [];
    group.push(row);
    byRun.set(row[0], group);
  }
  for (const [i, run] of runs.entries()) {
    const group = byRun.get(run.runId);
    if (!group || gates[i][34] === 'pending') continue;
    try {
      const setup = observedSetup(gates[i], group, readerPlan);
      if (setup) {
        const row = gates[i];
        if (
          run.runId === run.comparison &&
          row[7] === 'current' &&
          row[28] === '0' &&
          row[2] === 'no_baseline' &&
          row[3] === 'incomplete' &&
          !row[5] &&
          row[26] === 'no_baseline'
        ) {
          setup.noPriorBaseline = true;
        }
        run.observedSetup = setup;
      }
    } catch {
      // Malformed optional telemetry cannot suppress another run or its gate evidence.
    }
  }
  // Paired variants are checked separately in SQL. Recheck the runtime
  // digest along with the endpoint and full policy digest on this read.
  return (
    !readerPlan ||
    runs.every(
      (run, i) =>
        gates[i][34] === 'pending' ||
        (run.observedSetup?.ontologyReadOnly &&
          byRun.get(run.comparison)?.[0][8] === byRun.get(run.comparison + '-' + READER_ARM)?.[0][8])
    )
  );
}

function observedTasks(raw: string | null): StudyTaskObservation[] {
  const parsed: unknown = JSON.parse(raw || '[]');
  if (!Array.isArray(parsed)) throw new Error('Malformed task observations.');
  const tasks = new Map<string, StudyTaskObservation>();
  for (const item of parsed as unknown[]) {
    if (
      !item ||
      typeof item !== 'object' ||
      !('name' in item) ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      !('checksum' in item) ||
      typeof item.checksum !== 'string' ||
      !item.checksum.trim()
    )
      continue;
    const key = JSON.stringify([item.name, item.checksum]);
    const existing = tasks.get(key) ?? { name: item.name, checksum: item.checksum, metrics: [] };
    if ('metrics' in item && Array.isArray(item.metrics)) {
      for (const metric of item.metrics as unknown[]) {
        if (typeof metric === 'string' && metric.startsWith('metric.') && !existing.metrics.includes(metric.slice(7)))
          existing.metrics.push(metric.slice(7));
      }
    }
    tasks.set(key, existing);
  }
  return [...tasks.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function runSummary(
  row: readonly (string | null)[],
  revision: number,
  suiteDigest: string,
  baselineOnly?: boolean
): StudyReadoutRun {
  const [runId, comparison, legacy, rung, better, brokenKinds, rawCost] = row;
  if (
    ![7, 25, 27, 30, 31, 33, 34, 35].includes(row.length) ||
    !runId?.trim() ||
    !comparison?.trim() ||
    !legacy?.trim() ||
    !rung?.trim()
  ) {
    throw new Error('Invalid gate summary.');
  }
  // A valid first run retains its own score even though a comparison needs
  // history. Only accept the gate's explicit no_baseline result for current.
  if (baselineOnly && (row[7] !== 'current' || comparison !== runId))
    throw new Error('Current-only study has unexpected candidate evidence.');
  const noHistory =
    baselineOnly &&
    legacy === 'no_baseline' &&
    rung === 'incomplete' &&
    !brokenKinds &&
    row[26] === 'no_baseline' &&
    row[28] === '0';
  const suppressed =
    row[28] === '1' ||
    legacy === 'incomplete' ||
    (rung === 'incomplete' && !noHistory) ||
    rung === 'not_tested' ||
    brokenKinds?.split(',').some((kind) => kind.trim() === 'sandbox_void');
  const numberAt = (index: number) => {
    const value = row[index];
    if (!value?.trim()) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  const arm = row[7];
  // A run with inconsistent pins cannot be attributed to a single version.
  if ([15, 17, 19, 21, 23].some((index) => row[index] !== row[index + 1]))
    throw new Error('Different runtime identities within one arm.');
  const runtimeDigest = row[15],
    requirementsDigest = row[17],
    pinning = row[19],
    configDigest = row[21],
    wheelhouseDigest = row[23];
  if ([runtimeDigest, requirementsDigest, configDigest, wheelhouseDigest].some((v) => v && !/^[a-f0-9]{64}$/.test(v)))
    throw new Error('Invalid runtime digest.');
  const evidence =
    arm?.trim() && !suppressed && rung !== 'broken'
      ? {
          revision,
          suiteDigest,
          arm,
          ...(configDigest ? { configDigest } : {}),
          ...(wheelhouseDigest ? { wheelhouseDigest } : {}),
          ...(runtimeDigest ? { runtimeDigest } : {}),
          ...(requirementsDigest && pinning === 'requirements_hashes' ? { requirementsDigest } : {}),
          ...(pinning && !(pinning === 'requirements_hashes' && requirementsDigest) ? { unpinned: true } : {}),
          passRate: numberAt(8),
          baselineRate: baselineOnly ? null : numberAt(9),
          delta: baselineOnly ? null : numberAt(10),
          low: baselineOnly ? null : numberAt(11),
          high: baselineOnly ? null : numberAt(12),
          tasks: observedTasks(row[13]),
        }
      : undefined;
  // The general gate can compare repeated current runs to historical runs
  // outside this study. Never pass that directional claim into a baseline readout.
  let verdict = rung === 'safe' && better === 'true' ? 'better' : rung;
  if (row[28] === '1') verdict = 'incomplete';
  else if (noHistory) verdict = 'no_baseline';
  else if (baselineOnly && rung !== 'broken') {
    verdict =
      !suppressed &&
      evidence?.passRate != null &&
      ['safe', 'better', 'worse', 'inconclusive', 'no_breakage'].includes(rung)
        ? 'measured'
        : 'incomplete';
  }
  const amount = rawCost?.trim() ? Number(rawCost) : null;
  return {
    runId,
    comparison,
    ...(evidence ? { evidence } : {}),
    ...((row[28] === '1' || row[26]?.split(',').includes('awaiting_integrity_review')) && {
      integrityReview: true as const,
    }),
    verdict,
    costUsd: !suppressed && amount !== null && Number.isFinite(amount) && amount >= 0 ? amount : null,
  };
}

const taskCounts = z
  .array(
    z.object({
      name: z
        .string()
        .max(256)
        .refine((name) => name.split('/').every(safeName)),
      checksum: z.string().regex(/^[a-f0-9]{64}$/),
      passed: z.int().nonnegative(),
      trials: z.int().positive(),
    })
  )
  .min(1);

function verifiedCounts({ row, run, evidence }: ComparisonSide) {
  if (!row[31] || !run.observedSetup || evidence.passRate === null) return;
  let raw: unknown;
  try {
    raw = JSON.parse(row[31]);
  } catch {
    return;
  }
  const parsed = taskCounts.safeParse(raw);
  if (!parsed.success) return;
  const tasks = parsed.data;
  const byName = new Map(tasks.map((task) => [task.name, task]));
  if (
    byName.size !== tasks.length ||
    tasks.some((task) => task.passed > task.trials) ||
    tasks.reduce((sum, task) => sum + task.trials, 0) !== run.observedSetup.trials ||
    Math.abs(tasks.reduce((sum, task) => sum + task.passed / task.trials, 0) / tasks.length - evidence.passRate) > 1e-12
  )
    return;
  return byName;
}

function addPairedOutcomes(comparisons: VerifiedComparisons) {
  for (const { current: base, candidate: arm } of comparisons.values()) {
    const ev = arm.evidence;
    const current = verifiedCounts(base);
    const candidate = verifiedCounts(arm);
    if (!current || !candidate || current.size !== ev.tasks.length || candidate.size !== current.size) continue;
    const outcomes = ev.tasks.map(({ name, checksum }) => {
      const left = current.get(name);
      const right = candidate.get(name);
      if (!left || !right || left.checksum !== checksum || right.checksum !== checksum) return;
      return { currentPassed: left.passed, currentTrials: left.trials, passed: right.passed, trials: right.trials };
    });
    // gate.py's task_movement counts shared non-canary tasks only. Reconcile
    // all three buckets, including ties, before exposing any example.
    let up = 0,
      same = 0,
      down = 0;
    for (const outcome of outcomes) {
      if (!outcome) continue;
      const delta = outcome.passed / outcome.trials - outcome.currentPassed / outcome.currentTrials;
      if (delta > 1e-12) up++;
      else if (delta < -1e-12) down++;
      else same++;
    }
    if (up + same + down !== ev.tasks.length || arm.row[32] !== `+${up}/=${same}/-${down}`) continue;
    ev.tasks.forEach((task, index) => {
      task.pairedOutcome = outcomes[index];
    });
  }
}

// Use the gate's per-run coverage, never a paired mean from an unrelated historical baseline.
const referenceCoverage = z.strictObject({
  mean: z.number(),
  eligible: z.int().positive(),
  task_ids: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1),
});

async function referenceMetrics(
  sql: SqlRunner,
  catalog: string,
  runId: string,
  gateTime: string,
  suite: string,
  metrics: StudyMetricTemplateSpec[]
): Promise<NonNullable<StudyReadoutRun['referenceMetrics']>> {
  const rows = await sql(
    `SELECT metric_name,kind,direction,range_min,range_max,unit,cand_trials,cand_tasks,
      ci_status,labels['coverage_v1'],metric_spec_sha256
    FROM IDENTIFIER(:metrics)
    WHERE run_id=:run_id AND suite_digest=:suite_digest
      AND CAST(gated_at AS STRING)=:gate_time
      AND labels['arm']='current' AND labels['comparison']=:run_id
      AND labels['study_evidence_status']='eligible'
      AND gated_at=(SELECT MAX(gated_at) FROM IDENTIFIER(:gates) WHERE run_id=:run_id)
    LIMIT 101`,
    {
      metrics: `${catalog}.cap_evals.harbor_gate_metric_results`,
      gates: `${catalog}.cap_evals.harbor_gate_results`,
      run_id: runId,
      suite_digest: suite,
      gate_time: gateTime,
    }
  );
  if (rows.length > 100) return [];
  return metrics.flatMap((spec) => {
    const matches = rows.filter((row) => row[0] === spec.name);
    if (matches.length !== 1) return [];
    const [name, kind, direction, low, high, unit, trials, tasks, status, json, digest] = matches[0];
    if (
      kind !== spec.kind ||
      direction !== spec.direction ||
      !low ||
      !high ||
      Number(low) !== spec.range[0] ||
      Number(high) !== spec.range[1] ||
      (unit || null) !== (spec.unit || null) ||
      !/^[a-f0-9]{64}$/.test(digest) ||
      !['no_baseline', 'ok', 'single_task', 'unsupported_range', 'zero_variance_tie'].includes(status)
    )
      return [];
    let raw: unknown;
    try {
      raw = JSON.parse(json) as unknown;
    } catch {
      return [];
    }
    const coverage = referenceCoverage.safeParse(raw);
    if (!coverage.success) return [];
    const { mean, eligible, task_ids } = coverage.data;
    const observed = Number(trials);
    if (
      !Number.isSafeInteger(observed) ||
      observed < task_ids.length ||
      observed > eligible ||
      task_ids.length !== Number(tasks) ||
      new Set(task_ids).size !== task_ids.length ||
      mean < spec.range[0] ||
      mean > spec.range[1]
    )
      return [];
    return [{ name, mean, observed, eligible }];
  });
}

// The coverage mean weights trials. Only the candidate gate's paired means weight
// tasks equally, so never substitute coverage.mean or the current gate's arm_mean.
function coveredTasks(
  json: string,
  observed: StudyTaskObservation[],
  name: string,
  count: number,
  trials: number,
  pairedMean: number
) {
  let raw: unknown;
  try {
    raw = JSON.parse(json) as unknown;
  } catch {
    return;
  }
  const parsed = referenceCoverage.safeParse(raw);
  if (!parsed.success) return;
  const { mean, eligible, task_ids } = parsed.data;
  if (mean < 0 || mean > 1 || eligible !== trials || trials < count || task_ids.length !== count) return;
  // The two weightings must agree for one task or exactly one trial per task.
  if ((count === 1 || count === trials) && Math.abs(mean - pairedMean) > 1e-12) return;
  const ids = new Set(task_ids);
  if (ids.size !== count) return;
  // Same identity encoding as cap_harbor.metric_coverage.MetricCoverage.describe.
  const names = new Set<string>();
  const seen = new Set<string>();
  for (const task of observed) {
    if (!task.metrics.includes(name)) continue;
    if (names.has(task.name)) return;
    names.add(task.name);
    seen.add(createHash('sha256').update(`${task.name}\0${task.checksum}`).digest('hex'));
  }
  return task_ids.every((id) => seen.has(id)) ? ids : undefined;
}

interface ComparisonSide {
  run: StudyReadoutRun;
  row: string[];
  evidence: NonNullable<StudyReadoutRun['evidence']>;
}
type VerifiedComparison = { current: ComparisonSide; candidate: ComparisonSide };
type VerifiedComparisons = Map<string, VerifiedComparison>;

// The SQL link proves the explicit baseline and gate order. Both runs must
// also survive all-trial matching and the post-gate integrity check.
function verifiedComparisons(rows: string[][], runs: StudyReadoutRun[], revision: number, suite: string) {
  const sides = new Map<string, ComparisonSide>();
  for (const [i, run] of runs.entries()) {
    const row = rows[i];
    const current = row[7] === 'current';
    if (
      row[28] !== '0' ||
      !row[29] ||
      row[33] !== run.comparison ||
      row[5]?.trim() ||
      run.runId !== (current ? run.comparison : `${run.comparison}-${row[7]}`)
    )
      continue;
    // Current may be a clean first measurement with no historical comparator.
    // Reuse that eligibility rule without changing its published verdict.
    const side = current ? runSummary(row, revision, suite, true) : run;
    const evidence = side.evidence;
    if (
      !evidence?.runtimeDigest ||
      evidence.unpinned ||
      !evidence.tasks.length ||
      evidence.passRate === null ||
      evidence.passRate < 0 ||
      evidence.passRate > 1
    )
      continue;
    if (
      current
        ? !['measured', 'no_baseline'].includes(side.verdict)
        : !['safe', 'better', 'worse', 'inconclusive', 'no_breakage'].includes(side.verdict)
    )
      continue;
    if (row[26]?.trim() && side.verdict !== 'no_baseline') continue;
    sides.set(run.runId, { run, row, evidence });
  }
  const comparisons: VerifiedComparisons = new Map();
  for (const candidate of sides.values()) {
    const { run, evidence } = candidate;
    const current = sides.get(run.comparison);
    if (!current || current.evidence.arm !== 'current' || candidate === current) continue;
    const { passRate, baselineRate, delta, tasks } = evidence;
    if (
      passRate === null ||
      baselineRate === null ||
      baselineRate < 0 ||
      baselineRate > 1 ||
      current.evidence.passRate === null ||
      Math.abs(current.evidence.passRate - baselineRate) > 1e-12 ||
      delta === null ||
      Math.abs(passRate - baselineRate - delta) > 1e-12
    )
      continue;
    const versions = new Map(current.evidence.tasks.map((task) => [task.name, task.checksum]));
    if (
      versions.size !== current.evidence.tasks.length ||
      versions.size !== tasks.length ||
      tasks.some((task) => versions.get(task.name) !== task.checksum)
    )
      continue;
    comparisons.set(run.runId, { candidate, current });
  }
  return comparisons;
}

function addComparisonMetrics(comparisons: VerifiedComparisons, results: string[][], specs: StudyMetricTemplateSpec[]) {
  if (results.length > 2000 || results.some((r) => r.length !== 24 || Number(r[23]) !== results.length)) return;
  for (const row of results) {
    const [
      id,
      at,
      baseId,
      baseAt,
      arm,
      name,
      kind,
      direction,
      min,
      max,
      unit,
      digest,
      status,
      base,
      cand,
      diff,
      lo,
      hi,
      n,
      ct,
      bt,
      candidateCoverage,
      currentCoverage,
    ] = row;
    const pair = comparisons.get(id);
    if (!pair) continue;
    const { candidate, current } = pair;
    if (
      candidate.row[29] !== at ||
      current.row[29] !== baseAt ||
      current.run.runId !== baseId ||
      candidate.evidence.arm !== arm
    )
      continue;
    const spec = specs.find((s) => s.name === name);
    if (
      !spec ||
      spec.kind !== kind ||
      spec.direction !== direction ||
      (spec.unit ?? '') !== (unit ?? '') ||
      spec.range[0] !== 0 ||
      spec.range[1] !== 1 ||
      !min?.trim() ||
      Number(min) !== 0 ||
      Number(max) !== 1 ||
      canonicalMetricSpecSha256(name, { ...spec }) !== digest
    )
      continue;
    const tasks = Number(n),
      candidateTrials = Number(ct),
      baselineTrials = Number(bt);
    if (![tasks, candidateTrials, baselineTrials].every((v) => Number.isSafeInteger(v) && v > 0)) continue;
    if ([base, cand, diff].some((v) => !v?.trim() || !Number.isFinite(Number(v)))) continue;
    const baselineMean = Number(base),
      candidateMean = Number(cand),
      delta = Number(diff);
    if (
      baselineMean < 0 ||
      baselineMean > 1 ||
      candidateMean < 0 ||
      candidateMean > 1 ||
      Math.abs(delta) > 1 ||
      Math.abs(candidateMean - baselineMean - delta) > 1e-12
    )
      continue;
    const right = coveredTasks(
      candidateCoverage,
      candidate.evidence.tasks,
      name,
      tasks,
      candidateTrials,
      candidateMean
    );
    const left = coveredTasks(currentCoverage, current.evidence.tasks, name, tasks, baselineTrials, baselineMean);
    if (!right || !left || [...right].some((task) => !left.has(task))) continue;
    const low = lo?.trim() ? Number(lo) : null,
      high = hi?.trim() ? Number(hi) : null;
    if (status === 'ok') {
      if (tasks < 2 || low === null || high === null || !(-1 <= low && low <= delta && delta <= high && high <= 1))
        continue;
    } else if (status !== (tasks === 1 ? 'single_task' : 'zero_variance_tie') || low !== null || high !== null)
      continue;
    (candidate.run.comparisonMetrics ??= []).push({
      name,
      baselineMean,
      candidateMean,
      delta,
      low,
      high,
      tasks,
      candidateTrials,
      baselineTrials,
    });
  }
}

export async function readStudyEvidence(
  oboRunSql: SqlRunner,
  catalog: string,
  {
    studyId,
    revision,
    lockDigest,
    cardDigest,
    armsPlan,
    reportPair,
    baselineOnly,
    metrics,
    pilotSuite,
    protectedGrading,
  }: LockedIdentity
): Promise<StudyReadoutResponse> {
  const unverifiedReaders = {
    state: 'unavailable',
    studyId,
    reason: READOUT_UNAVAILABLE.readers,
  } as const;
  const readerPlan =
    armsPlan && ('reader_pair' in armsPlan || armsPlan.arms.some((a) => 'reader_pair' in a)) ? armsPlan : undefined;
  if (
    readerPlan &&
    (baselineOnly ||
      reportPair ||
      !validReaderPlan(readerPlan, catalog) ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      !READER_PIN.test(lockDigest) ||
      !READER_PIN.test(cardDigest))
  )
    return unverifiedReaders;
  const identity = { study_id: studyId, lock_digest: lockDigest, card_digest: cardDigest };
  const pilot = pilotSuite !== undefined;
  if (!!protectedGrading !== (pilot && !!readerPlan)) return unverifiedReaders;
  // Use the same latest receipt as launch. Never fall back past a failing calibration.
  const receipts = await oboRunSql(
    `SELECT suite_digest, overall_trust_status, recorded_at
      ${pilot ? ', calibration_id, known_answer_job_run_id, known_answer_fp_upper_bound, known_answer_reference_pass, known_answer_nop_pass, gate_cal_run_id, aa_verdict, known_bad_verdict, known_good_verdict' : ''}
     FROM IDENTIFIER(:receipts)
     WHERE study_id = :study_id AND study_lock_digest = :lock_digest AND value_card_digest = :card_digest
     ORDER BY recorded_at DESC LIMIT 2`,
    { ...identity, receipts: `${catalog}.${STUDY_CALIBRATION_TABLE}` }
  );
  const [suite, trust, recorded, receiptId, ...evidence] = receipts[0] ?? [];
  if (pilot && !receipts.length && READER_PIN.test(pilotSuite)) return { state: 'confirmed_empty', studyId };
  if (
    !recorded ||
    (pilot && (trust !== 'warn' || suite !== pilotSuite || !pilotReceiptFromRow(evidence, receiptId, suite))) ||
    receipts[1]?.[2] === recorded ||
    !/^[a-f0-9]{64}$/.test(suite) ||
    !['pass', 'warn'].includes(trust)
  ) {
    return {
      state: 'unavailable',
      studyId,
      reason: READOUT_UNAVAILABLE.calibration,
    };
  }
  const scope = {
    ...identity,
    reader_pair: readerPlan?.arms[0].reader_pair ?? '',
    measurement_mode: pilot ? 'pilot' : '',
    revision: String(revision),
    suite_digest: suite,
    gates: `${catalog}.cap_evals.harbor_gate_results`,
    usage: `${catalog}.cap_evals.harbor_trial_usage`,
    integrity: `${catalog}.cap_evals.harbor_integrity`,
  };
  const rows = await oboRunSql(RUNS_SQL, scope);
  if (rows.length > 200) {
    return {
      state: 'unavailable',
      studyId,
      reason: READOUT_UNAVAILABLE.limit,
    };
  }
  if (!rows.length) return { state: 'confirmed_empty', studyId };
  if (rows.some((row) => row.length >= 25 && Number(row[14]) !== rows.length))
    throw new Error('Incomplete readout response.');
  if (
    rows.some((row) =>
      readerPlan
        ? !['paired', 'pending'].includes(row[34]) ||
          !safeName(row[1]) ||
          row[0] !== (row[7] === 'current' ? row[1] : row[1] + '-' + READER_ARM)
        : row.length >= 35 && row[34] !== 'legacy'
    )
  )
    return unverifiedReaders;
  if (readerPlan) {
    // A first current run can lack standalone score evidence. Its runtime
    // still has to match every trial on both sides of this measurement.
    const runtimeByRun = new Map(rows.map((row) => [row[0], row[15]]));
    if (
      rows.some(
        (row) =>
          row[34] === 'paired' &&
          (!READER_PIN.test(row[15]) || row[15] !== row[16] || row[15] !== runtimeByRun.get(row[1]))
      )
    )
      return unverifiedReaders;
  }
  // A gate verdict alone cannot resolve the study's individual claims.
  // Preserve arrival for the launch watcher without publishing a score until both readers are present.
  const runs: StudyReadoutRun[] = rows.map((row) =>
    row[34] === 'pending'
      ? { runId: row[0], comparison: row[1], verdict: 'incomplete', costUsd: null }
      : runSummary(row, revision, suite, baselineOnly)
  );
  const comparisons =
    baselineOnly || reportPair
      ? new Map<string, VerifiedComparison>()
      : verifiedComparisons(rows, runs, revision, suite);
  // Never publish a historical current verdict or an unverified comparison
  // through a headline, the run table or a download. Keep standalone scores.
  for (const run of runs) {
    if (baselineOnly || comparisons.has(run.runId)) continue;
    const ev = run.evidence;
    if (ev) {
      ev.baselineRate = ev.delta = ev.low = ev.high = null;
      run.verdict = ev.passRate !== null && ev.passRate >= 0 && ev.passRate <= 1 ? 'measured' : 'incomplete';
    } else if (['safe', 'better', 'worse', 'no_breakage'].includes(run.verdict)) {
      run.verdict = 'incomplete';
    }
  }
  if (comparisons.size && metrics?.length) {
    // Optional metric access cannot invalidate the independent suite evidence.
    const results = await oboRunSql(COMPARISONS_SQL, {
      ...scope,
      metrics: `${catalog}.cap_evals.harbor_gate_metric_results`,
    }).catch(() => []);
    if (results.length) addComparisonMetrics(comparisons, results, metrics);
  }
  if (baselineOnly) {
    // Chronology is based on the trials, so rejudging cannot reorder the series.
    const usable = runs.filter(
      (run) =>
        (run.verdict === 'measured' || run.verdict === 'no_baseline') &&
        run.evidence?.passRate != null &&
        run.evidence.passRate >= 0 &&
        run.evidence.passRate <= 1 &&
        run.evidence.tasks.length > 0 &&
        run.evidence.runtimeDigest
    );
    const first = usable[usable.length - 1];
    if (first && rows.every((r) => r[27])) {
      if (first === runs[runs.length - 1]) first.originalReference = true;
      else first.referenceAfterExclusion = true;
      const gateTime = rows[runs.indexOf(first)][29];
      if (gateTime && metrics?.length) {
        // If optional metric evidence is inaccessible, retain the independent
        // suite score and show every unavailable metric explicitly.
        first.referenceMetrics = await referenceMetrics(
          oboRunSql,
          catalog,
          first.runId,
          gateTime,
          suite,
          metrics
        ).catch(() => []);
      }
    }
  }
  if (reportPair) {
    // Both latest gate rows must still carry the exact same evaluation. Re-gating
    // either side alone invalidates a previous pair, even if the run IDs are reused.
    for (const [i, row] of rows.entries()) {
      if (row[7] !== reportPair.candidate || !row[25]) continue;
      const refs = rows.filter((r) => r[1] === row[1] && r[7] === reportPair.reference);
      if (refs.length !== 1 || refs[0][25] !== row[25]) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(row[25]);
      } catch {
        continue;
      }
      const parsed = studyPairSchema.safeParse(raw);
      if (!parsed.success) continue;
      const p = parsed.data;
      if (
        matchesPairSide(refs[0], p.referenceRun, p.left) &&
        matchesPairSide(row, p.candidateRun, p.right) &&
        p.reference === reportPair.reference &&
        p.candidate === reportPair.candidate
      ) {
        runs[i].pair = p;
      }
    }
  }
  if (rows.some((row) => (readerPlan ? row[34] === 'paired' : row[30] && row[28] === '0'))) {
    try {
      const verified = addObservedSetups(
        rows,
        runs,
        await oboRunSql(SETUPS_SQL, {
          ...scope,
          package_pattern: STUDIO_SDK_PACKAGE_RE.source,
          image_pattern: STUDIO_RUNTIME_IMAGE_RE.source,
          image_catalog: catalog,
          ontology_tools: STUDIO_MCP_TOOLS,
          current_variant: EXPLICIT_COMPONENTS.variant,
          modeled_variant: EXPLICIT_COMPONENTS.variant + '+arm:' + READER_ARM,
          ontology_server_pattern:
            '^' +
            STUDIO_MCP_SERVER.split('.').join('-') +
            '=https://[a-zA-Z0-9_.-]+/ai-gateway/mcp-services/' +
            STUDIO_MCP_SERVER.split('.').join('[.]') +
            '$',
        }),
        readerPlan
      );
      if (readerPlan) {
        if (!verified) return unverifiedReaders;
        for (const run of runs) {
          if (run.observedSetup) run.observedSetup.readerPairRevision = revision;
        }
      }
    } catch {
      if (readerPlan) return unverifiedReaders;
      // Older usage views and callers without telemetry access retain the main report.
    }
  }
  if (baselineOnly) {
    // Reuse the task counts already returned by the gate query. Never infer
    // acceptance counts by multiplying a rounded percentage by trial count.
    runs.forEach((run, index) => {
      const evidence = run.evidence;
      if (!evidence?.runtimeDigest || evidence.unpinned || !['measured', 'no_baseline'].includes(run.verdict)) return;
      const counts = verifiedCounts({ row: rows[index], run, evidence });
      if (
        !counts ||
        counts.size !== evidence.tasks.length ||
        evidence.tasks.some((task) => counts.get(task.name)?.checksum !== task.checksum)
      )
        return;
      for (const task of evidence.tasks) {
        const count = counts.get(task.name);
        if (count) task.standaloneOutcome = { passed: count.passed, trials: count.trials };
      }
    });
  }
  addPairedOutcomes(comparisons);
  return { state: 'partial', studyId, runs };
}

function matchesPairSide(row: readonly (string | null)[], id: string, identity: StudyPairResult['left']) {
  // A different base harness can invalidate a comparison to current while the
  // two candidates still have a valid comparison with one another.
  const baseOnly = row[3] === 'incomplete' && row[26] === 'baseline_incomplete';
  return (
    row[0] === id &&
    id === `${row[1]}-${row[7]}` &&
    (baseOnly || (row[2] !== 'incomplete' && !['incomplete', 'not_tested', 'broken'].includes(row[3] ?? ''))) &&
    !row[5]?.trim() &&
    row[15] === identity.runtime &&
    row[17] === identity.requirements &&
    row[21] === identity.config &&
    row[23] === identity.wheelhouse &&
    (identity.requirements ? row[19] === 'requirements_hashes' : !row[19])
  );
}
