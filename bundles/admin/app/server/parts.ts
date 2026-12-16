// Item (9): Server routes for `Parts & access` (`/parts`):
// - GET /api/cc/parts          -> 4-tab overview (LIVE vs repo model routing + drift badge, system.ai picker,
//                                 live UC MCP services, live UC skills from cap_skills_beta/stable, harnesses & policy)
// - GET /api/cc/parts/history  -> Per-part approved version history from `cap_obs.change_approvals_v1` +
//                                 immutable `/Volumes/<catalog>/cap_ops/inputs/<env>/<digest>/` (NEVER `cap_ops/changes/`)
// - GET /api/cc/parts/coverage -> 30-day benchmark coverage (`task.toml [metadata] covers_*` + observed
//                                 `cap_evals.harbor_trial_sessions` invocations)
//
// Security & M17 Risk #1 upgrade-order invariants:
// - Every route verifies caller OBO identity (`SELECT current_user()`) inside `asUser(req, ...)` BEFORE any `cap-admin`
//   SP read (`spApiCall`) ever executes. Zero SP fallback on OBO failure.
// - Missing env vars, missing `cap_obs.change_approvals_v1` / `cap_evals.harbor_trial_sessions` tables, or missing
//   `cap_skills_*` SP grants degrade gracefully with HTTP 200 and `upgradeNote = "Not available until the upgrade finishes"`
//   (never HTTP 500 or blank crash).

import type { Application, Request, Response } from 'express';
import { hasPathMeta } from './draft';
import {
  ADMIN_ONLY_MODEL_SERVICES,
  ENV_NAME_RE,
  EVAL_ONLY_MODEL_SERVICES,
  KIT_DEFAULT_MODEL_SERVICES,
  SERVICE_SHORT_NAME_RE,
  SHA256_RE,
  parseJsonStrict,
  parsePlainKitYaml,
  strictEqual,
} from './input-edits';
import {
  PLAIN_CATALOG_RE,
  classifyDatabricksError,
  databricksRequest,
  nextActionForPermission,
  readInstallRecord,
  runSqlStatement,
  type ApiCall,
  type AsUser,
  type SqlRunner,
} from './install-record';
import {
  decodeExport,
  errorMessage,
  isEvalLaunchAllowed,
  kitServiceNames,
  servicePrincipalNames,
  summarizeBundle,
  summarizeService,
  type KitEnv,
  type ServiceView,
} from './kit';
import {
  CONFIG_ACCESS_SOURCE_LABEL,
  ROLLBACK_PART_KINDS,
  UPGRADE_NOT_FINISHED_NOTE,
  escapeVisibleUnicode,
  type PartCoverageItem,
  type PartHarnessAgentSummary,
  type PartHarnessesView,
  type PartHistoryEntry,
  type PartMcpConfigAccess,
  type PartMcpGrantPolicySummary,
  type PartMcpRow,
  type PartModelServiceRow,
  type PartSkillRow,
  type PartSkillsConfigAccess,
  type PartsCoverageResponse,
  type PartsHistoryResponse,
  type PartsOverviewResponse,
  type RepoServiceRouting,
  type ResolveModelDestinationResponse,
  type RollbackPartKind,
} from '../shared/parts-types';
import { listSystemAiFoundationModels, resolveSystemAiModelDestination } from './system-ai-models';

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const strOrNull = (v: unknown): string | null => {
  const s = text(v).trim();
  return s ? s : null;
};
const strArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];

// Anchored base routing in `bundles/core/resources/model_services.yml` (pinned by contract test in `parts.test.ts`).
export const BASE_REPO_MODEL_SERVICES: Readonly<
  Record<string, { destinations: readonly string[]; fallbacks: readonly string[] }>
> = {
  coding_default: {
    destinations: ['system.ai.databricks-claude-sonnet-5-5'],
    fallbacks: ['system.ai.databricks-claude-sonnet-5'],
  },
  coding_fast: {
    destinations: ['system.ai.databricks-claude-haiku-5-5'],
    fallbacks: ['system.ai.databricks-claude-sonnet-5'],
  },
  coding_codex: {
    destinations: ['system.ai.databricks-gpt-6-2-sol'],
    fallbacks: ['system.ai.databricks-gpt-6-1-sol'],
  },
  cap_assistant: {
    destinations: ['system.ai.databricks-gpt-6-3-astra'],
    fallbacks: ['system.ai.databricks-claude-sonnet-5-5', 'system.ai.databricks-claude-sonnet-5'],
  },
  cap_judge: {
    destinations: ['system.ai.databricks-claude-sonnet-5-5'],
    fallbacks: [],
  },
};

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SKILL_VERSION_RE = /^v[1-9][0-9]*$/;
const SKILL_FQN_RE = /^([A-Za-z0-9_]+)\.(cap_skills_(?:beta|stable))\.([a-z0-9][a-z0-9._-]*)-(v[0-9]+)$/;

/**
 * Applied skill overlay glob suffix matching the canonical layout written by
 * `SkillsUploadCard` / `input-edits.ts` / `draft_change.py` and documented in
 * `skills/README.md`: `skills/<name>/v<N>/<name>/SKILL.md`.
 */
export const APPLIED_SKILLS_GLOB_SUFFIX = 'skills/*/*/*/SKILL.md';

/**
 * Parses an applied skill `SKILL.md` path (`.../skills/<name>/v<N>/<name>/SKILL.md`)
 * into `{ skillName, version }`, returning `null` for non-canonical layouts or
 * mismatched inner folder names.
 */
export function parseAppliedSkillPath(filePath: string): { skillName: string; version: string } | null {
  const parts = filePath.split('/');
  if (parts.length < 5) return null;
  const fileName = parts[parts.length - 1] ?? '';
  const innerName = parts[parts.length - 2] ?? '';
  const ver = parts[parts.length - 3] ?? '';
  const sName = parts[parts.length - 4] ?? '';
  const skillsSeg = parts[parts.length - 5] ?? '';
  if (
    fileName !== 'SKILL.md' ||
    skillsSeg !== 'skills' ||
    innerName !== sName ||
    !SKILL_NAME_RE.test(sName) ||
    !SKILL_VERSION_RE.test(ver)
  ) {
    return null;
  }
  return { skillName: sName, version: ver };
}
const ROLLBACK_KIND_SET: ReadonlySet<string> = new Set<string>(ROLLBACK_PART_KINDS);

class PartsHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly nextAction?: string
  ) {
    super(message);
  }
}

function emptyHarnessesView(target: string): PartHarnessesView {
  return {
    defaultAgent: null,
    specVersion: null,
    updateTime: null,
    enabledAgents: [],
    policyTiers: [],
    clientPins: {
      claudeCode: null,
      codex: null,
      databricksCli: null,
      ugTag: null,
      ugCommit: null,
    },
    tracing: {
      traceTableConfigured: false,
      rowFilterConfigured: false,
      traceViewDays: null,
      mlflowPluginTierEnabled: false,
      traceWritersCount: 0,
    },
    evalSuite: `envs/${target || 'prod'}/suites/own-work.yaml`,
    allowEvalLaunch: false,
    regressionJobId: null,
    codexJobId: null,
  };
}

function unconfiguredOverview(env: KitEnv): PartsOverviewResponse {
  return {
    catalog: env.catalog || '',
    target: env.target || 'prod',
    workspaceUrl: env.workspaceUrl || '',
    installedDigest: null,
    baseRelease: null,
    upgradeNote: UPGRADE_NOT_FINISHED_NOTE,
    models: {
      rows: [],
      principals: {},
      foundationModels: [],
      foundationModelsSource: 'manual',
      foundationModelsFallbackReason: null,
      upgradeNote: UPGRADE_NOT_FINISHED_NOTE,
    },
    mcp: {
      rows: [],
      systemAiFallbackReason: null,
      upgradeNote: UPGRADE_NOT_FINISHED_NOTE,
      whoCanUse: {
        sourceLabel: CONFIG_ACCESS_SOURCE_LABEL,
        modelServiceUsers: [],
        probeClientId: null,
        mcpGrantPolicies: [],
      },
    },
    skills: {
      rows: [],
      skillsGrantMissing: false,
      upgradeNote: UPGRADE_NOT_FINISHED_NOTE,
      whoCanUse: {
        sourceLabel: CONFIG_ACCESS_SOURCE_LABEL,
        stableReaders: [],
        betaReaders: [],
        probeClientId: null,
      },
    },
    harnesses: emptyHarnessesView(env.target || 'prod'),
  };
}

