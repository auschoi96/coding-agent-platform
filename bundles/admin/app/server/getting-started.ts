// Lightweight OBO checklist endpoint (`GET /api/cc/getting-started`) for the M2 First-Time Experience.
//
// Security, privacy & latency invariants:
// - Runs strictly inside `asUser(req, ...)` as the signed-in admin (OBO only, ZERO app-SP calls, ZERO writes).
// - NEVER queries `cap_obs.agent_sessions` (`sessions_7d` takes 14–27s cold); uses partition-pruned `LIMIT 1`
//   against `cap_obs.gateway_requests` excluding `cap_assistant` and service principals.
// - Returns strictly booleans, non-negative integer counts, and fixed plain-language status notes — NEVER returns
//   prompts, replies, session titles, user emails, secret IDs, run IDs, or free-text audit notes.
// - Gracefully fails open (`done: false, checked: false`, HTTP 200) if any table/volume is missing or returns
//   `PERMISSION_DENIED`, so a fresh or partially granted install never 500s.

import type { Application, Request, Response } from 'express';
import {
  GETTING_STARTED_ITEMS_META,
  type GettingStartedItemId,
  type GettingStartedItemStatus,
  type GettingStartedResponse,
} from '../shared/tour-content';
import { ENV_NAME_RE, SHA256_RE, installedInputFilePath, parsePlainKitYaml } from './input-edits';
import {
  PLAIN_CATALOG_RE,
  classifyDatabricksError,
  databricksRequest,
  readInstallRecord,
  runSqlStatement,
  type ApiCall,
  type AsUser,
  type SqlRunner,
} from './install-record';
import type { KitEnv } from './kit';

const ACCEPTED_ALLOWED_KEYS = new Set(['run_id', 'accepted_on', 'reason', 'by']);
const YAML_BOOLISH_SCALAR_RE = /^(?:y|n|yes|no|on|off|true|false|null|~)$/i;

export const GETTING_STARTED_BENCHMARK_COUNT_SQL =
  'SELECT CAST(count(*) AS STRING) FROM IDENTIFIER(:tbl) WHERE active = true';

export const GETTING_STARTED_GATE_BASELINE_SQL =
  "SELECT 1 FROM IDENTIFIER(:tbl) WHERE size(baseline_run_ids) > 0 OR try_element_at(labels, 'card.baseline') LIKE 'release:%' LIMIT 1";

export const GETTING_STARTED_DEVELOPER_CONNECTED_SQL =
  'SELECT 1 FROM IDENTIFIER(:tbl) ' +
  "WHERE event_date >= current_date() - 30 AND requester_type = 'USER' AND coalesce(service_name, '') <> 'cap_assistant' " +
  'LIMIT 1';

export const GETTING_STARTED_ASSISTANT_TRIED_SQL =
  'SELECT CAST(count(*) AS STRING) FROM IDENTIFIER(:tbl) ' +
  'WHERE owner_user = current_user() AND expires_at > current_timestamp() AND NOT deleted';

export const GETTING_STARTED_SECRET_EXPIRY_SQL =
  'SELECT CAST(count(DISTINCT principal_name) AS STRING) FROM IDENTIFIER(:tbl) WHERE expire_time IS NOT NULL';

export interface GettingStartedDeps {
  apiCall?: ApiCall;
  runSql?: SqlRunner;
  now?: () => number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseNonNegativeCount(cell: string | null | undefined): number {
  if (cell === null || cell === undefined || cell === '') return 0;
  const parsed = Number(cell);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
}

function stripYamlLineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '#' && (i === 0 || line[i - 1] === ' ')) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parsePlainYamlStringScalar(rawVal: string): string {
  const s = rawVal.trim();
  if (!s) {
    throw new Error('empty scalar in accepted.yaml');
  }
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) {
      throw new Error('unterminated double-quoted string in accepted.yaml');
    }
    const parsed: unknown = JSON.parse(s);
    if (typeof parsed !== 'string') {
      throw new Error('expected string scalar in accepted.yaml');
    }
    return parsed;
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) {
      throw new Error('unterminated single-quoted string in accepted.yaml');
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[&*![\]{}]/.test(s) || YAML_BOOLISH_SCALAR_RE.test(s)) {
    throw new Error('non-plain scalar in accepted.yaml');
  }
  return s;
}

