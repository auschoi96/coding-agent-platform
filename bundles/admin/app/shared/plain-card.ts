// Plain-language summary of a cap-deploy plan envelope and card for the ChangeSet approval UI (PR-I2b).
//
// Design invariants:
// 1. Red banners ("Changes who can do what", "Deletes or replaces") are UNHEDGED and FIRST at the top.
//    Because ops/cap_kit_ops/envelope.py puts destructive items only in deletes_and_replaces (excluding them from
//    card.stages[s].access), this module inspects BOTH card.stages[s].access AND deletes_and_replaces (plus
//    envelope.stages) with the exact same ACCESS_TYPES / bundle permissions/grants/model_services rules so a
//    deleted grant or permission is ALWAYS flagged in the red access banner.
// 2. All-clear reassurance lines are accurately scoped ("This plan lists no access changes", "This plan lists no
//    developer-facing changes") with a source note pointing to the kit's rules and raw envelope.
// 3. Every envelope (stage, action, key) pair lands in exactly one bucket so sum(bucket.count) === totalChanges.
//    Any unrecognized resource key lands in the catch-all bucket ("Other workspace resources") AND blocks BOTH
//    reassurance lines, expanding the raw envelope by default.
import type { StageCard } from './change-types';

export type BucketId =
  | 'access_grants'
  | 'developer_config'
  | 'eval_jobs'
  | 'admin_app'
  | 'dashboards_genie'
  | 'jobs_pipelines'
  | 'storage_tables'
  | 'other';

export interface PlainChangeItem {
  stage: string;
  action: string;
  key: string;
  raw: string;
}

export interface PlainBucket {
  id: BucketId;
  label: string;
  count: number;
  actions: Record<string, number>;
  items: PlainChangeItem[];
}

export interface PlainApprovalSummary {
  totalChanges: number;
  accessChanges: PlainChangeItem[];
  destructiveChanges: PlainChangeItem[];
  gateWeakeningWarnings: string[];
  remoteDriftWarnings: string[];
  buckets: PlainBucket[];
  unknownCount: number;
  developerFacingCount: number;
  developerFacingFlags: string[];
  noAccessChangesLine: string | null;
  noDeveloperChangesLine: string | null;
  reassuranceSource: string;
  unclassifiedNote: string | null;
  expandRawByDefault: boolean;
}

export const NO_ACCESS_CHANGES_TEXT = 'This plan lists no access changes';
export const NO_DEVELOPER_CHANGES_TEXT = 'This plan lists no developer-facing changes';
export const REASSURANCE_SOURCE =
  "Based on the kit's access and resource rules; expand the raw envelope below to inspect every resource key.";

// Exact port of ops/cap_kit_ops/envelope.py DESTRUCTIVE, ACCESS_TYPES, and MODULES.
export const DESTRUCTIVE_ACTION_NAMES = ['delete', 'replace', 'recreate', 'forget', 'forget_and_create'] as const;
const DESTRUCTIVE_ACTIONS = new Set<string>(DESTRUCTIVE_ACTION_NAMES);
const ACCESS_TYPES_RE =
  /^(?:databricks_grants?|[a-z_]+_permissions|databricks_access_control_rule_set|databricks_entitlements|databricks_group_member|databricks_policy_info|restful_resource)$/;
