// Bounded caller-verified App SP external-name audit for Command Center draft previews (H13 / E1.20).
// Checks ONLY Databricks workspace REST APIs (SQL warehouse, UC table/schema, workspace-readable SCIM
// principals); model destinations are already verified by `verifySystemAiDestinationModelExists`.
// Zero external-network probes. 404/0-resources -> error (refuses preview); non-404 -> plain unchecked warning.
//
// Security note: Databricks Apps user OBO tokens lack `unity-catalog` and SCIM scopes (`resources/app.yml`),
// so UC/SCIM checks MUST run via the caller-verified App SP client (`spApiCall`) after OBO verification succeeds.

import { isNotFoundDatabricksError } from './system-ai-models';
import type { ApiCall } from './install-record';
import { errorMessage } from './kit';

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUILTIN_PRINCIPALS = new Set(['account users', 'users', 'admins']);
const PRINCIPAL_KEYS = [
  'eval_job_deployers',
  'obs_readers',
  'model_service_users',
  'eval_readers',
  'trace_writers',
  'trace_readers',
  'transcript_readers',
  'secret_recorders',
  'beta_skill_users',
  'developer_groups',
  'extra_model_service_users',
  'session_reviewers',
  'integrity_reviewers',
  'approvers',
  'benchmark_runners',
] as const;

export interface ExternalNameAuditRefs {
  warehouses?: string[];
  ucTables?: string[];
  ucSchemas?: string[];
  principals?: string[];
}

export interface ExternalNameAuditResult {
  errors: string[];
  warnings: string[];
  checked: string[];
}

function collectKitExternalRefs(doc: Json | null | undefined): {
  warehouses: Set<string>;
  ucTables: Set<string>;
  ucSchemas: Set<string>;
  principals: Set<string>;
} {
  const warehouses = new Set<string>();
  const ucTables = new Set<string>();
  const ucSchemas = new Set<string>();
  const principals = new Set<string>();
  if (!isObj(doc)) return { warehouses, ucTables, ucSchemas, principals };

  const tf = isObj(doc.terraform) ? doc.terraform : {};
  const bundles = isObj(doc.bundles) ? doc.bundles : {};
  const telem = isObj(bundles.telemetry) ? bundles.telemetry : {};

  for (const wh of [doc.warehouse_id, tf.warehouse_id, telem.warehouse_id]) {
    if (typeof wh === 'string' && wh.trim()) warehouses.add(wh.trim());
  }
  if (typeof tf.trace_table === 'string' && tf.trace_table.trim().split('.').length === 3) {
    ucTables.add(tf.trace_table.trim());
  }
  for (const skKey of ['skills_schema', 'skill_schemas'] as const) {
    const raw = tf[skKey];
    const items = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
    for (const v of items) {
      if (typeof v === 'string' && v.trim().split('.').length === 2) ucSchemas.add(v.trim());
    }
  }
  const addPrincipal = (p: unknown) => {
    if (typeof p === 'string' && p.trim() && !BUILTIN_PRINCIPALS.has(p.trim().toLowerCase())) {
      principals.add(p.trim());
    }
  };
  for (const key of PRINCIPAL_KEYS) {
    const list = tf[key];
    if (Array.isArray(list)) list.forEach(addPrincipal);
  }
  addPrincipal(doc.command_center_group);
  if (isObj(tf.pilot_model_service_users)) {
    for (const ps of Object.values(tf.pilot_model_service_users)) {
      if (Array.isArray(ps)) ps.forEach(addPrincipal);
    }
  }
  if (isObj(tf.catalog_policies)) {
    for (const pol of Object.values(tf.catalog_policies)) {
      if (isObj(pol) && Array.isArray(pol.to_principals)) pol.to_principals.forEach(addPrincipal);
    }
  }
  return { warehouses, ucTables, ucSchemas, principals };
}

function diffSet(next: Set<string>, prev: Set<string>): string[] {
  return [...next].filter((x) => !prev.has(x)).sort();
}

export function extractKitYamlExternalNameDiff(
  oldKit: Json | null | undefined,
  newKit: Json | null | undefined
): ExternalNameAuditRefs {
  const prev = collectKitExternalRefs(oldKit);
  const next = collectKitExternalRefs(newKit);
  return {
    warehouses: diffSet(next.warehouses, prev.warehouses),
    ucTables: diffSet(next.ucTables, prev.ucTables),
    ucSchemas: diffSet(next.ucSchemas, prev.ucSchemas),
    principals: diffSet(next.principals, prev.principals),
  };
}