function validateAcceptedEntriesList(entries: unknown[]): number {
  const seenRunIds = new Set<string>();
  for (const item of entries) {
    if (!isPlainObject(item)) {
      throw new Error('accepted.yaml entry must be a mapping');
    }
    for (const k of Object.keys(item)) {
      if (!ACCEPTED_ALLOWED_KEYS.has(k)) {
        throw new Error(`unexpected key ${k} in accepted.yaml`);
      }
    }
    const runId = item.run_id;
    const acceptedOn = item.accepted_on;
    const reason = item.reason;
    if (
      typeof runId !== 'string' ||
      !runId.startsWith('job-') ||
      seenRunIds.has(runId) ||
      typeof acceptedOn !== 'string' ||
      !acceptedOn.trim() ||
      typeof reason !== 'string' ||
      !reason.trim()
    ) {
      throw new Error('invalid accepted.yaml entry');
    }
    seenRunIds.add(runId);
  }
  return seenRunIds.size;
}

/**
 * Parses `accepted.yaml` matching `evals/harbor/gate.py:load_accepted` and returns ONLY the integer
 * count of valid accepted runs (never exposing `run_id`, `by`, or `reason` strings).
 */
export function parseAcceptedRunsCount(raw: string): number {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || (code < 0x20 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      throw new Error('accepted.yaml contains disallowed control characters or tabs');
    }
  }

  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const activeLines: Array<{ indent: number; content: string }> = [];
  for (const rawLine of lines) {
    const stripped = stripYamlLineComment(rawLine).replace(/ +$/, '');
    if (!stripped.trim()) continue;
    let indent = 0;
    while (indent < stripped.length && stripped[indent] === ' ') indent += 1;
    const content = stripped.slice(indent);
    if (indent === 0 && (content.startsWith('%') || content === '---' || content === '...')) {
      throw new Error('directives and document markers are not allowed in accepted.yaml');
    }
    activeLines.push({ indent, content });
  }

  if (activeLines.length === 0) {
    return 0;
  }

  if (activeLines.length === 1 && activeLines[0].indent === 0 && activeLines[0].content === '[]') {
    return 0;
  }

  const joinedTrimmed = activeLines
    .map((l) => l.content)
    .join('\n')
    .trim();
  if (joinedTrimmed.startsWith('[')) {
    const parsed: unknown = JSON.parse(raw.trim());
    if (!Array.isArray(parsed)) {
      throw new Error('accepted.yaml must be a list');
    }
    return validateAcceptedEntriesList(parsed);
  }

  const entries: Array<Record<string, string>> = [];
  let current: Record<string, string> | null = null;
  let itemPropIndent: number | null = null;

  const parseKeyValInto = (target: Record<string, string>, kvLine: string) => {
    const colonIdx = kvLine.indexOf(':');
    if (colonIdx <= 0) {
      throw new Error('invalid mapping line in accepted.yaml');
    }
    const key = kvLine.slice(0, colonIdx).trim();
    if (!ACCEPTED_ALLOWED_KEYS.has(key) || Object.prototype.hasOwnProperty.call(target, key)) {
      throw new Error(`invalid or duplicate key ${key} in accepted.yaml`);
    }
    const val = parsePlainYamlStringScalar(kvLine.slice(colonIdx + 1));
    target[key] = val;
  };

  for (const line of activeLines) {
    if (line.indent === 0) {
      if (!line.content.startsWith('-')) {
        throw new Error('accepted.yaml must be a top-level YAML sequence');
      }
      if (line.content !== '-' && !line.content.startsWith('- ')) {
        throw new Error('invalid sequence marker in accepted.yaml');
      }
      current = {};
      entries.push(current);
      itemPropIndent = null;
      const rest = line.content.slice(1).trim();
      if (rest) {
        itemPropIndent = 2;
        parseKeyValInto(current, rest);
      }
      continue;
    }

    if (!current) {
      throw new Error('unexpected indentation before sequence item in accepted.yaml');
    }
    if (itemPropIndent === null) {
      itemPropIndent = line.indent;
    } else if (line.indent !== itemPropIndent) {
      throw new Error('inconsistent indentation inside accepted.yaml entry');
    }
    parseKeyValInto(current, line.content);
  }

  return validateAcceptedEntriesList(entries);
}

export function acceptedYamlVolumePaths(
  catalog: string,
  target: string,
  installedDigest: string
): readonly [string, string] {
  const root = `/Volumes/${catalog}/cap_ops/inputs/${target}/${installedDigest}`;
  return [`${root}/evals/harbor/envs/${target}/accepted.yaml`, `${root}/envs/${target}/accepted.yaml`];
}