export function extractYamlServiceRouting(svcSpec: unknown): { destinations: string[]; fallbacks: string[] } {
  const spec = isObj(svcSpec) ? svcSpec : {};
  const cfg = isObj(spec.config) ? spec.config : {};
  const routing = isObj(cfg.routing) ? cfg.routing : {};
  const readDests = (node: unknown): string[] => {
    const arr = isObj(node) && Array.isArray(node.destinations) ? node.destinations : [];
    const out: string[] = [];
    for (const item of arr) {
      if (!isObj(item) || item.is_deleted === true) continue;
      const ppt = isObj(item.pay_per_token_config) ? strOrNull(item.pay_per_token_config.model) : null;
      const model = (ppt ?? strOrNull(item.name) ?? '').replace(/^models\//, '');
      if (model) out.push(model);
    }
    return out;
  };
  return {
    destinations: readDests(routing),
    fallbacks: readDests(routing.fallback),
  };
}

export function parseRepoModelServicesOverlay(
  overlayYamlText: string | null,
  envTarget: string
): Record<string, RepoServiceRouting> {
  const merged: Record<string, RepoServiceRouting> = {};
  for (const [name, base] of Object.entries(BASE_REPO_MODEL_SERVICES)) {
    merged[name] = {
      present: true,
      destinations: [...base.destinations],
      fallbacks: [...base.fallbacks],
      sourceFile: 'bundles/core/resources/model_services.yml',
    };
  }
  if (!overlayYamlText || !overlayYamlText.trim()) {
    return merged;
  }
  try {
    const doc = parsePlainKitYaml(overlayYamlText);
    const targets = isObj(doc.targets) ? doc.targets : {};
    const kitTarget = isObj(targets.kit) ? targets.kit : {};
    const targetRes = isObj(kitTarget.resources) ? kitTarget.resources : {};
    const topRes = isObj(doc.resources) ? doc.resources : {};
    const servicesMap: Json = {
      ...(isObj(topRes.model_services) ? topRes.model_services : {}),
      ...(isObj(targetRes.model_services) ? targetRes.model_services : {}),
    };
    const sourceFile = `bundles/core/resources/model_services_${envTarget}.yml`;
    for (const [svcName, svcSpec] of Object.entries(servicesMap)) {
      if (!SERVICE_SHORT_NAME_RE.test(svcName)) continue;
      const extracted = extractYamlServiceRouting(svcSpec);
      if (extracted.destinations.length > 0 || extracted.fallbacks.length > 0) {
        merged[svcName] = {
          present: true,
          destinations: extracted.destinations,
          fallbacks: extracted.fallbacks,
          sourceFile,
        };
      }
    }
  } catch {
    // Ignore malformed overlay text in read view; base routing stays intact.
  }
  return merged;
}

export function buildModelServiceRow(opts: {
  shortName: string;
  catalog: string;
  killedSet: ReadonlySet<string>;
  listedInHarnesses: string[];
  live: ServiceView | null;
  repo: RepoServiceRouting;
  liveReadFailed?: boolean;
}): PartModelServiceRow {
  const fqn = `${opts.catalog}.cap_gateway.${opts.shortName}`;
  const isBaseService = KIT_DEFAULT_MODEL_SERVICES.has(opts.shortName);
  const isAdminOnly = ADMIN_ONLY_MODEL_SERVICES.has(opts.shortName) || EVAL_ONLY_MODEL_SERVICES.has(opts.shortName);
  const killed = opts.killedSet.has(opts.shortName);
  const livePresent = opts.live !== null && opts.live.error === null;
  const serviceReadFailed = Boolean(opts.liveReadFailed) || (opts.live !== null && opts.live.error !== null);

  let hasDrift = false;
  let driftSummary: string | null = null;
  if (livePresent && opts.live && opts.repo.present) {
    const primaryMismatch = !strictEqual(opts.live.destinations, opts.repo.destinations);
    const fallbackMismatch = !strictEqual(opts.live.fallbacks, opts.repo.fallbacks);
    if (primaryMismatch || fallbackMismatch) {
      hasDrift = true;
      const parts: string[] = [];
      if (primaryMismatch) {
        parts.push(
          `live primary [${opts.live.destinations.join(', ') || 'none'}] != repo [${opts.repo.destinations.join(', ') || 'none'}]`
        );
      }
      if (fallbackMismatch) {
        parts.push(
          `live fallback [${opts.live.fallbacks.join(', ') || 'none'}] != repo [${opts.repo.fallbacks.join(', ') || 'none'}]`
        );
      }
      driftSummary = parts.join('; ');
    }
  }

  // CRITICAL (Co-Owner 03:31Z): Pricing and candidate comparison MUST use the LIVE UC destination when live is present!
  const pricingDestinationModel =
    livePresent && opts.live && opts.live.destinations.length > 0
      ? opts.live.destinations[0]
      : (opts.repo.destinations[0] ?? null);

  const healthStatus: PartModelServiceRow['healthStatus'] = killed
    ? 'killed'
    : livePresent && opts.repo.present
      ? 'live'
      : livePresent
        ? 'uc_only'
        : serviceReadFailed
          ? 'unknown'
          : 'config_only';

  return {
    shortName: opts.shortName,
    fqn,
    isBaseService,
    isAdminOnly,
    killed,
    listedInHarnesses: opts.listedInHarnesses,
    live: opts.live,
    pricingDestinationModel,
    repo: opts.repo,
    hasDrift,
    driftSummary,
    healthStatus,
  };
}

async function listPaginatedUcItems(
  spApiCall: ApiCall,
  path: string,
  baseQuery: Record<string, string>,
  arrayKeys: readonly string[],
  maxPages = 10
): Promise<Json[]> {
  const out: Json[] = [];
  let pageToken: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const query: Record<string, string> = {
      ...baseQuery,
      ...(pageToken ? { page_token: pageToken } : {}),
    };
    const resp = await spApiCall('GET', path, query);
    if (!isObj(resp)) break;
    for (const k of arrayKeys) {
      if (Array.isArray(resp[k])) {
        for (const entry of resp[k] as unknown[]) {
          if (isObj(entry)) out.push(entry);
        }
        break;
      }
    }
    const next = strOrNull(resp.next_page_token);
    if (!next) break;
    pageToken = next;
  }
  return out;
}

function isMissingOrUpgradePendingError(err: unknown): boolean {
  const kind = classifyDatabricksError(err);
  if (kind === 'not_found') return true;
  const msg = errorMessage(err);
  return /TABLE_OR_VIEW_NOT_FOUND|SCHEMA_DOES_NOT_EXIST|CATALOG_DOES_NOT_EXIST|PATH_NOT_FOUND|does not exist/i.test(
    msg
  );
}

async function readOptionalInputFileObo(
  runSql: SqlRunner,
  catalog: string,
  target: string,
  digest: string,
  relPath: string
): Promise<string | null> {
  const fullPath = `/Volumes/${catalog}/cap_ops/inputs/${target}/${digest}/${relPath}`;
  try {
    const rows = await runSql(
      `SELECT value FROM read_files('${fullPath}', format => 'text', wholeText => true) LIMIT 1`
    );
    const val = rows[0]?.[0];
    return typeof val === 'string' ? val : null;
  } catch (e) {
    if (isMissingOrUpgradePendingError(e)) return null;
    if (classifyDatabricksError(e) === 'permission_denied') {
      throw new PartsHttpError(
        `Permission denied reading ${relPath} from ${catalog}.cap_ops.inputs`,
        403,
        `Ask a workspace admin to verify your READ_VOLUME grant on ${catalog}.cap_ops.inputs.`
      );
    }
    return null;
  }
}

export function parseTaskTomlCoversMetadata(tomlText: string): {
  coversSkills: string[];
  coversMcpServers: string[];
  coversHarnesses: string[];
} {
  const out = {
    coversSkills: [] as string[],
    coversMcpServers: [] as string[],
    coversHarnesses: [] as string[],
  };
  let inMetadata = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const headerMatch = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (headerMatch) {
      inMetadata = headerMatch[1].trim() === 'metadata';
      continue;
    }
    if (!inMetadata) continue;
    const kvMatch = /^(covers_skills|covers_mcp_servers|covers_harnesses)\s*=\s*(\[[^\]]*\])\s*(?:#.*)?$/.exec(line);
    if (!kvMatch) continue;
    const key = kvMatch[1];
    try {
      const parsed: unknown = JSON.parse(kvMatch[2]);
      if (!Array.isArray(parsed)) continue;
      const vals = parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0 && !x.includes('${'));
      if (key === 'covers_skills') out.coversSkills = vals;
      else if (key === 'covers_mcp_servers') out.coversMcpServers = vals;
      else if (key === 'covers_harnesses') out.coversHarnesses = vals;
    } catch {
      // Ignore malformed non-JSON array syntax.
    }
  }
  return out;
}