function isPermissionError(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  return (
    msg.includes('permission_denied') ||
    msg.includes('forbidden') ||
    msg.includes('unauthorized') ||
    /\b40[13]\b/.test(msg)
  );
}

export async function auditExternalNames(
  spApiCall: ApiCall,
  refs: ExternalNameAuditRefs
): Promise<ExternalNameAuditResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const checked: string[] = [];

  for (const wh of refs.warehouses ?? []) {
    checked.push(`warehouse:${wh}`);
    try {
      await spApiCall('GET', `/api/2.0/sql/warehouses/${encodeURIComponent(wh)}`);
    } catch (err) {
      if (isNotFoundDatabricksError(err)) {
        errors.push(`SQL warehouse '${wh}' does not exist in this workspace`);
      } else {
        warnings.push(
          `SQL warehouse '${wh}' could not be verified (${isPermissionError(err) ? 'permission_denied' : 'unchecked'})`
        );
      }
    }
  }

  for (const tbl of refs.ucTables ?? []) {
    checked.push(`table:${tbl}`);
    try {
      await spApiCall('GET', `/api/2.1/unity-catalog/tables/${encodeURIComponent(tbl)}`);
    } catch (err) {
      if (isNotFoundDatabricksError(err)) {
        errors.push(`Unity Catalog table '${tbl}' does not exist`);
      } else {
        warnings.push(
          `Unity Catalog table '${tbl}' could not be verified (${isPermissionError(err) ? 'permission_denied' : 'unchecked'})`
        );
      }
    }
  }

  for (const sch of refs.ucSchemas ?? []) {
    checked.push(`schema:${sch}`);
    try {
      await spApiCall('GET', `/api/2.1/unity-catalog/schemas/${encodeURIComponent(sch)}`);
    } catch (err) {
      if (isNotFoundDatabricksError(err)) {
        errors.push(`Unity Catalog schema '${sch}' does not exist`);
      } else {
        warnings.push(
          `Unity Catalog schema '${sch}' could not be verified (${isPermissionError(err) ? 'permission_denied' : 'unchecked'})`
        );
      }
    }
  }

  for (const rawPrincipal of refs.principals ?? []) {
    const principal = rawPrincipal.trim();
    if (!principal || BUILTIN_PRINCIPALS.has(principal.toLowerCase())) continue;
    checked.push(`principal:${principal}`);
    const esc = principal.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const [path, filter] = UUID_RE.test(principal)
      ? ['/api/2.0/preview/scim/v2/ServicePrincipals', `applicationId eq "${esc}"`]
      : principal.includes('@')
        ? ['/api/2.0/preview/scim/v2/Users', `userName eq "${esc}"`]
        : ['/api/2.0/preview/scim/v2/Groups', `displayName eq "${esc}"`];
    try {
      const resp = await spApiCall('GET', path, { filter });
      const resources = isObj(resp) && Array.isArray(resp.Resources) ? resp.Resources : [];
      if (resources.length === 0) {
        errors.push(`principal '${principal}' was not found in this workspace`);
      }
    } catch (err) {
      if (isNotFoundDatabricksError(err)) {
        errors.push(`principal '${principal}' was not found in this workspace`);
      } else {
        warnings.push(
          `principal '${principal}' could not be verified via SCIM (${isPermissionError(err) ? 'permission_denied' : 'unchecked'})`
        );
      }
    }
  }

  return { errors, warnings, checked };
}

/** @deprecated Alias preserved for existing imports; MUST be called with caller-verified `spApiCall` (not OBO). */
export const auditExternalNamesObo = auditExternalNames;

/**
 * Plain unchecked warnings emitted when no App SP client (`spApiCall`) is available, so UC/SCIM
 * external names are never silently sent over an OBO token that lacks `unity-catalog`/SCIM scopes.
 */
export function buildUncheckedExternalNameWarnings(refs: ExternalNameAuditRefs): string[] {
  const warnings: string[] = [];
  for (const tbl of refs.ucTables ?? []) {
    warnings.push(
      `Unity Catalog table '${tbl}' was not checked (unchecked — app service principal client unavailable)`
    );
  }
  for (const sch of refs.ucSchemas ?? []) {
    warnings.push(
      `Unity Catalog schema '${sch}' was not checked (unchecked — app service principal client unavailable)`
    );
  }
  for (const rawPrincipal of refs.principals ?? []) {
    const principal = rawPrincipal.trim();
    if (!principal || BUILTIN_PRINCIPALS.has(principal.toLowerCase())) continue;
    warnings.push(
      `principal '${principal}' was not checked via SCIM (unchecked — app service principal client unavailable)`
    );
  }
  return warnings;
}