function unconfiguredResponse(nowIso: string): GettingStartedResponse {
  const items: GettingStartedItemStatus[] = GETTING_STARTED_ITEMS_META.map((meta) => ({
    id: meta.id,
    done: false,
    detail: 'Workspace configuration is not available right now.',
    checked: false,
  }));
  return {
    items,
    completedCount: 0,
    totalCount: 7,
    allDone: false,
    checkedAt: nowIso,
  };
}

function buildResponseFromMap(
  byId: ReadonlyMap<GettingStartedItemId, GettingStartedItemStatus>,
  nowIso: string
): GettingStartedResponse {
  const items: GettingStartedItemStatus[] = GETTING_STARTED_ITEMS_META.map(
    (meta) =>
      byId.get(meta.id) ?? {
        id: meta.id,
        done: false,
        detail: 'Could not check status right now.',
        checked: false,
      }
  );
  const completedCount = items.filter((item) => item.done).length;
  return {
    items,
    completedCount,
    totalCount: 7,
    allDone: completedCount === 7,
    checkedAt: nowIso,
  };
}

async function checkModelAccessObo(opts: {
  catalog: string;
  target: string;
  installedDigest: string;
  runSql: SqlRunner;
}): Promise<GettingStartedItemStatus> {
  const kitPath = installedInputFilePath(opts.catalog, opts.target, opts.installedDigest, 'kit.yaml');
  try {
    const rows = await opts.runSql(
      `SELECT value FROM read_files('${kitPath}', format => 'text', wholeText => true) LIMIT 1`
    );
    const raw = rows[0]?.[0];
    if (typeof raw !== 'string' || !raw.trim()) {
      return {
        id: 'model_access_set',
        done: false,
        detail: 'Could not check installed model access settings.',
        checked: false,
      };
    }
    const kitDoc = parsePlainKitYaml(raw);
    const tf = isPlainObject(kitDoc.terraform) ? kitDoc.terraform : {};
    const users = Array.isArray(tf.model_service_users)
      ? tf.model_service_users.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
      : [];
    if (users.length > 0) {
      return {
        id: 'model_access_set',
        done: true,
        detail:
          users.length === 1
            ? '1 user or group granted model access.'
            : `${users.length} users or groups granted model access.`,
        checked: true,
      };
    }
    return {
      id: 'model_access_set',
      done: false,
      detail: 'No users or groups granted model access yet.',
      checked: true,
    };
  } catch {
    return {
      id: 'model_access_set',
      done: false,
      detail: 'Could not check installed model access settings.',
      checked: false,
    };
  }
}

async function checkBaselineAcceptedObo(opts: {
  catalog: string;
  target: string;
  installedDigest: string | null;
  runSql: SqlRunner;
}): Promise<GettingStartedItemStatus> {
  let yamlFailureWasPermissionOrMalformed = false;

  if (opts.installedDigest && SHA256_RE.test(opts.installedDigest)) {
    const candidatePaths = acceptedYamlVolumePaths(opts.catalog, opts.target, opts.installedDigest);
    for (const acceptedPath of candidatePaths) {
      try {
        const rows = await opts.runSql(
          `SELECT value FROM read_files('${acceptedPath}', format => 'text', wholeText => true) LIMIT 1`
        );
        const raw = rows[0]?.[0];
        if (typeof raw === 'string') {
          const acceptedCount = parseAcceptedRunsCount(raw);
          if (acceptedCount > 0) {
            return {
              id: 'baseline_accepted',
              done: true,
              detail:
                acceptedCount === 1
                  ? '1 accepted baseline run recorded.'
                  : `${acceptedCount} accepted baseline runs recorded.`,
              checked: true,
            };
          }
        }
      } catch (e) {
        const kind = classifyDatabricksError(e);
        if (kind !== 'not_found') {
          yamlFailureWasPermissionOrMalformed = true;
          break;
        }
      }
    }
  }

  // Fallback check against cap_evals.harbor_gate_results (covers CI-mode installs or recorded release/named baselines).
  const gateTable = `${opts.catalog}.cap_evals.harbor_gate_results`;
  try {
    const rows = await opts.runSql(GETTING_STARTED_GATE_BASELINE_SQL, { tbl: gateTable });
    if (rows.length > 0) {
      return {
        id: 'baseline_accepted',
        done: true,
        detail: 'Baseline comparison recorded in evaluation results.',
        checked: true,
      };
    }
    if (yamlFailureWasPermissionOrMalformed) {
      return {
        id: 'baseline_accepted',
        done: false,
        detail: 'Could not verify accepted baseline file.',
        checked: false,
      };
    }
    return {
      id: 'baseline_accepted',
      done: false,
      detail: 'No baseline run accepted yet.',
      checked: true,
    };
  } catch {
    return {
      id: 'baseline_accepted',
      done: false,
      detail: 'Could not check baseline status yet.',
      checked: false,
    };
  }
}