function parseJsonStringArrayCell(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function summarizeSnapshotPart(opts: {
  partKind: RollbackPartKind;
  partName: string | null;
  targetKitDoc: Json | null;
  targetCfgDoc: Json | null;
  targetClientDoc: Json | null;
  targetKsDoc: Json | null;
  targetOverlayMap: Record<string, RepoServiceRouting>;
  currentKitDoc: Json | null;
  currentCfgDoc: Json | null;
  currentClientDoc: Json | null;
  currentKsDoc: Json | null;
  currentOverlayMap: Record<string, RepoServiceRouting>;
}): { summary: string; differsFromCurrent: boolean; rawScanText: string } {
  const { partKind, partName } = opts;
  if (partKind === 'model_service' && partName) {
    const tgtRoute = opts.targetOverlayMap[partName] ?? null;
    const curRoute = opts.currentOverlayMap[partName] ?? null;
    const tgtPrimary = tgtRoute?.destinations[0] ?? 'absent';
    const tgtFallback = tgtRoute?.fallbacks[0] ? ` (fallback ${tgtRoute.fallbacks[0]})` : '';
    const differs = !strictEqual(tgtRoute, curRoute);
    return {
      summary: `${partName}: ${tgtPrimary}${tgtFallback}`,
      differsFromCurrent: differs,
      rawScanText: JSON.stringify({ tgtRoute }),
    };
  }
  if (partKind === 'mcp_servers') {
    const extractMcps = (doc: Json | null) => {
      if (!doc) return [];
      const raw = doc.mcp_servers;
      return isObj(raw) ? strArray(raw.names) : strArray(raw);
    };
    const tgt = extractMcps(opts.targetCfgDoc);
    const cur = extractMcps(opts.currentCfgDoc);
    return {
      summary: tgt.length > 0 ? `${tgt.length} MCP server(s): ${tgt.join(', ')}` : '0 MCP servers',
      differsFromCurrent: !strictEqual(tgt, cur),
      rawScanText: JSON.stringify(tgt),
    };
  }
  if (partKind === 'skills') {
    const extractSkills = (doc: Json | null) => {
      if (!doc) return [];
      const raw = doc.skills;
      const all = isObj(raw) ? strArray(raw.names) : strArray(raw);
      return partName ? all.filter((f) => f.includes(`.${partName}-v`)) : all;
    };
    const tgt = extractSkills(opts.targetCfgDoc);
    const cur = extractSkills(opts.currentCfgDoc);
    return {
      summary: tgt.length > 0 ? `${tgt.length} skill ref(s): ${tgt.join(', ')}` : '0 skill refs',
      differsFromCurrent: !strictEqual(tgt, cur),
      rawScanText: JSON.stringify(tgt),
    };
  }
  if (partKind === 'coding_agent_config') {
    const pick = (doc: Json | null) =>
      doc
        ? {
            default_agent: doc.default_agent ?? null,
            enabled_agents: doc.enabled_agents ?? [],
            smart_defaults: doc.smart_defaults ?? null,
          }
        : null;
    const tgt = pick(opts.targetCfgDoc);
    const cur = pick(opts.currentCfgDoc);
    const agentsCount = Array.isArray(tgt?.enabled_agents) ? tgt.enabled_agents.length : 0;
    return {
      summary: `default_agent=${strOrNull(tgt?.default_agent) ?? 'none'}, ${agentsCount} enabled agent(s)`,
      differsFromCurrent: !strictEqual(tgt, cur),
      rawScanText: JSON.stringify(tgt),
    };
  }
  if (partKind === 'client_pins') {
    const tgt = opts.targetClientDoc;
    const cur = opts.currentClientDoc;
    const claude = isObj(tgt) ? strOrNull(tgt.claude_code_version) : null;
    const codex = isObj(tgt) ? strOrNull(tgt.codex_version) : null;
    return {
      summary: `claude=${claude ?? 'n/a'}, codex=${codex ?? 'n/a'}`,
      differsFromCurrent: !strictEqual(tgt, cur),
      rawScanText: JSON.stringify(tgt),
    };
  }
  // kill_switch
  const tgtKilled = isObj(opts.targetKsDoc) ? strArray(opts.targetKsDoc.killed_model_services) : [];
  const curKilled = isObj(opts.currentKsDoc) ? strArray(opts.currentKsDoc.killed_model_services) : [];
  return {
    summary: tgtKilled.length > 0 ? `killed: ${tgtKilled.join(', ')}` : '0 killed services',
    differsFromCurrent: !strictEqual(tgtKilled, curKilled),
    rawScanText: JSON.stringify(tgtKilled),
  };
}

export interface PartsRoutesDeps {
  apiCall?: ApiCall;
  spApiCall?: ApiCall;
  runSql?: SqlRunner;
  processEnv?: NodeJS.ProcessEnv;
}

export function registerPartsRoutes(
  app: Application,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  deps: PartsRoutesDeps = {}
): void {
  const ready =
    PLAIN_CATALOG_RE.test(env.catalog) &&
    ENV_NAME_RE.test(env.target) &&
    env.kitFolder.startsWith('/') &&
    env.warehouse.trim().length > 0;

  const apiCallImpl: ApiCall = deps.apiCall ?? databricksRequest;
  const spApiCallImpl: ApiCall = deps.spApiCall ?? databricksRequest;
  const runSqlImpl: SqlRunner =
    deps.runSql ?? ((statement, params = {}) => runSqlStatement(env.warehouse, statement, params, apiCallImpl));

  const requireSignedInCallerObo = async (): Promise<string> => {
    let rows: string[][];
    try {
      rows = await runSqlImpl('SELECT current_user()');
    } catch (e) {
      if (classifyDatabricksError(e) === 'permission_denied') {
        throw new PartsHttpError(
          errorMessage(e),
          403,
          nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder })
        );
      }
      throw e;
    }
    const who = text(rows[0]?.[0]).trim();
    if (!who) {
      throw new PartsHttpError(
        "your user identity couldn't be read: sign in again",
        401,
        'Sign out and sign back into Databricks, then reload the page.'
      );
    }
    return who;
  };

  const handleRoute = async (res: Response, fn: () => Promise<unknown>) => {
    try {
      const payload = await fn();
      res.status(200).json(payload);
    } catch (e) {
      if (e instanceof PartsHttpError) {
        res.status(e.status).json({
          error: e.message,
          ...(e.nextAction ? { nextAction: e.nextAction } : {}),
        });
        return;
      }
      if (classifyDatabricksError(e) === 'permission_denied') {
        res.status(403).json({
          error: errorMessage(e),
          nextAction: nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder }),
        });
        return;
      }
      res.status(502).json({ error: errorMessage(e) });
    }
  };

  // ---- Route 1: GET /api/cc/parts ----
  app.get('/api/cc/parts', (req: Request, res: Response) =>
    handleRoute(res, async (): Promise<PartsOverviewResponse> => {
      if (!ready) {
        return unconfiguredOverview(env);
      }

      // 1. Strict OBO gate + OBO reads of applied inputs, coding-agent-configs, and evals bundle state.
      const oboState = await asUser(req, async () => {
        await requireSignedInCallerObo();
        const recRes = await readInstallRecord(apiCallImpl, env.kitFolder, env.catalog);
        if (!recRes.ok && recRes.kind === 'permission_denied') {
          throw new PartsHttpError(recRes.error, 403, recRes.nextAction);
        }
        const record = recRes.ok ? recRes.record : null;
        const baseRelease = record && SHA256_RE.test(record.release) ? record.release : null;
        const installedDigest =
          record && record.inputsDigest && SHA256_RE.test(record.inputsDigest) ? record.inputsDigest : null;

        let kitDoc: Json | null = null;
        let killSwitchDoc: Json | null = null;
        let appliedCfgDoc: Json | null = null;
        let clientDoc: Json | null = null;
        let overlayYamlText: string | null = null;
        const repoSkills = new Map<string, { skillName: string; version: string; description: string | null }>();

        if (installedDigest) {
          const [kitRaw, ksRaw, cfgRaw, clientRaw, overlayRaw] = await Promise.all([
            readOptionalInputFileObo(
              runSqlImpl,
              env.catalog,
              env.target,
              installedDigest,
              `config/${env.target}/kit.yaml`
            ),
            readOptionalInputFileObo(
              runSqlImpl,
              env.catalog,
              env.target,
              installedDigest,
              `config/${env.target}/kill-switch.json`
            ),
            readOptionalInputFileObo(
              runSqlImpl,
              env.catalog,
              env.target,
              installedDigest,
              `config/${env.target}/coding-agent-config.json`
            ),
            readOptionalInputFileObo(
              runSqlImpl,
              env.catalog,
              env.target,
              installedDigest,
              `config/${env.target}/client.json`
            ),
            readOptionalInputFileObo(
              runSqlImpl,
              env.catalog,
              env.target,
              installedDigest,
              `bundles/core/resources/model_services_${env.target}.yml`
            ),
          ]);
          if (kitRaw) {
            try {
              kitDoc = parsePlainKitYaml(kitRaw);
            } catch {
              kitDoc = null;
            }
          }
          if (ksRaw) {
            try {
              const p = parseJsonStrict(ksRaw, 'kill-switch.json');
              if (isObj(p)) killSwitchDoc = p;
            } catch {
              killSwitchDoc = null;
            }
          }
          if (cfgRaw) {
            try {
              const p = parseJsonStrict(cfgRaw, 'coding-agent-config.json');
              if (isObj(p)) appliedCfgDoc = p;
            } catch {
              appliedCfgDoc = null;
            }
          }
          if (clientRaw) {
            try {
              const p = parseJsonStrict(clientRaw, 'client.json');
              if (isObj(p)) clientDoc = p;
            } catch {
              clientDoc = null;
            }
          }
          overlayYamlText = overlayRaw;

          // Optional applied skills/<name>/v<N>/<name>/SKILL.md discovery
          const skillsGlob = `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${installedDigest}/${APPLIED_SKILLS_GLOB_SUFFIX}`;
          try {
            const skillRows = await runSqlImpl(
              `SELECT _metadata.file_path, value FROM read_files('${skillsGlob}', format => 'text', wholeText => true) LIMIT 200`
            );
            for (const row of skillRows) {
              const filePath = text(row[0]);
              const body = text(row[1]);
              const parsed = parseAppliedSkillPath(filePath);
              if (parsed) {
                const descMatch = /^description:\s*(.+)$/m.exec(body);
                repoSkills.set(`${parsed.skillName}:${parsed.version}`, {
                  skillName: parsed.skillName,
                  version: parsed.version,
                  description: descMatch ? descMatch[1].trim().replace(/^["']|["']$/g, '') : null,
                });
              }
            }
          } catch {
            // Normal on fresh install with 0 custom skills.
          }
        }

        // Best-effort live coding-agent-configs and cap-evals bundle state via OBO (ai-gateway + workspace scopes).
        // system.ai model-services listing runs strictly AFTER this OBO gate via App SP (`spApiCallImpl`),
        // because Databricks Apps user tokens cannot request the `unity-catalog` scope.
        const [liveGatewayCfgRaw, evalBundleIds] = await Promise.all([
          apiCallImpl('GET', '/api/ai-gateway/v2/coding-agent-configs').catch(() => null),
          (async (): Promise<Record<string, string>> => {
            const stateDir = `${env.kitFolder}/.bundle/cap-evals/${env.target}/state`;
            try {
              const [depExp, metaExp, resExp] = await Promise.all([
                apiCallImpl('GET', '/api/2.0/workspace/export', {
                  path: `${stateDir}/deployment.json`,
                  format: 'SOURCE',
                }),
                apiCallImpl('GET', '/api/2.0/workspace/export', {
                  path: `${stateDir}/metadata.json`,
                  format: 'SOURCE',
                }),
                apiCallImpl('GET', '/api/2.0/workspace/export', {
                  path: `${stateDir}/resources.json`,
                  format: 'SOURCE',
                }).catch(() => null),
              ]);
              const summary = summarizeBundle(
                'cap-evals',
                decodeExport(depExp),
                decodeExport(metaExp),
                resExp ? decodeExport(resExp) : null
              );
              return summary.ids;
            } catch {
              return {};
            }
          })(),
        ]);

        return {
          baseRelease,
          installedDigest,
          kitDoc,
          killSwitchDoc,
          appliedCfgDoc,
          clientDoc,
          overlayYamlText,
          repoSkills,
          liveGatewayCfgRaw,
          evalBundleIds,
        };
      });

      // 2. SP reads (executed ONLY AFTER OBO gate above succeeded!)
      const foundationList = await listSystemAiFoundationModels(spApiCallImpl);
      const repoRoutingMap = parseRepoModelServicesOverlay(oboState.overlayYamlText, env.target);

      let liveServicesMap = new Map<string, ServiceView>();
      let principals: Record<string, string> = {};
      let modelsUpgradeNote: string | null = null;
      let modelsReadFailed = false;

      try {
        const listRaw = await spApiCallImpl('GET', '/api/2.1/unity-catalog/model-services', { max_results: '1000' });
        const fqNames = kitServiceNames(listRaw, env.catalog);
        const fetched = await Promise.all(
          fqNames.map(async (fqName) => {
            try {
              const [svc, perms] = await Promise.all([
                spApiCallImpl('GET', `/api/2.1/unity-catalog/model-services/${fqName}`),
                spApiCallImpl('GET', `/api/2.1/unity-catalog/effective-permissions/model_service/${fqName}`),
              ]);
              return summarizeService(fqName, svc, perms);
            } catch (e) {
              return { ...summarizeService(fqName, null, null), error: errorMessage(e) };
            }
          })
        );
        liveServicesMap = new Map(
          fetched.map((s) => {
            const short = s.name.split('.').pop() ?? s.name;
            return [short, s];
          })
        );
        const scimRaw = await spApiCallImpl('GET', '/api/2.0/preview/scim/v2/ServicePrincipals', {
          filter: 'displayName sw "cap-"',
          attributes: 'displayName,applicationId',
          count: '100',
        }).catch(() => null);
        principals = servicePrincipalNames(scimRaw);
      } catch (e) {
        modelsReadFailed = true;
        if (classifyDatabricksError(e) === 'permission_denied' || isMissingOrUpgradePendingError(e)) {
          modelsUpgradeNote = UPGRADE_NOT_FINISHED_NOTE;
        } else {
          modelsUpgradeNote = `Could not read live Unity Catalog model services: ${errorMessage(e)}`;
        }
      }

      // Live system.ai foundation models picker (fetched via caller OBO identity above; never uses SP)
      const { foundationModels, foundationModelsSource, foundationModelsFallbackReason } = foundationList;

      // Extract active coding-agent config (prefer live AI Gateway response, fallback to applied coding-agent-config.json)
      const liveCfgList = isObj(oboState.liveGatewayCfgRaw) ? oboState.liveGatewayCfgRaw.coding_agent_configs : null;
      const activeCfg: Json | null =
        Array.isArray(liveCfgList) && isObj(liveCfgList[0]) ? liveCfgList[0] : oboState.appliedCfgDoc;

      const killedSet = new Set<string>(
        oboState.killSwitchDoc ? strArray(oboState.killSwitchDoc.killed_model_services) : []
      );
      const tfSection = oboState.kitDoc && isObj(oboState.kitDoc.terraform) ? oboState.kitDoc.terraform : {};
      const extraServices = strArray(tfSection.extra_model_services);

      const harnessMembershipByShort = new Map<string, string[]>();
      const enabledAgentsRaw = activeCfg && Array.isArray(activeCfg.enabled_agents) ? activeCfg.enabled_agents : [];
      const enabledAgents: PartHarnessAgentSummary[] = [];
      const defaultAgentName = activeCfg ? strOrNull(activeCfg.default_agent) : null;

      for (const item of enabledAgentsRaw) {
        if (!isObj(item) || typeof item.agent !== 'string') continue;
        const agentName = item.agent;
        const cfg = isObj(item.config) ? item.config : {};
        const modelsObj = isObj(cfg.models) ? cfg.models : {};
        const modelServices = strArray(modelsObj.model_services);
        for (const fq of modelServices) {
          const short = fq.split('.').pop() ?? fq;
          const list = harnessMembershipByShort.get(short) ?? [];
          if (!list.includes(agentName)) list.push(agentName);
          harnessMembershipByShort.set(short, list);
        }
        const defaultModels: Record<string, string> = {};
        if (isObj(cfg.default_models)) {
          for (const [k, v] of Object.entries(cfg.default_models)) {
            if (typeof v === 'string') defaultModels[k] = v;
          }
        }
        const smartRouting = isObj(cfg.smart_routing)
          ? typeof cfg.smart_routing.enabled === 'boolean'
            ? cfg.smart_routing.enabled
            : null
          : null;
        const tracingCfg = isObj(cfg.tracing)
          ? typeof cfg.tracing.enabled === 'boolean'
            ? cfg.tracing.enabled
            : null
          : null;
        const headersObj = isObj(cfg.http_headers) ? cfg.http_headers : {};
        enabledAgents.push({
          agent: agentName,
          isDefault: defaultAgentName === agentName,
          modelServices,
          defaultModels,
          smartRoutingEnabled: smartRouting,
          tracingEnabled: tracingCfg,
          httpHeaderKeys: Object.keys(headersObj).sort(),
          hasNativeSettings: Boolean(cfg.settings_json || cfg.config_toml || cfg.native_settings),
        });
      }

      const allServiceShortNames = Array.from(
        new Set<string>([...Object.keys(repoRoutingMap), ...extraServices, ...liveServicesMap.keys()])
      ).sort((a, b) => {
        const order = ['coding_default', 'coding_fast', 'coding_codex', 'cap_assistant'];
        const ia = order.indexOf(a);
        const ib = order.indexOf(b);
        if (ia !== -1 || ib !== -1) {
          return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        }
        return a.localeCompare(b);
      });

      const modelRows: PartModelServiceRow[] = allServiceShortNames.map((shortName) =>
        buildModelServiceRow({
          shortName,
          catalog: env.catalog,
          killedSet,
          listedInHarnesses: harnessMembershipByShort.get(shortName) ?? [],
          live: liveServicesMap.get(shortName) ?? null,
          repo: repoRoutingMap[shortName] ?? {
            present: false,
            destinations: [],
            fallbacks: [],
            sourceFile: null,
          },
          liveReadFailed: modelsReadFailed,
        })
      );

      // Tab 2: Tools (MCP) via SP GET /api/2.1/unity-catalog/mcp-services
      const configuredMcps = activeCfg
        ? isObj(activeCfg.mcp_servers)
          ? strArray(activeCfg.mcp_servers.names)
          : strArray(activeCfg.mcp_servers)
        : [];
      const configuredMcpSet = new Set(configuredMcps);
      const liveMcpMap = new Map<string, Json>();
      let mcpUpgradeNote: string | null = null;
      let mcpSystemAiFallbackReason: string | null = null;
      let mcpReadFailed = false;
      let mcpSystemAiReadFailed = false;

      try {
        const ucMcps = await listPaginatedUcItems(
          spApiCallImpl,
          '/api/2.1/unity-catalog/mcp-services',
          { max_results: '100' },
          ['mcp_services', 'services']
        );
        for (const entry of ucMcps) {
          const fullName =
            strOrNull(entry.full_name) ??
            ([strOrNull(entry.catalog_name), strOrNull(entry.schema_name), strOrNull(entry.name)]
              .filter(Boolean)
              .join('.') ||
              strOrNull(entry.name));
          if (!fullName) continue;
          if (fullName.startsWith(`${env.catalog}.`) || configuredMcpSet.has(fullName)) {
            liveMcpMap.set(fullName, entry);
          }
        }
      } catch (e) {
        mcpReadFailed = true;
        if (classifyDatabricksError(e) === 'permission_denied' || isMissingOrUpgradePendingError(e)) {
          mcpUpgradeNote = UPGRADE_NOT_FINISHED_NOTE;
        } else {
          mcpUpgradeNote = `Could not list Unity Catalog MCP services: ${errorMessage(e)}`;
        }
      }

      if (configuredMcps.some((m) => m.startsWith('system.ai.'))) {
        try {
          const sysMcps = await listPaginatedUcItems(
            spApiCallImpl,
            '/api/2.1/unity-catalog/mcp-services',
            { catalog_name: 'system', schema_name: 'ai', max_results: '100' },
            ['mcp_services', 'services'],
            2
          );
          for (const entry of sysMcps) {
            const fullName =
              strOrNull(entry.full_name) ?? (strOrNull(entry.name) ? `system.ai.${strOrNull(entry.name)}` : null);
            if (fullName) liveMcpMap.set(fullName, entry);
          }
          if (sysMcps.length === 0) {
            mcpSystemAiFallbackReason =
              'system.ai MCP listing returned 0 entries; configured system.ai.* MCP services are shown by typed FQN.';
          }
        } catch {
          mcpSystemAiReadFailed = true;
          mcpSystemAiFallbackReason =
            'system.ai MCP listing is unavailable (403); configured system.ai.* MCP services are shown by typed FQN.';
        }
      }

      const allMcpFqns = Array.from(new Set([...configuredMcps, ...liveMcpMap.keys()])).sort();
      const mcpRows: PartMcpRow[] = allMcpFqns.map((fqn) => {
        const liveObj = liveMcpMap.get(fqn) ?? null;
        const inCfg = configuredMcpSet.has(fqn);
        const inUc = liveObj !== null;
        const isSystemAi = fqn.startsWith('system.ai.');
        const fqnReadFailed = mcpReadFailed || (isSystemAi && mcpSystemAiReadFailed);
        const status: PartMcpRow['status'] =
          inCfg && inUc ? 'live' : inUc ? 'uc_only' : fqnReadFailed ? 'unknown' : 'config_only';
        const shortName = fqn.split('.').pop() ?? fqn;
        const isExternalConnector = /^https?:\/\//i.test(fqn) || !fqn.includes('.');
        const cfgNode = liveObj && isObj(liveObj.config) ? liveObj.config : {};
        const sourceConnection = strOrNull(liveObj?.connection_name) ?? strOrNull(cfgNode.connection_name) ?? null;
        const includeToolSelectors = strArray(cfgNode.include_tools ?? liveObj?.include_tools);
        return {
          fqn,
          shortName,
          status,
          owner: strOrNull(liveObj?.effective_owner ?? liveObj?.owner),
          updateTime: strOrNull(liveObj?.update_time ?? liveObj?.updated_at),
          sourceConnection,
          includeToolSelectors,
          isSystemAi,
          isExternalConnector,
          mdmNote: isExternalConnector
            ? 'External MCP connector URL/name: requires managed client profile / MDM approval for developer machines.'
            : null,
        };
      });

      // Tab 3: Skills via SP GET /api/2.1/unity-catalog/skills on cap_skills_stable & cap_skills_beta
      const configuredSkillFqns = activeCfg
        ? isObj(activeCfg.skills)
          ? strArray(activeCfg.skills.names)
          : strArray(activeCfg.skills)
        : [];
      const configuredSkillSet = new Set(configuredSkillFqns);

      let skillsGrantMissing = false;
      let skillsUpgradeNote: string | null = null;
      const failedSkillSchemas = new Set<string>();
      const liveSkillMap = new Map<string, { channel: 'stable' | 'beta'; obj: Json }>();

      for (const [schemaName, channel] of [
        ['cap_skills_stable', 'stable'],
        ['cap_skills_beta', 'beta'],
      ] as const) {
        try {
          const items = await listPaginatedUcItems(
            spApiCallImpl,
            '/api/2.1/unity-catalog/skills',
            { parent: `schemas/${env.catalog}.${schemaName}`, page_size: '200' },
            ['skills'],
            5
          );
          for (const item of items) {
            const rawName = strOrNull(item.name);
            const normalizedName = rawName
              ? rawName.startsWith('skills/')
                ? rawName.slice('skills/'.length)
                : rawName.split('.').length === 3
                  ? rawName
                  : `${env.catalog}.${schemaName}.${rawName}`
              : null;
            const fullName = strOrNull(item.full_name) ?? normalizedName;
            if (fullName) {
              liveSkillMap.set(fullName, { channel, obj: item });
            }
          }
        } catch (e) {
          failedSkillSchemas.add(schemaName);
          if (classifyDatabricksError(e) === 'permission_denied' || isMissingOrUpgradePendingError(e)) {
            skillsGrantMissing = true;
            skillsUpgradeNote = UPGRADE_NOT_FINISHED_NOTE;
          } else {
            skillsUpgradeNote = `Could not read ${env.catalog}.${schemaName}: ${errorMessage(e)}`;
          }
        }
      }

      const skillKeySet = new Set<string>([...configuredSkillFqns, ...liveSkillMap.keys()]);
      for (const repoEntry of oboState.repoSkills.values()) {
        const stableFqn = `${env.catalog}.cap_skills_stable.${repoEntry.skillName}-${repoEntry.version}`;
        const betaFqn = `${env.catalog}.cap_skills_beta.${repoEntry.skillName}-${repoEntry.version}`;
        if (!skillKeySet.has(stableFqn) && !skillKeySet.has(betaFqn)) {
          skillKeySet.add(stableFqn);
        }
      }

      const skillRows: PartSkillRow[] = Array.from(skillKeySet)
        .sort()
        .map((fqn) => {
          const m = SKILL_FQN_RE.exec(fqn);
          const skillName = m ? m[3] : (fqn.split('.').pop() ?? fqn);
          const version = m ? m[4] : null;
          const schemaPart = m ? m[2] : '';
          const liveHit = liveSkillMap.get(fqn) ?? null;
          const repoHit = version ? (oboState.repoSkills.get(`${skillName}:${version}`) ?? null) : null;
          const inConfig = configuredSkillSet.has(fqn);
          const inRepoOverlay = repoHit !== null;
          const livePresent = liveHit !== null;
          const finalizeTime = strOrNull(liveHit?.obj.finalize_time ?? liveHit?.obj.finalized_at);
          const channel: PartSkillRow['channel'] = liveHit
            ? liveHit.channel
            : schemaPart === 'cap_skills_beta'
              ? 'beta'
              : inRepoOverlay && !inConfig
                ? 'repo_only'
                : 'stable';

          const schemaReadFailed = schemaPart ? failedSkillSchemas.has(schemaPart) : failedSkillSchemas.size > 0;
          let driftStatus: PartSkillRow['driftStatus'];
          if (!livePresent) {
            if (schemaReadFailed) {
              driftStatus = 'unknown';
            } else {
              driftStatus = 'unpublished_in_uc';
            }
          } else if (!finalizeTime) {
            driftStatus = 'unfinalized_in_uc';
          } else if (!inRepoOverlay && !inConfig) {
            driftStatus = 'uc_only';
          } else {
            driftStatus = 'in_sync';
          }

          return {
            skillName,
            version,
            channel,
            fqn,
            inConfig,
            inRepoOverlay,
            livePresent,
            finalizeTime,
            owner: strOrNull(liveHit?.obj.effective_owner ?? liveHit?.obj.owner),
            description: strOrNull(liveHit?.obj.description ?? liveHit?.obj.comment) ?? repoHit?.description ?? null,
            driftStatus,
          };
        });

      // Config-derived who-can-use for Tools (MCP) and Skills (strictly from kit.yaml; ZERO new SP API calls!)
      const grantPoliciesObj = isObj(tfSection.grant_policies) ? tfSection.grant_policies : {};
      const modelServiceUsers = strArray(tfSection.model_service_users);
      const probeClientId = oboState.kitDoc ? strOrNull(oboState.kitDoc.probe_client_id) : null;
      const betaSkillUsersOverride = Array.isArray(tfSection.beta_skill_users)
        ? strArray(tfSection.beta_skill_users)
        : null;
      const dedupPrincipals = (items: Array<string | null | undefined>) =>
        Array.from(new Set(items.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)));

      const mcpGrantPolicies: PartMcpGrantPolicySummary[] = [];
      for (const [policyName, rawPolicy] of Object.entries(grantPoliciesObj).sort(([a], [b]) => a.localeCompare(b))) {
        if (!isObj(rawPolicy)) continue;
        if (strOrNull(rawPolicy.for_securable_type) !== 'MCP_SERVICE') continue;
        mcpGrantPolicies.push({
          name: policyName,
          schema: strOrNull(rawPolicy.schema) ?? '',
          principals: strArray(rawPolicy.to_principals),
          whenCondition: strOrNull(rawPolicy.when_condition),
        });
      }

      const mcpWhoCanUse: PartMcpConfigAccess = {
        sourceLabel: CONFIG_ACCESS_SOURCE_LABEL,
        modelServiceUsers: dedupPrincipals(modelServiceUsers),
        probeClientId,
        mcpGrantPolicies,
      };
      const skillsWhoCanUse: PartSkillsConfigAccess = {
        sourceLabel: CONFIG_ACCESS_SOURCE_LABEL,
        stableReaders: dedupPrincipals([...modelServiceUsers, probeClientId]),
        betaReaders: dedupPrincipals([...(betaSkillUsersOverride ?? modelServiceUsers), probeClientId]),
        probeClientId,
      };

      // Tab 4: Harnesses & policy
      const policyTiers = Object.keys(grantPoliciesObj).sort();
      const bundlesObj = oboState.kitDoc && isObj(oboState.kitDoc.bundles) ? oboState.kitDoc.bundles : {};
      const evalsBundleVars = isObj(bundlesObj.evals) ? bundlesObj.evals : {};
      const evalSuite = strOrNull(evalsBundleVars.eval_suite) ?? `envs/${env.target}/suites/own-work.yaml`;
      const allowEvalLaunch = isEvalLaunchAllowed(deps.processEnv);

      const clientPinsObj = oboState.clientDoc ?? {};
      const clientPolicyTiers = strArray(clientPinsObj.policy_tiers);
      const traceWritersCount = strArray(tfSection.trace_writers).length;
      const mlflowPluginTierEnabled = clientPolicyTiers.includes('tracing') || traceWritersCount > 0;
      const traceViewDaysRaw = tfSection.trace_view_days;
      const traceViewDays =
        typeof traceViewDaysRaw === 'number' && Number.isFinite(traceViewDaysRaw) ? traceViewDaysRaw : null;
      // Missing or unreadable inputs give no evidence about gateway transcript availability.
      const traceTable = strOrNull(tfSection.trace_table);
      const traceTableUnavailable = traceTable === 'unavailable';

      const harnessesView: PartHarnessesView = {
        defaultAgent: defaultAgentName,
        specVersion: activeCfg ? strOrNull(activeCfg.spec_version) : null,
        updateTime: activeCfg ? strOrNull(activeCfg.update_time) : null,
        enabledAgents,
        policyTiers,
        clientPins: {
          claudeCode: strOrNull(clientPinsObj.claude_code_version ?? clientPinsObj.claudeCodeVersion),
          codex: strOrNull(clientPinsObj.codex_version ?? clientPinsObj.codexVersion),
          databricksCli: strOrNull(clientPinsObj.databricks_cli_version ?? clientPinsObj.databricksCliVersion),
          ugTag: strOrNull(clientPinsObj.ug_tag ?? clientPinsObj.ugTag),
          ugCommit: strOrNull(clientPinsObj.ug_commit ?? clientPinsObj.ugCommit),
        },
        tracing: {
          traceTableConfigured: Boolean(traceTable) && !traceTableUnavailable,
          ...(traceTableUnavailable && { traceTableUnavailable }),
          rowFilterConfigured: Boolean(strOrNull(tfSection.trace_row_filter_function)),
          traceViewDays,
          mlflowPluginTierEnabled,
          traceWritersCount,
        },
        evalSuite,
        allowEvalLaunch,
        regressionJobId: strOrNull(oboState.evalBundleIds['jobs.cap_harbor_regression']),
        codexJobId: strOrNull(oboState.evalBundleIds['jobs.cap_harbor_codex']),
      };

      return {
        catalog: env.catalog,
        target: env.target,
        workspaceUrl: env.workspaceUrl,
        installedDigest: oboState.installedDigest,
        baseRelease: oboState.baseRelease,
        upgradeNote: null,
        models: {
          rows: modelRows,
          principals,
          foundationModels,
          foundationModelsSource,
          foundationModelsFallbackReason,
          upgradeNote: modelsUpgradeNote,
        },
        mcp: {
          rows: mcpRows,
          systemAiFallbackReason: mcpSystemAiFallbackReason,
          upgradeNote: mcpUpgradeNote,
          whoCanUse: mcpWhoCanUse,
        },
        skills: {
          rows: skillRows,
          skillsGrantMissing,
          upgradeNote: skillsUpgradeNote,
          whoCanUse: skillsWhoCanUse,
        },
        harnesses: harnessesView,
      };
    })
  );

  // ---- Route 2: GET /api/cc/parts/history ----
  app.get('/api/cc/parts/history', (req: Request, res: Response) =>
    handleRoute(res, async (): Promise<PartsHistoryResponse> => {
      const rawKind = typeof req.query.partKind === 'string' ? req.query.partKind.trim() : '';
      const rawName = typeof req.query.partName === 'string' ? req.query.partName.trim() : '';
      if (!rawKind || hasPathMeta(rawKind) || !ROLLBACK_KIND_SET.has(rawKind)) {
        throw new PartsHttpError(
          `Unsupported or invalid partKind ${JSON.stringify(rawKind || '(empty)')}`,
          400,
          `Specify one of: ${ROLLBACK_PART_KINDS.join(', ')}.`
        );
      }
      const partKind = rawKind as RollbackPartKind;
      if (rawName && hasPathMeta(rawName)) {
        throw new PartsHttpError('partName contains forbidden path characters', 400);
      }
      if (partKind === 'model_service') {
        if (!rawName || !SERVICE_SHORT_NAME_RE.test(rawName)) {
          throw new PartsHttpError("Valid partName is required for partKind='model_service'", 400);
        }
      } else if (partKind === 'skills' && rawName && !SKILL_NAME_RE.test(rawName)) {
        throw new PartsHttpError("Invalid skill partName for partKind='skills'", 400);
      } else if (partKind !== 'skills' && rawName) {
        throw new PartsHttpError(`partName must not be set for partKind=${JSON.stringify(partKind)}`, 400);
      }
      const partName = rawName || null;

      if (!ready) {
        return {
          partKind,
          partName,
          currentDigest: null,
          entries: [],
          upgradeNote: UPGRADE_NOT_FINISHED_NOTE,
        };
      }

      return asUser(req, async (): Promise<PartsHistoryResponse> => {
        await requireSignedInCallerObo();
        const recRes = await readInstallRecord(apiCallImpl, env.kitFolder, env.catalog);
        if (!recRes.ok && recRes.kind === 'permission_denied') {
          throw new PartsHttpError(recRes.error, 403, recRes.nextAction);
        }
        const currentDigest =
          recRes.ok && recRes.record?.inputsDigest && SHA256_RE.test(recRes.record.inputsDigest)
            ? recRes.record.inputsDigest
            : null;

        const approvalsTable = `${env.catalog}.cap_obs.change_approvals_v1`;
        let approvalRows: string[][] = [];
        let historyRows: string[][] = [];
        try {
          [approvalRows, historyRows] = await Promise.all([
            runSqlImpl(
              'SELECT change_id, base_inputs, tree_release, tree_inputs, note, ' +
                'CAST(_metadata.row_commit_version AS STRING) AS commit_version ' +
                'FROM IDENTIFIER(:tbl) WHERE env = :env ' +
                'ORDER BY _metadata.row_commit_version DESC LIMIT 25',
              { tbl: approvalsTable, env: env.target }
            ),
            runSqlImpl('DESCRIBE HISTORY IDENTIFIER(:tbl) LIMIT 100', { tbl: approvalsTable }).catch(
              () => [] as string[][]
            ),
          ]);
        } catch (e) {
          if (isMissingOrUpgradePendingError(e)) {
            return {
              partKind,
              partName,
              currentDigest,
              entries: [],
              upgradeNote: UPGRADE_NOT_FINISHED_NOTE,
            };
          }
          throw e;
        }

        if (approvalRows.length === 0) {
          return {
            partKind,
            partName,
            currentDigest,
            entries: [],
            upgradeNote: null,
          };
        }

        const commitAuthors = new Map<string, { at: string | null; by: string | null }>();
        for (const h of historyRows) {
          const ver = text(h[0]).trim();
          if (ver) {
            commitAuthors.set(ver, {
              at: strOrNull(h[1]),
              by: strOrNull(h[3]),
            });
          }
        }

        const loadSnapshotDocs = async (digest: string) => {
          const [kitRaw, cfgRaw, clientRaw, ksRaw, overlayRaw] = await Promise.all([
            readOptionalInputFileObo(runSqlImpl, env.catalog, env.target, digest, `config/${env.target}/kit.yaml`),
            readOptionalInputFileObo(
              runSqlImpl,
              env.catalog,
              env.target,
              digest,
              `config/${env.target}/coding-agent-config.json`
            ),
            readOptionalInputFileObo(runSqlImpl, env.catalog, env.target, digest, `config/${env.target}/client.json`),
            readOptionalInputFileObo(
              runSqlImpl,
              env.catalog,
              env.target,
              digest,
              `config/${env.target}/kill-switch.json`
            ),
            readOptionalInputFileObo(
              runSqlImpl,
              env.catalog,
              env.target,
              digest,
              `bundles/core/resources/model_services_${env.target}.yml`
            ),
          ]);
          const parseSafe = (raw: string | null, label: string): Json | null => {
            if (!raw) return null;
            try {
              const p = parseJsonStrict(raw, label);
              return isObj(p) ? p : null;
            } catch {
              return null;
            }
          };
          let kitDoc: Json | null = null;
          if (kitRaw) {
            try {
              kitDoc = parsePlainKitYaml(kitRaw);
            } catch {
              kitDoc = null;
            }
          }
          return {
            readable: kitDoc !== null,
            kitDoc,
            cfgDoc: parseSafe(cfgRaw, 'coding-agent-config.json'),
            clientDoc: parseSafe(clientRaw, 'client.json'),
            ksDoc: parseSafe(ksRaw, 'kill-switch.json'),
            overlayMap: parseRepoModelServicesOverlay(overlayRaw, env.target),
          };
        };

        const currentDocs = currentDigest ? await loadSnapshotDocs(currentDigest) : null;

        // Deduplicate by tree_inputs and also include approved base_inputs snapshots (matching draft_change.py), capped at 12 snapshots
        const uniqueRows: Array<{
          changeId: string;
          baseInputs: string;
          treeRelease: string;
          treeInputs: string;
          note: string | null;
          commitVer: string;
        }> = [];
        const seenDigests = new Set<string>();
        for (const r of approvalRows) {
          const treeInputs = text(r[3]).trim();
          if (!SHA256_RE.test(treeInputs) || seenDigests.has(treeInputs)) continue;
          seenDigests.add(treeInputs);
          uniqueRows.push({
            changeId: text(r[0]).trim(),
            baseInputs: text(r[1]).trim(),
            treeRelease: text(r[2]).trim(),
            treeInputs,
            note: strOrNull(r[4]),
            commitVer: text(r[5]).trim(),
          });
          if (uniqueRows.length >= 12) break;
        }
        if (uniqueRows.length < 12) {
          for (const r of approvalRows) {
            const baseInputs = text(r[1]).trim();
            if (!SHA256_RE.test(baseInputs) || seenDigests.has(baseInputs)) continue;
            seenDigests.add(baseInputs);
            const cid = text(r[0]).trim();
            uniqueRows.push({
              changeId: cid ? `${cid} (base)` : 'base',
              baseInputs: '',
              treeRelease: text(r[2]).trim(),
              treeInputs: baseInputs,
              note: cid ? `Base inputs before ${cid}` : 'Base inputs',
              commitVer: text(r[5]).trim(),
            });
            if (uniqueRows.length >= 12) break;
          }
        }

        const entries: PartHistoryEntry[] = await Promise.all(
          uniqueRows.map(async (row) => {
            const commitMeta = commitAuthors.get(row.commitVer);
            const isCurrent = currentDigest !== null && row.treeInputs === currentDigest;
            const snap = isCurrent && currentDocs ? currentDocs : await loadSnapshotDocs(row.treeInputs);
            const summarized = snap.readable
              ? summarizeSnapshotPart({
                  partKind,
                  partName,
                  targetKitDoc: snap.kitDoc,
                  targetCfgDoc: snap.cfgDoc,
                  targetClientDoc: snap.clientDoc,
                  targetKsDoc: snap.ksDoc,
                  targetOverlayMap: snap.overlayMap,
                  currentKitDoc: currentDocs?.kitDoc ?? null,
                  currentCfgDoc: currentDocs?.cfgDoc ?? null,
                  currentClientDoc: currentDocs?.clientDoc ?? null,
                  currentKsDoc: currentDocs?.ksDoc ?? null,
                  currentOverlayMap: currentDocs?.overlayMap ?? parseRepoModelServicesOverlay(null, env.target),
                })
              : {
                  summary: 'Snapshot missing or unreadable in cap_ops/inputs',
                  differsFromCurrent: false,
                  rawScanText: '',
                };

            const unicodeCheck = escapeVisibleUnicode(`${row.note ?? ''}\n${summarized.rawScanText}`);
            return {
              changeId: row.changeId,
              treeInputs: row.treeInputs,
              baseInputs: row.baseInputs,
              treeRelease: row.treeRelease,
              approvedBy: commitMeta?.by ?? null,
              approvedAt: commitMeta?.at ?? null,
              note: row.note,
              isCurrent,
              snapshotReadable: snap.readable,
              differsFromCurrent: !isCurrent && snap.readable && summarized.differsFromCurrent,
              partSummary: summarized.summary,
              hasInvisibleUnicode: unicodeCheck.hasInvisible,
            };
          })
        );

        return {
          partKind,
          partName,
          currentDigest,
          entries,
          upgradeNote: null,
        };
      });
    })
  );

  // ---- Route 3: GET /api/cc/parts/coverage ----
  app.get('/api/cc/parts/coverage', (req: Request, res: Response) =>
    handleRoute(res, async (): Promise<PartsCoverageResponse> => {
      if (!ready) {
        return {
          windowDays: 30,
          totalTrials30d: 0,
          skills: {},
          mcpServers: {},
          harnesses: {},
          upgradeNote: UPGRADE_NOT_FINISHED_NOTE,
        };
      }

      return asUser(req, async (): Promise<PartsCoverageResponse> => {
        await requireSignedInCallerObo();
        const recRes = await readInstallRecord(apiCallImpl, env.kitFolder, env.catalog);
        if (!recRes.ok && recRes.kind === 'permission_denied') {
          throw new PartsHttpError(recRes.error, 403, recRes.nextAction);
        }
        const installedDigest =
          recRes.ok && recRes.record?.inputsDigest && SHA256_RE.test(recRes.record.inputsDigest)
            ? recRes.record.inputsDigest
            : null;

        const skillsCov: Record<string, PartCoverageItem> = {};
        const mcpCov: Record<string, PartCoverageItem> = {};
        const harnessCov: Record<string, PartCoverageItem> = {};

        const ensureEntry = (map: Record<string, PartCoverageItem>, key: string, totalTrials: number) => {
          if (!map[key]) {
            map[key] = { declaredTasks: [], invokedTrials: 0, totalTrials };
          }
          return map[key];
        };

        // 1. Read declared task.toml [metadata] covers_* from applied inputs snapshot
        if (installedDigest) {
          const tasksGlob = `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${installedDigest}/evals/harbor/tasks/*/*/task.toml`;
          try {
            const tomlRows = await runSqlImpl(
              `SELECT _metadata.file_path, value FROM read_files('${tasksGlob}', format => 'text', wholeText => true) LIMIT 500`
            );
            for (const row of tomlRows) {
              const filePath = text(row[0]);
              const body = text(row[1]);
              const segs = filePath.split('/');
              const taskSlug = segs[segs.length - 2] ?? '';
              const taskRepo = segs[segs.length - 3] ?? '';
              const taskLabel = taskRepo && taskSlug ? `${taskRepo}/${taskSlug}` : taskSlug;
              if (!taskLabel) continue;
              const parsed = parseTaskTomlCoversMetadata(body);
              for (const sk of parsed.coversSkills) {
                const item = ensureEntry(skillsCov, sk, 0);
                if (!item.declaredTasks.includes(taskLabel)) item.declaredTasks.push(taskLabel);
              }
              for (const mcp of parsed.coversMcpServers) {
                const item = ensureEntry(mcpCov, mcp, 0);
                if (!item.declaredTasks.includes(taskLabel)) item.declaredTasks.push(taskLabel);
              }
              for (const h of parsed.coversHarnesses) {
                const item = ensureEntry(harnessCov, h, 0);
                if (!item.declaredTasks.includes(taskLabel)) item.declaredTasks.push(taskLabel);
              }
            }
          } catch {
            // Normal when 0 custom tasks exist in cap_ops/inputs.
          }
        }

        // 2. Read observed 30d invocations from cap_evals.harbor_trial_sessions
        const trialSessionsView = `${env.catalog}.cap_evals.harbor_trial_sessions`;
        let sessionRows: string[][] = [];
        try {
          sessionRows = await runSqlImpl(
            'SELECT trial_id, harness, to_json(skills) AS skills_json, to_json(tools) AS tools_json ' +
              'FROM IDENTIFIER(:tbl) ' +
              'WHERE started_at >= current_timestamp() - INTERVAL 30 DAYS ' +
              'ORDER BY started_at DESC LIMIT 2000',
            { tbl: trialSessionsView }
          );
        } catch (e) {
          if (isMissingOrUpgradePendingError(e) || classifyDatabricksError(e) === 'permission_denied') {
            return {
              windowDays: 30,
              totalTrials30d: 0,
              skills: skillsCov,
              mcpServers: mcpCov,
              harnesses: harnessCov,
              upgradeNote: UPGRADE_NOT_FINISHED_NOTE,
            };
          }
          throw e;
        }

        const trialSkillSets = new Map<string, Set<string>>();
        const trialMcpSets = new Map<string, Set<string>>();
        const trialHarnessMap = new Map<string, string>();

        for (const r of sessionRows) {
          const trialId = text(r[0]).trim();
          if (!trialId) continue;
          const harness = text(r[1]).trim();
          if (harness && !trialHarnessMap.has(trialId)) {
            trialHarnessMap.set(trialId, harness);
          }
          const skSet = trialSkillSets.get(trialId) ?? new Set<string>();
          for (const sk of parseJsonStringArrayCell(r[2])) {
            skSet.add(sk);
          }
          trialSkillSets.set(trialId, skSet);

          const mSet = trialMcpSets.get(trialId) ?? new Set<string>();
          for (const toolName of parseJsonStringArrayCell(r[3])) {
            const mcpMatch = /^mcp__([A-Za-z0-9_.-]+?)__/.exec(toolName);
            if (mcpMatch) {
              mSet.add(mcpMatch[1]);
            }
          }
          trialMcpSets.set(trialId, mSet);
        }

        const totalTrials30d = new Set([...trialSkillSets.keys(), ...trialMcpSets.keys(), ...trialHarnessMap.keys()])
          .size;

        for (const skSet of trialSkillSets.values()) {
          for (const sk of skSet) {
            const item = ensureEntry(skillsCov, sk, totalTrials30d);
            item.invokedTrials += 1;
          }
        }
        for (const mSet of trialMcpSets.values()) {
          for (const mcpShort of mSet) {
            // Match declared full FQN keys ending in `.mcpShort` if present, plus record `mcpShort` key directly.
            const matchingDeclaredKeys = Object.keys(mcpCov).filter(
              (k) => k === mcpShort || k.endsWith(`.${mcpShort}`)
            );
            if (matchingDeclaredKeys.length > 0) {
              for (const k of matchingDeclaredKeys) {
                mcpCov[k].invokedTrials += 1;
              }
            } else {
              const item = ensureEntry(mcpCov, mcpShort, totalTrials30d);
              item.invokedTrials += 1;
            }
          }
        }
        for (const harness of trialHarnessMap.values()) {
          const item = ensureEntry(harnessCov, harness, totalTrials30d);
          item.invokedTrials += 1;
        }

        for (const map of [skillsCov, mcpCov, harnessCov]) {
          for (const entry of Object.values(map)) {
            entry.totalTrials = totalTrials30d;
            entry.declaredTasks.sort();
          }
        }

        return {
          windowDays: 30,
          totalTrials30d,
          skills: skillsCov,
          mcpServers: mcpCov,
          harnesses: harnessCov,
          upgradeNote: null,
        };
      });
    })
  );

  // ---- Route 4: GET /api/cc/parts/resolve-model?service=system.ai.<name> ----
  // Verifies the signed-in caller via OBO first, then resolves the selected v3 Unity Gateway model service
  // in system.ai to its backing pay-per-token UC destination model (`system.ai.databricks-<name>`) via
  // caller-verified App SP (`spApiCallImpl`). Fails closed.
  app.get('/api/cc/parts/resolve-model', (req: Request, res: Response) =>
    handleRoute(res, async (): Promise<ResolveModelDestinationResponse> => {
      const service = typeof req.query.service === 'string' ? req.query.service.trim() : '';
      if (!service) {
        throw new PartsHttpError(
          'Query parameter "service" is required (e.g. system.ai.claude-sonnet-5-5).',
          400,
          'Select a model from the system.ai dropdown and retry.'
        );
      }
      await asUser(req, () => requireSignedInCallerObo());
      const result = await resolveSystemAiModelDestination(spApiCallImpl, service);
      if (!result.ok) {
        throw new PartsHttpError(
          result.error,
          result.status,
          'Choose another pay-per-token system.ai model or enter a verified destination FQN manually.'
        );
      }
      return {
        resolved: true,
        service: result.service,
        destinationModel: result.destinationModel,
        apiTypes: result.apiTypes,
      };
    })
  );
}
