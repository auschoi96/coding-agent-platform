// Read-only "Can your viewer open the Command Center?" readiness check (Ext 3 redesign).
//
// Security & identity invariants:
// - Strictly read-only: NEVER mutates ACLs, grants, or workspace state (GET-only apiCall wrapper).
// - OBO-first gate: verifies the caller's OBO session via asUser + readInstallRecord BEFORE any SP fallback.
//   If the caller's OBO session fails, zero SP calls are made.
// - Never echoes unescaped untrusted input, never leaks tokens, never throws 500 on 403 / missing scope
//   (permissions endpoints that return 403/missing-scope degrade cleanly to status: "unverified" with the exact CLI command).

import type { Application, Request, Response } from 'express';
import type { ViewerReadinessCheck, ViewerReadinessResponse } from '../shared/cc-types';
import { readInstalledInputsObo } from './input-edits';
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
import { errorMessage, type KitEnv } from './kit';
import { redactSecrets } from './assistant/hooks';

export const MAX_PRINCIPAL_CHARS = 256;
const HOME_FOLDER_RE = /^\/Workspace\/Users\/[^/]+\/?$/;
const SHARED_FOLDER_RE = /^\/Workspace\/Shared(?:\/|$)/i;
const QUOTE_OR_BACKSLASH_RE = /["'\\]/;

function hasInvalidPrincipalChars(value: string): boolean {
  if (QUOTE_OR_BACKSLASH_RE.test(value)) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

const APP_USE_LEVELS = new Set(['CAN_USE', 'CAN_MANAGE', 'IS_OWNER']);
const WAREHOUSE_USE_LEVELS = new Set(['CAN_USE', 'CAN_MANAGE', 'IS_OWNER']);
const DIRECTORY_READ_LEVELS = new Set(['CAN_READ', 'CAN_RUN', 'CAN_EDIT', 'CAN_MANAGE', 'IS_OWNER']);

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export class ViewerReadinessError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly nextAction = 'Check the principal name and retry.'
  ) {
    super(message);
    this.name = 'ViewerReadinessError';
  }
}

export function validatePrincipal(raw: unknown): { ok: true; principal: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return {
      ok: false,
      error: 'Invalid principal: must be a non-empty user email or group name (max 256 characters).',
    };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PRINCIPAL_CHARS || hasInvalidPrincipalChars(trimmed)) {
    return {
      ok: false,
      error:
        'Invalid principal: must be a non-empty string up to 256 characters with no quotes, backslashes, or control characters.',
    };
  }
  return { ok: true, principal: trimmed };
}

export function isHomeFolderPath(kitFolder: string): boolean {
  return HOME_FOLDER_RE.test(kitFolder.trim());
}

export function isSharedFolderPath(kitFolder: string): boolean {
  return SHARED_FOLDER_RE.test(kitFolder.trim());
}

export function homeFolderWarningText(kitFolder: string): string {
  return (
    `kit_folder (${kitFolder}) is a user's personal home folder. Granting CAN_READ on a home folder recurses into ` +
    'everything in that home folder and exposes personal notebooks and files. Move kit_folder to a dedicated ' +
    "subfolder under the owner's home (for example /Workspace/Users/<user>/cap-kit) or an admin-created folder outside Shared with explicit ACLs first."
  );
}

export function sharedFolderWarningText(kitFolder: string): string {
  return (
    `kit_folder (${kitFolder}) is under /Workspace/Shared: everyone can manage files here; not a safe kit folder ` +
    "(including cap-trial). Move kit_folder to a dedicated subfolder under the owner's home " +
    '(for example /Workspace/Users/<user>/cap-kit) or an admin-created folder outside Shared with explicit ACLs.'
  );
}

export function kitFolderSafetyWarning(kitFolder: string): string | null {
  if (isSharedFolderPath(kitFolder)) return sharedFolderWarningText(kitFolder);
  if (isHomeFolderPath(kitFolder)) return homeFolderWarningText(kitFolder);
  return null;
}

function makeGetOnlyApiCall(fn: ApiCall): ApiCall {
  return (method, path, query, payload) => {
    if (method !== 'GET') {
      throw new ViewerReadinessError(`viewer-readiness refused non-GET API method: ${String(method)}`, 500);
    }
    return fn('GET', path, query, payload);
  };
}

function normalizePrincipalKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^(?:users|groups|service_principals)\//, '');
}

function aclHasPermission(aclResponse: unknown, principal: string, allowedLevels: ReadonlySet<string>): boolean {
  if (!isObj(aclResponse) || !Array.isArray(aclResponse.access_control_list)) return false;
  const target = normalizePrincipalKey(principal);
  for (const entry of aclResponse.access_control_list) {
    if (!isObj(entry)) continue;
    const candidates = [str(entry.user_name), str(entry.group_name), str(entry.service_principal_name)]
      .filter(Boolean)
      .map(normalizePrincipalKey);
    if (!candidates.includes(target)) continue;
    const perms = Array.isArray(entry.all_permissions) ? entry.all_permissions : [];
    for (const p of perms) {
      if (!isObj(p)) continue;
      const level = str(p.permission_level).toUpperCase();
      if (allowedLevels.has(level)) return true;
    }
  }
  return false;
}

async function readPermissionsWithSpFallback(
  path: string,
  oboGet: ApiCall,
  spGet: ApiCall | null
): Promise<{ ok: true; data: unknown } | { ok: false; kind: 'permission_denied' | 'other'; detail: string }> {
  try {
    const data = await oboGet('GET', path);
    return { ok: true, data };
  } catch (e) {
    const kind = classifyDatabricksError(e);
    if (kind === 'permission_denied' && spGet) {
      try {
        const data = await spGet('GET', path);
        return { ok: true, data };
      } catch (spErr) {
        const spKind = classifyDatabricksError(spErr);
        return {
          ok: false,
          kind: spKind === 'permission_denied' ? 'permission_denied' : 'other',
          detail: redactSecrets(errorMessage(spErr)),
        };
      }
    }
    return {
      ok: false,
      kind: kind === 'permission_denied' ? 'permission_denied' : 'other',
      detail: redactSecrets(errorMessage(e)),
    };
  }
}

export interface CheckViewerReadinessOptions {
  principal: string;
  catalog: string;
  kitFolder: string;
  target: string;
  warehouse: string;
  apiCall: ApiCall;
  spApiCall?: ApiCall;
  runSql: SqlRunner;
}