async function checkBenchmarkCountObo(catalog: string, runSql: SqlRunner): Promise<GettingStartedItemStatus> {
  const table = `${catalog}.cap_evals.benchmark_examples`;
  try {
    const rows = await runSql(GETTING_STARTED_BENCHMARK_COUNT_SQL, { tbl: table });
    const count = parseNonNegativeCount(rows[0]?.[0]);
    if (count > 0) {
      return {
        id: 'first_benchmark_added',
        done: true,
        detail:
          count === 1 ? '1 active benchmark example registered.' : `${count} active benchmark examples registered.`,
        checked: true,
      };
    }
    return {
      id: 'first_benchmark_added',
      done: false,
      detail: 'No benchmark examples registered yet.',
      checked: true,
    };
  } catch {
    return {
      id: 'first_benchmark_added',
      done: false,
      detail: 'Could not check benchmark examples yet.',
      checked: false,
    };
  }
}

async function checkDeveloperConnectedObo(catalog: string, runSql: SqlRunner): Promise<GettingStartedItemStatus> {
  const view = `${catalog}.cap_obs.gateway_requests`;
  try {
    const rows = await runSql(GETTING_STARTED_DEVELOPER_CONNECTED_SQL, { tbl: view });
    if (rows.length > 0) {
      return {
        id: 'developer_connected',
        done: true,
        detail: 'Developer coding-agent traffic observed at the gateway.',
        checked: true,
      };
    }
    return {
      id: 'developer_connected',
      done: false,
      detail: 'No developer coding-agent requests observed in the last 30 days.',
      checked: true,
    };
  } catch {
    return {
      id: 'developer_connected',
      done: false,
      detail: 'Could not check gateway usage yet.',
      checked: false,
    };
  }
}

async function checkAssistantTriedObo(catalog: string, runSql: SqlRunner): Promise<GettingStartedItemStatus> {
  const table = `${catalog}.cap_assistant.assistant_sessions_v1`;
  try {
    const rows = await runSql(GETTING_STARTED_ASSISTANT_TRIED_SQL, { tbl: table });
    const count = parseNonNegativeCount(rows[0]?.[0]);
    if (count > 0) {
      return {
        id: 'assistant_tried',
        done: true,
        detail: count === 1 ? '1 saved assistant conversation.' : `${count} saved assistant conversations.`,
        checked: true,
      };
    }
    return {
      id: 'assistant_tried',
      done: false,
      detail: 'No assistant conversations saved yet.',
      checked: true,
    };
  } catch {
    return {
      id: 'assistant_tried',
      done: false,
      detail: 'Could not check assistant session count yet.',
      checked: false,
    };
  }
}

async function checkSecretExpiryObo(catalog: string, runSql: SqlRunner): Promise<GettingStartedItemStatus> {
  const table = `${catalog}.cap_obs.secret_expiry`;
  try {
    const rows = await runSql(GETTING_STARTED_SECRET_EXPIRY_SQL, { tbl: table });
    const count = parseNonNegativeCount(rows[0]?.[0]);
    if (count > 0) {
      return {
        id: 'secret_expiry_recorded',
        done: true,
        detail:
          count === 1
            ? '1 service principal has a recorded expiration date.'
            : `${count} service principals have recorded expiration dates.`,
        checked: true,
      };
    }
    return {
      id: 'secret_expiry_recorded',
      done: false,
      detail: 'No service-principal secret expiration dates recorded yet.',
      checked: true,
    };
  } catch {
    return {
      id: 'secret_expiry_recorded',
      done: false,
      detail: 'Could not check recorded secret expiration dates yet.',
      checked: false,
    };
  }
}

/**
 * Pure OBO computation of all 7 Getting Started checklist items. Must be called inside `asUser(req, ...)`.
 */