export const ACCESS_TYPES_SOURCE = ACCESS_TYPES_RE.source;
const TF_MODULES_RE = /^(?:module\.[^.[]+(?:\[(?:"[^"]*"|[^\]]*)\])?\.)*/;

const BUCKET_LABELS: Record<BucketId, string> = {
  access_grants: 'Access grants & permissions',
  developer_config: 'Developer config, models & gateway',
  eval_jobs: 'Eval & benchmark Jobs',
  admin_app: 'Command Center app',
  dashboards_genie: 'Dashboards, alerts & Genie spaces',
  jobs_pipelines: 'Workspace Jobs & pipelines',
  storage_tables: 'Catalogs, schemas, tables & volumes',
  other: 'Other workspace resources',
};

const BUCKET_ORDER: BucketId[] = [
  'access_grants',
  'developer_config',
  'admin_app',
  'eval_jobs',
  'jobs_pipelines',
  'dashboards_genie',
  'storage_tables',
  'other',
];

const TF_STORAGE_TYPES = new Set([
  'databricks_catalog',
  'databricks_schema',
  'databricks_volume',
  'databricks_sql_table',
  'databricks_table',
  'databricks_sql_endpoint',
  'databricks_warehouse',
  'databricks_secret',
  'databricks_secret_scope',
  'databricks_workspace_file',
  'databricks_directory',
  'databricks_notebook',
  'databricks_budget_policy',
  'databricks_artifact_allowlist',
  'databricks_service_principal',
  'databricks_group',
  'databricks_token',
  'databricks_storage_credential',
  'databricks_external_location',
  'databricks_function',
]);

const TF_DASHBOARD_TYPES = new Set([
  'databricks_alert',
  'databricks_sql_alert',
  'databricks_dashboard',
  'databricks_query',
  'databricks_sql_query',
  'databricks_notification_destination',
]);

const TF_DEVELOPER_TYPES = new Set([
  'restful_resource',
  'databricks_model_serving',
  'databricks_model_serving_provisioned_throughput',
  'databricks_registered_model',
]);

export function parseEnvelopeEntry(stage: string, raw: string): PlainChangeItem {
  const space = raw.indexOf(' ');
  if (space < 0) return { stage, action: raw, key: '', raw };
  return {
    stage,
    action: raw.slice(0, space),
    key: raw.slice(space + 1),
    raw,
  };
}

export function isDestructiveEntry(raw: string): boolean {
  const action = raw.split(' ', 1)[0].split(':', 1)[0];
  return DESTRUCTIVE_ACTIONS.has(action);
}

// Exact mirror of ops/cap_kit_ops/envelope.py access_change(change).
export function isAccessEntry(raw: string): boolean {
  const space = raw.indexOf(' ');
  const key = space >= 0 ? raw.slice(space + 1) : raw;
  const parts = key.split('.');
  if (parts[0] === 'resources') {
    const last = parts[parts.length - 1];
    return last === 'permissions' || last === 'grants' || parts[1] === 'model_services';
  }
  const stripped = key.replace(TF_MODULES_RE, '');
  const tfType = stripped.split('.', 1)[0];
  return ACCESS_TYPES_RE.test(tfType);
}

function classifyResource(item: PlainChangeItem): { bucket: BucketId; developerFacing: boolean } {
  const { stage, key } = item;
  const parts = key.split('.');

  if (parts[0] === 'resources') {
    const kind = parts[1] ?? '';
    const last = parts[parts.length - 1] ?? '';
    if (last === 'permissions' || last === 'grants') {
      return { bucket: 'access_grants', developerFacing: false };
    }
    if (kind === 'model_services' && parts[2] === 'cap_assistant') {
      return { bucket: 'admin_app', developerFacing: false };
    }
    if (kind === 'model_services' && parts[2] === 'cap_judge') {
      return { bucket: 'eval_jobs', developerFacing: false };
    }
    if (kind === 'model_services' || kind === 'registered_models') {
      return { bucket: 'developer_config', developerFacing: true };
    }
    if (kind === 'apps') {
      return { bucket: 'admin_app', developerFacing: false };
    }
    if (kind === 'jobs' || kind === 'experiments') {
      return { bucket: stage === 'evals' ? 'eval_jobs' : 'jobs_pipelines', developerFacing: false };
    }
    if (kind === 'pipelines') {
      return { bucket: 'jobs_pipelines', developerFacing: false };
    }
    if (kind === 'dashboards' || kind === 'alerts' || kind === 'genie_spaces' || kind === 'queries') {
      return { bucket: 'dashboards_genie', developerFacing: false };
    }
    if (kind === 'volumes' || kind === 'schemas' || kind === 'tables' || kind === 'warehouses' || kind === 'files') {
      return { bucket: 'storage_tables', developerFacing: false };
    }
    return { bucket: 'other', developerFacing: false };
  }

  // Terraform resource address (with optional module.* prefixes)
  const stripped = key.replace(TF_MODULES_RE, '');
  const dotIdx = stripped.indexOf('.');
  const tfType = dotIdx >= 0 ? stripped.slice(0, dotIdx) : stripped;
  const tfName =
    dotIdx >= 0
      ? stripped
          .slice(dotIdx + 1)
          .split('[', 1)[0]
          .split('.', 1)[0]
      : '';
  if (tfType === 'databricks_file') {
    if (tfName === 'clients') {
      return { bucket: 'developer_config', developerFacing: true };
    }
    if (tfName === 'change_manifest') {
      return { bucket: 'eval_jobs', developerFacing: false };
    }
    return { bucket: 'other', developerFacing: false };
  }
  if (TF_DEVELOPER_TYPES.has(tfType)) {
    return { bucket: 'developer_config', developerFacing: true };
  }
  if (ACCESS_TYPES_RE.test(tfType)) {
    return { bucket: 'access_grants', developerFacing: false };
  }
  if (tfType === 'databricks_app') {
    return { bucket: 'admin_app', developerFacing: false };
  }
  if (tfType === 'databricks_job' || tfType === 'databricks_pipeline') {
    return { bucket: stage === 'evals' ? 'eval_jobs' : 'jobs_pipelines', developerFacing: false };
  }
  if (TF_DASHBOARD_TYPES.has(tfType)) {
    return { bucket: 'dashboards_genie', developerFacing: false };
  }
  if (TF_STORAGE_TYPES.has(tfType)) {
    return { bucket: 'storage_tables', developerFacing: false };
  }
  return { bucket: 'other', developerFacing: false };
}

const DEVELOPER_FLAG_RE =
  /coding-agent-config\.json|client\.json|kill-switch\.json|\bskills\/|model_services[^\s]*\.yml/i;

export const REMOTE_DRIFT_HEADING = 'This undoes a change made outside the kit';

export const GATE_WEAKENING_PREFIX = 'This weakens the gate:';

export function extractGateWeakeningWarnings(flags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const bracketRe = /\[(This weakens the gate:\s*[^\]]+)\]/g;
  for (const flag of flags) {
    let matchedBracket = false;
    let m: RegExpExecArray | null;
    while ((m = bracketRe.exec(flag)) !== null) {
      matchedBracket = true;
      const w = m[1].trim();
      if (!seen.has(w)) {
        seen.add(w);
        out.push(w);
      }
    }
    if (!matchedBracket && flag.trim().startsWith(GATE_WEAKENING_PREFIX)) {
      const w = flag.trim();
      if (!seen.has(w)) {
        seen.add(w);
        out.push(w);
      }
    }
  }
  return out;
}

export function summarizePlanCard(input: {
  cardStages: Record<string, StageCard>;
  envelopeStages?: Record<string, string[]> | null;
  flags?: string[];
  remoteDrift?: string[];
}): PlainApprovalSummary {
  const { cardStages, envelopeStages, flags = [], remoteDrift = [] } = input;
  const allItems: PlainChangeItem[] = [];
  const accessMap = new Map<string, PlainChangeItem>();
  const destructiveMap = new Map<string, PlainChangeItem>();

  const addUnique = (map: Map<string, PlainChangeItem>, item: PlainChangeItem) => {
    const k = `${item.stage}\0${item.raw}`;
    if (!map.has(k)) map.set(k, item);
  };

  // 1. Collect authoritative items from cardStages (access + deletes_and_replaces, promoting destructive access items!).
  for (const [stage, card] of Object.entries(cardStages)) {
    for (const raw of card.access) {
      addUnique(accessMap, parseEnvelopeEntry(stage, raw));
    }
    for (const raw of card.deletes_and_replaces) {
      const item = parseEnvelopeEntry(stage, raw);
      addUnique(destructiveMap, item);
      if (isAccessEntry(raw)) {
        addUnique(accessMap, item);
      }
    }
  }

  // 2. Collect every (stage, action, key) pair from envelopeStages if present, ensuring exact bucket accounting.
  let hasEnvelope = false;
  if (envelopeStages) {
    hasEnvelope = true;
    for (const [stage, entries] of Object.entries(envelopeStages)) {
      for (const raw of entries) {
        const item = parseEnvelopeEntry(stage, raw);
        allItems.push(item);
        if (isDestructiveEntry(raw)) addUnique(destructiveMap, item);
        if (isAccessEntry(raw)) addUnique(accessMap, item);
      }
    }
  }

  // 3. Bucket every envelope pair into exactly one plain-language bucket.
  const bucketMap = new Map<BucketId, PlainBucket>();
  let unknownCount = 0;
  let developerFacingCount = 0;

  if (hasEnvelope) {
    for (const item of allItems) {
      const { bucket, developerFacing } = classifyResource(item);
      if (bucket === 'other') unknownCount += 1;
      if (developerFacing) developerFacingCount += 1;
      let existing = bucketMap.get(bucket);
      if (!existing) {
        existing = { id: bucket, label: BUCKET_LABELS[bucket], count: 0, actions: {}, items: [] };
        bucketMap.set(bucket, existing);
      }
      existing.count += 1;
      existing.actions[item.action] = (existing.actions[item.action] ?? 0) + 1;
      existing.items.push(item);
    }
  } else {
    // Fallback when envelopeStages is not provided: count from cardStages, placing unclassified counts in 'other'
    // so reassurance lines are never over-claimed without seeing the actual resource keys.
    let cardTotal = 0;
    for (const card of Object.values(cardStages)) {
      for (const n of Object.values(card.counts)) cardTotal += n;
    }
    if (cardTotal > 0) {
      unknownCount = cardTotal;
      bucketMap.set('other', {
        id: 'other',
        label: BUCKET_LABELS.other,
        count: cardTotal,
        actions: {},
        items: [],
      });
    }
  }

  const gateWeakeningWarnings = extractGateWeakeningWarnings(flags);
  const remoteDriftWarnings = Array.from(
    new Set([...remoteDrift, ...flags.filter((f) => f.includes(REMOTE_DRIFT_HEADING))])
  );
  const developerFacingFlags = flags.filter((f) => DEVELOPER_FLAG_RE.test(f));
  developerFacingCount += developerFacingFlags.length + remoteDriftWarnings.length;

  const buckets = BUCKET_ORDER.map((id) => bucketMap.get(id)).filter((b): b is PlainBucket => b !== undefined);
  const accessChanges = Array.from(accessMap.values());
  const destructiveChanges = Array.from(destructiveMap.values());
  const totalChanges = hasEnvelope ? allItems.length : buckets.reduce((sum, b) => sum + b.count, 0);

  // Condition 3 & D6 criterion 5: if unknownCount > 0 or any destructive change exists, block reassurance lines.
  const noAccessChangesLine =
    accessChanges.length === 0 && destructiveChanges.length === 0 && unknownCount === 0 ? NO_ACCESS_CHANGES_TEXT : null;
  const noDeveloperChangesLine =
    developerFacingCount === 0 && destructiveChanges.length === 0 && unknownCount === 0
      ? NO_DEVELOPER_CHANGES_TEXT
      : null;
  const unclassifiedNote =
    unknownCount > 0
      ? `${unknownCount} unclassified ${unknownCount === 1 ? 'resource' : 'resources'} in this plan — inspect the raw envelope below to verify access and developer impact.`
      : null;

  const expandRawByDefault =
    accessChanges.length > 0 ||
    destructiveChanges.length > 0 ||
    gateWeakeningWarnings.length > 0 ||
    remoteDriftWarnings.length > 0 ||
    unknownCount > 0;

  return {
    totalChanges,
    accessChanges,
    destructiveChanges,
    gateWeakeningWarnings,
    remoteDriftWarnings,
    buckets,
    unknownCount,
    developerFacingCount,
    developerFacingFlags,
    noAccessChangesLine,
    noDeveloperChangesLine,
    reassuranceSource: REASSURANCE_SOURCE,
    unclassifiedNote,
    expandRawByDefault,
  };
}