export async function checkViewerReadiness(opts: CheckViewerReadinessOptions): Promise<ViewerReadinessResponse> {
  const validated = validatePrincipal(opts.principal);
  if (!validated.ok) {
    throw new ViewerReadinessError(validated.error, 400);
  }
  const principal = validated.principal;

  if (!PLAIN_CATALOG_RE.test(opts.catalog) || !opts.kitFolder.startsWith('/') || !opts.warehouse) {
    throw new ViewerReadinessError(
      'the app has no catalog, kit folder or warehouse in its config: redeploy it from the kit',
      500,
      'Redeploy cap-admin from the kit so CAP_CATALOG, CAP_KIT_FOLDER, and DATABRICKS_WAREHOUSE_ID are configured.'
    );
  }

  const oboGet = makeGetOnlyApiCall(opts.apiCall);
  const spGet = opts.spApiCall ? makeGetOnlyApiCall(opts.spApiCall) : null;

  // Step 1 — OBO-first gate: verify the caller's OBO session succeeds BEFORE any SP fallback is permitted.
  const installRes = await readInstallRecord(oboGet, opts.kitFolder, opts.catalog);
  if (!installRes.ok) {
    throw new ViewerReadinessError(
      redactSecrets(installRes.error),
      installRes.status,
      redactSecrets(installRes.nextAction)
    );
  }

  // Step 2 — Read installed kit.yaml via OBO (best-effort if inputs volume isn't readable or missing in test/CI mode).
  let kitDoc: Record<string, unknown> | null = null;
  try {
    const snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: oboGet,
      runSql: opts.runSql,
    });
    kitDoc = snapshot.kitDoc;
  } catch (e) {
    const kind = classifyDatabricksError(e);
    if (kind !== 'permission_denied' && kind !== 'not_found') {
      // Non-fatal: individual checks below still run, and obs_readers degrades to unverified.
    }
  }

  const tfDoc = kitDoc && isObj(kitDoc.terraform) ? kitDoc.terraform : null;
  const bundlesDoc = kitDoc && isObj(kitDoc.bundles) ? kitDoc.bundles : null;
  const adminBundleDoc = bundlesDoc && isObj(bundlesDoc.admin) ? bundlesDoc.admin : null;

  const appName = (tfDoc && str(tfDoc.admin_app_name)) || 'cap-admin';
  const warehouseId = opts.warehouse || (kitDoc ? str(kitDoc.warehouse_id) : '');
  const effectiveKitFolder = opts.kitFolder || (kitDoc ? str(kitDoc.kit_folder) : '');
  const homeFolderWarningMessage = kitFolderSafetyWarning(effectiveKitFolder);
  const homeFolderWarning = homeFolderWarningMessage !== null;

  // Check 1 — Command Center App (cap-admin) CAN_USE / CAN_MANAGE
  const appCliCmd = `databricks apps get-permissions ${appName} -p <profile> -o json`;
  const appPermRes = await readPermissionsWithSpFallback(
    `/api/2.0/permissions/apps/${encodeURIComponent(appName)}`,
    oboGet,
    spGet
  );
  const configuredAdminUser = adminBundleDoc ? str(adminBundleDoc.admin_user) : '';
  const matchesConfiguredAdmin =
    Boolean(configuredAdminUser) && normalizePrincipalKey(configuredAdminUser) === normalizePrincipalKey(principal);

  let appCheck: ViewerReadinessCheck;
  if (!appPermRes.ok) {
    appCheck = {
      id: 'app_permission',
      label: `Command Center App (${appName})`,
      status: 'unverified',
      detail:
        `Could not verify app permissions via API (${appPermRes.detail}).` +
        (matchesConfiguredAdmin ? ` Note: kit.yaml bundles.admin.admin_user is set to ${configuredAdminUser}.` : ''),
      exactRemediation:
        `Check live permissions with: ${appCliCmd}. ` +
        'To grant access, set bundles.admin.admin_user in kit.yaml or add group_name with level CAN_USE under permissions in bundles/admin/resources/app.yml, then ship bundles/admin.',
    };
  } else if (aclHasPermission(appPermRes.data, principal, APP_USE_LEVELS)) {
    appCheck = {
      id: 'app_permission',
      label: `Command Center App (${appName})`,
      status: 'granted',
      detail: `${principal} holds CAN_USE or CAN_MANAGE on app ${appName}.`,
      exactRemediation: null,
    };
  } else {
    appCheck = {
      id: 'app_permission',
      label: `Command Center App (${appName})`,
      status: 'missing',
      detail: `${principal} does not have CAN_USE or CAN_MANAGE on app ${appName}.`,
      exactRemediation: `Edit bundles.admin.admin_user in kit.yaml or add group_name with level CAN_USE under permissions in bundles/admin/resources/app.yml, then ship bundles/admin. Verify with: ${appCliCmd}`,
    };
  }

  // Check 2 — SQL Warehouse (cap-evals) CAN_USE / CAN_MANAGE
  const warehouseCliCmd = `databricks warehouses get-permissions ${warehouseId} -p <profile> -o json`;
  const whPermRes = await readPermissionsWithSpFallback(
    `/api/2.0/permissions/sql/warehouses/${encodeURIComponent(warehouseId)}`,
    oboGet,
    spGet
  );
  let warehouseCheck: ViewerReadinessCheck;
  if (!whPermRes.ok) {
    warehouseCheck = {
      id: 'warehouse_permission',
      label: `SQL Warehouse (${warehouseId})`,
      status: 'unverified',
      detail: `Could not verify SQL warehouse permissions via API (${whPermRes.detail}).`,
      exactRemediation:
        `Check live permissions with: ${warehouseCliCmd}. ` +
        'To grant access, add a CAN_USE entry under cap_evals_warehouse.permissions in bundles/core/resources/sql_warehouses.yml and ship bundles/core (UI grants are overwritten at the next bundles/core deploy).',
    };
  } else if (aclHasPermission(whPermRes.data, principal, WAREHOUSE_USE_LEVELS)) {
    warehouseCheck = {
      id: 'warehouse_permission',
      label: `SQL Warehouse (${warehouseId})`,
      status: 'granted',
      detail: `${principal} holds CAN_USE or CAN_MANAGE on SQL warehouse ${warehouseId}.`,
      exactRemediation: null,
    };
  } else {
    warehouseCheck = {
      id: 'warehouse_permission',
      label: `SQL Warehouse (${warehouseId})`,
      status: 'missing',
      detail: `${principal} does not have CAN_USE or CAN_MANAGE on SQL warehouse ${warehouseId}.`,
      exactRemediation:
        'Add a CAN_USE entry for this principal under cap_evals_warehouse.permissions in bundles/core/resources/sql_warehouses.yml and ship bundles/core (UI grants are overwritten at the next bundles/core deploy). ' +
        `Verify with: ${warehouseCliCmd}`,
    };
  }

  // Check 3 — Kit Folder (kit_folder) CAN_READ / CAN_MANAGE + home-folder recursion warning
  let folderCheck: ViewerReadinessCheck;
  const folderWarningPrefix = homeFolderWarningMessage ? `Warning: ${homeFolderWarningMessage} ` : '';
  let objectId: string | null = null;
  let folderStatusErr: string | null = null;
  try {
    const wsStatus = await oboGet('GET', '/api/2.0/workspace/get-status', { path: effectiveKitFolder });
    if (isObj(wsStatus) && (typeof wsStatus.object_id === 'number' || typeof wsStatus.object_id === 'string')) {
      objectId = String(wsStatus.object_id);
    } else {
      folderStatusErr = 'workspace/get-status did not return an object_id';
    }
  } catch (e) {
    folderStatusErr = redactSecrets(errorMessage(e));
  }

  const folderCliCmd = `databricks workspace get-status "${effectiveKitFolder}" -p <profile> -o json && databricks permissions get directories ${objectId ?? '<object_id>'} -p <profile> -o json`;
  if (!objectId) {
    folderCheck = {
      id: 'kit_folder_permission',
      label: `Kit Folder (${effectiveKitFolder})`,
      status: 'unverified',
      detail: `Could not resolve kit_folder directory ID (${folderStatusErr ?? 'missing object_id'}).`,
      exactRemediation: `${folderWarningPrefix}Check directory permissions with: ${folderCliCmd}. Grant CAN_READ on ${effectiveKitFolder} for ${principal}.`,
    };
  } else {
    const dirPermRes = await readPermissionsWithSpFallback(
      `/api/2.0/permissions/directories/${encodeURIComponent(objectId)}`,
      oboGet,
      spGet
    );
    if (!dirPermRes.ok) {
      folderCheck = {
        id: 'kit_folder_permission',
        label: `Kit Folder (${effectiveKitFolder})`,
        status: 'unverified',
        detail: `Could not verify kit_folder permissions via API (${dirPermRes.detail}).`,
        exactRemediation: `${folderWarningPrefix}Check live permissions with: ${folderCliCmd}. Grant CAN_READ on ${effectiveKitFolder} for ${principal}.`,
      };
    } else if (aclHasPermission(dirPermRes.data, principal, DIRECTORY_READ_LEVELS)) {
      folderCheck = {
        id: 'kit_folder_permission',
        label: `Kit Folder (${effectiveKitFolder})`,
        status: 'granted',
        detail: `${principal} holds CAN_READ or higher on ${effectiveKitFolder}.`,
        exactRemediation: homeFolderWarningMessage,
      };
    } else {
      folderCheck = {
        id: 'kit_folder_permission',
        label: `Kit Folder (${effectiveKitFolder})`,
        status: 'missing',
        detail: `${principal} does not have CAN_READ on ${effectiveKitFolder}.`,
        exactRemediation: `${folderWarningPrefix}Grant CAN_READ on ${effectiveKitFolder} (directory ${objectId}) in the Workspace UI or via CLI. Verify with: ${folderCliCmd}`,
      };
    }
  }

  // Check 4 — kit.yaml terraform.obs_readers (SELECT on cap_obs views)
  let obsCheck: ViewerReadinessCheck;
  if (!tfDoc) {
    obsCheck = {
      id: 'obs_readers',
      label: 'Observability Readers (terraform.obs_readers)',
      status: 'unverified',
      detail: 'Could not read installed kit.yaml to verify terraform.obs_readers.',
      exactRemediation: `Ensure "${principal}" is listed in terraform.obs_readers (and terraform.eval_readers for Evals/Benchmarks) in kit.yaml, then approve and apply the change set.`,
    };
  } else {
    const obsReaders = Array.isArray(tfDoc.obs_readers)
      ? tfDoc.obs_readers.filter((x): x is string => typeof x === 'string')
      : [];
    const hasObsReader = obsReaders.some((r) => normalizePrincipalKey(r) === normalizePrincipalKey(principal));
    if (hasObsReader) {
      obsCheck = {
        id: 'obs_readers',
        label: 'Observability Readers (terraform.obs_readers)',
        status: 'granted',
        detail: `${principal} is listed in kit.yaml terraform.obs_readers.`,
        exactRemediation: null,
      };
    } else {
      obsCheck = {
        id: 'obs_readers',
        label: 'Observability Readers (terraform.obs_readers)',
        status: 'missing',
        detail: `${principal} is not listed in kit.yaml terraform.obs_readers (viewers need SELECT on cap_obs views to load Overview/Fleet/Models).`,
        exactRemediation: `Add "${principal}" to terraform.obs_readers (and terraform.eval_readers if viewing Evals/Benchmarks) in kit.yaml via propose_draft_edit_inputs or cap-draft-change, then approve and apply.`,
      };
    }
  }

  const checks: ViewerReadinessCheck[] = [appCheck, warehouseCheck, folderCheck, obsCheck];
  const anyMissing = checks.some((c) => c.status === 'missing');
  const anyUnverified = checks.some((c) => c.status === 'unverified');
  const ready: ViewerReadinessResponse['ready'] = anyMissing ? false : anyUnverified ? 'partial' : true;

  return {
    principal,
    ready,
    checks,
    homeFolderWarning,
    homeFolderWarningMessage,
  };
}