export async function computeGettingStartedObo(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  now?: () => number;
}): Promise<GettingStartedResponse> {
  const nowIso = new Date((opts.now ?? (() => Date.now()))()).toISOString();
  if (!PLAIN_CATALOG_RE.test(opts.catalog) || !ENV_NAME_RE.test(opts.target) || !opts.kitFolder.startsWith('/')) {
    return unconfiguredResponse(nowIso);
  }

  const installAndInputsBranch = async (): Promise<
    [GettingStartedItemStatus, GettingStartedItemStatus, GettingStartedItemStatus]
  > => {
    const recRes = await readInstallRecord(opts.apiCall, opts.kitFolder, opts.catalog);

    let installItem: GettingStartedItemStatus;
    let validDigest: string | null = null;

    if (!recRes.ok) {
      installItem = {
        id: 'install_healthy',
        done: false,
        detail: 'Could not read workspace install record.',
        checked: false,
      };
    } else if (recRes.record === null) {
      installItem = {
        id: 'install_healthy',
        done: false,
        detail: 'No workspace install record found yet.',
        checked: true,
      };
    } else {
      const rec = recRes.record;
      if (rec.inputsDigest && SHA256_RE.test(rec.inputsDigest)) {
        validDigest = rec.inputsDigest;
      }
      if (rec.status === 'finished' && rec.adminCodeAt !== null) {
        installItem = {
          id: 'install_healthy',
          done: true,
          detail: 'Workspace install finished cleanly.',
          checked: true,
        };
      } else if (rec.status === 'finished' && rec.adminCodeAt === null) {
        installItem = {
          id: 'install_healthy',
          done: false,
          detail: 'Workspace install finished; Command Center code deploy is still pending.',
          checked: true,
        };
      } else {
        installItem = {
          id: 'install_healthy',
          done: false,
          detail: 'Workspace install is not finished yet.',
          checked: true,
        };
      }
    }

    const modelAccessPromise: Promise<GettingStartedItemStatus> = !recRes.ok
      ? Promise.resolve({
          id: 'model_access_set',
          done: false,
          detail: 'Could not check installed model access settings.',
          checked: false,
        })
      : recRes.record === null
        ? Promise.resolve({
            id: 'model_access_set',
            done: false,
            detail: 'No installed settings found yet.',
            checked: true,
          })
        : validDigest === null
          ? Promise.resolve({
              id: 'model_access_set',
              done: false,
              detail: 'Installed settings digest is not available yet.',
              checked: false,
            })
          : checkModelAccessObo({
              catalog: opts.catalog,
              target: opts.target,
              installedDigest: validDigest,
              runSql: opts.runSql,
            });

    const baselinePromise = checkBaselineAcceptedObo({
      catalog: opts.catalog,
      target: opts.target,
      installedDigest: validDigest,
      runSql: opts.runSql,
    });

    const [modelAccessItem, baselineItem] = await Promise.all([modelAccessPromise, baselinePromise]);
    return [installItem, modelAccessItem, baselineItem];
  };

  const [[installItem, modelAccessItem, baselineItem], benchmarkItem, developerItem, assistantItem, secretItem] =
    await Promise.all([
      installAndInputsBranch(),
      checkBenchmarkCountObo(opts.catalog, opts.runSql),
      checkDeveloperConnectedObo(opts.catalog, opts.runSql),
      checkAssistantTriedObo(opts.catalog, opts.runSql),
      checkSecretExpiryObo(opts.catalog, opts.runSql),
    ]);

  const byId = new Map<GettingStartedItemId, GettingStartedItemStatus>([
    [installItem.id, installItem],
    [modelAccessItem.id, modelAccessItem],
    [benchmarkItem.id, benchmarkItem],
    [baselineItem.id, baselineItem],
    [developerItem.id, developerItem],
    [assistantItem.id, assistantItem],
    [secretItem.id, secretItem],
  ]);

  return buildResponseFromMap(byId, nowIso);
}

export function registerGettingStarted(
  app: Pick<Application, 'get'>,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  deps: GettingStartedDeps = {}
): void {
  const ready =
    PLAIN_CATALOG_RE.test(env.catalog) &&
    ENV_NAME_RE.test(env.target) &&
    env.kitFolder.startsWith('/') &&
    env.warehouse !== '';
  const apiCallImpl: ApiCall = deps.apiCall ?? databricksRequest;
  const runSqlImpl: SqlRunner =
    deps.runSql ?? ((statement, params = {}) => runSqlStatement(env.warehouse, statement, params, apiCallImpl));
  const now = deps.now ?? (() => Date.now());

  app.get('/api/cc/getting-started', async (req: Request, res: Response) => {
    const nowIso = new Date(now()).toISOString();
    if (!ready) {
      res.json(unconfiguredResponse(nowIso));
      return;
    }
    try {
      const payload = await asUser(req, () =>
        computeGettingStartedObo({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: apiCallImpl,
          runSql: runSqlImpl,
          now,
        })
      );
      res.json(payload);
    } catch {
      // Graceful fail-open: never return 500 on a fresh, partial, or ungranted install.
      res.json(unconfiguredResponse(nowIso));
    }
  });
}