export interface ViewerReadinessDeps {
  apiCall?: ApiCall;
  spApiCall?: ApiCall;
  runSql?: SqlRunner;
}

export function registerViewerReadiness(
  app: Application,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  deps: ViewerReadinessDeps = {}
): void {
  const ready = PLAIN_CATALOG_RE.test(env.catalog) && env.kitFolder.startsWith('/') && env.warehouse !== '';
  const apiCallImpl: ApiCall = deps.apiCall ?? databricksRequest;
  const spApiCallImpl: ApiCall | undefined = deps.spApiCall;
  const runSqlImpl: SqlRunner =
    deps.runSql ?? ((statement, params = {}) => runSqlStatement(env.warehouse, statement, params, apiCallImpl));

  app.get('/api/cc/viewer-readiness', async (req: Request, res: Response) => {
    if (!ready) {
      res.status(500).json({
        error: 'the app has no catalog, kit folder or warehouse in its config: redeploy it from the kit',
        nextAction:
          'Redeploy cap-admin from the kit so CAP_CATALOG, CAP_KIT_FOLDER, and DATABRICKS_WAREHOUSE_ID are configured.',
      });
      return;
    }

    const validated = validatePrincipal(req.query.principal);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const oboApiCall: ApiCall = (method, path, query, payload) =>
      asUser(req, () => apiCallImpl(method, path, query, payload));
    const oboRunSql: SqlRunner = (statement, params = {}) => asUser(req, () => runSqlImpl(statement, params));

    try {
      const result = await checkViewerReadiness({
        principal: validated.principal,
        catalog: env.catalog,
        kitFolder: env.kitFolder,
        target: env.target,
        warehouse: env.warehouse,
        apiCall: oboApiCall,
        spApiCall: spApiCallImpl,
        runSql: oboRunSql,
      });
      res.json(result);
    } catch (e) {
      if (e instanceof ViewerReadinessError) {
        res.status(e.status).json({
          error: redactSecrets(e.message),
          nextAction: redactSecrets(e.nextAction),
        });
        return;
      }
      const kind = classifyDatabricksError(e);
      if (kind === 'permission_denied') {
        res.status(403).json({
          error: redactSecrets(errorMessage(e)),
          nextAction: 'Verify your Databricks workspace login and permissions, then retry.',
        });
        return;
      }
      res.status(502).json({
        error: redactSecrets(errorMessage(e)),
        nextAction: 'Retry in a few seconds; if this persists, verify the workspace is reachable.',
      });
    }
  });
}
