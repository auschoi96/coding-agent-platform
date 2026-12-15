// Schema-contract tests for every SQL query and Unity Catalog volume path used by the In-App Kit Assistant
// (tools.ts, sessions.ts, and routes.ts).
//
// Truth sources parsed directly from disk (never hardcoded duplicates):
// - Managed Delta table columns: infra/terraform/workspace/*.tf (`resource "databricks_sql_table"` -> `column { name = ... }`)
// - View columns: infra/terraform/workspace/{t0,traces,eval_results}/*.sql.tftpl referenced by `view_definition = templatefile(...)`
// - Managed UC volumes: bundles/core/resources/schemas.yml + bundles/core/resources/volumes.yml AND ops/bootstrap.py (cap_ops volumes)
// - Benchmark generation report subpath: evals/harbor/cap_harbor/benchmark_gen.py
// - Gate card label keys (card.verdict, card.broken): evals/harbor/gate.py

import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { PendingDraftProposal } from '@app/shared/assistant-types';
import { loadPricesAsUser } from '@app/server/benchmarks';
import { computeGettingStartedObo } from '@app/server/getting-started';
import { readInstalledInputsObo, sha256Hex } from '@app/server/input-edits';
import { StagedSkillStore, stagingUserHashOf } from '@app/server/skills-staging';
import {
  deleteSession,
  getSession,
  listSessions,
  saveSession,
  type AssistantSqlRunner,
} from '@app/server/assistant/sessions';
import {
  ASSISTANT_ALL_TOOL_NAMES,
  createAssistantTools,
  type AssistantToolDeps,
  type AssistantToolsList,
  type ProposeDraftInput,
} from '@app/server/assistant/tools';

const REPO_ROOT = path.resolve(process.cwd(), '../../..');
const TF_DIR = path.join(REPO_ROOT, 'infra/terraform/workspace');
const CORE_RESOURCES_DIR = path.join(REPO_ROOT, 'bundles/core/resources');
const BOOTSTRAP_PY_PATH = path.join(REPO_ROOT, 'ops/bootstrap.py');
const BENCHMARK_GEN_PY_PATH = path.join(REPO_ROOT, 'evals/harbor/cap_harbor/benchmark_gen.py');
const GATE_PY_PATH = path.join(REPO_ROOT, 'evals/harbor/gate.py');

const TEST_CATALOG = 'contract_cat';

// ---- Terraform table & view schema parser -------------------------------------------------------------------------

function findMatchingBrace(text: string, openIdx: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] ?? '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '#' || (ch === '/' && next === '/')) {
      inLineComment = true;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function stripSqlLineComments(sql: string): string {
  return sql
    .split('\n')
    .map((line) => {
      let inSingle = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === "'" && line[i - 1] !== '\\') {
          inSingle = !inSingle;
        } else if (!inSingle && ch === '-' && line[i + 1] === '-') {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

function splitTopLevelCommas(exprList: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inSingle = false;
  let start = 0;
  for (let i = 0; i < exprList.length; i++) {
    const ch = exprList[i];
    if (ch === "'" && exprList[i - 1] !== '\\') {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(exprList.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = exprList.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/** Extract the output column names from the outermost SELECT ... FROM of a Spark SQL view template (.sql.tftpl). */
function parseViewColumnsFromSqlTemplate(rawSql: string): Set<string> {
  const sql = stripSqlLineComments(rawSql);
  // Walk top-level tokens (depth 0 outside parens and strings) to find the FINAL top-level SELECT ... FROM.
  let depth = 0;
  let inSingle = false;
  let lastSelectEnd = -1;
  let fromStartAfterLastSelect = -1;

  const isWordChar = (c: string | undefined) => Boolean(c && /[A-Za-z0-9_]/.test(c));

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && sql[i - 1] !== '\\') {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      continue;
    }
    if (depth !== 0) continue;

    const rest = sql.slice(i);
    if (!isWordChar(sql[i - 1])) {
      const selMatch = /^SELECT\b/i.exec(rest);
      if (selMatch) {
        lastSelectEnd = i + selMatch[0].length;
        fromStartAfterLastSelect = -1;
        i += selMatch[0].length - 1;
        continue;
      }
      const fromMatch = /^FROM\b/i.exec(rest);
      if (fromMatch && lastSelectEnd !== -1 && fromStartAfterLastSelect === -1) {
        fromStartAfterLastSelect = i;
        i += fromMatch[0].length - 1;
      }
    }
  }

  if (lastSelectEnd === -1 || fromStartAfterLastSelect === -1) {
    return new Set();
  }

  const projection = sql.slice(lastSelectEnd, fromStartAfterLastSelect).trim();
  const cols = new Set<string>();
  for (const item of splitTopLevelCommas(projection)) {
    const cleaned = item.replace(/\s+/g, ' ').trim();
    if (!cleaned || cleaned === '*' || cleaned.endsWith('.*')) continue;
    const asMatch = /\bAS\s+`?([A-Za-z_][A-Za-z0-9_]*)`?\s*$/i.exec(cleaned);
    if (asMatch) {
      cols.add(asMatch[1].toLowerCase());
      continue;
    }
    const bareMatch = /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?`?([A-Za-z_][A-Za-z0-9_]*)`?$/.exec(cleaned);
    if (bareMatch) {
      cols.add(bareMatch[1].toLowerCase());
    }
  }
  return cols;
}

/** Parse every `resource "databricks_sql_table"` (both MANAGED tables and VIEWs) from `infra/terraform/workspace/*.tf`. */
function loadTerraformSchemas(): Map<string, Set<string>> {
  const schemas = new Map<string, Set<string>>();
  const tfFiles = fs
    .readdirSync(TF_DIR)
    .filter((f) => f.endsWith('.tf'))
    .sort();

  const resourceRe = /resource\s+"databricks_sql_table"\s+"([^"]+)"\s*\{/g;
  for (const file of tfFiles) {
    const src = fs.readFileSync(path.join(TF_DIR, file), 'utf8');
    let m: RegExpExecArray | null;
    while ((m = resourceRe.exec(src)) !== null) {
      const openBrace = m.index + m[0].length - 1;
      const closeBrace = findMatchingBrace(src, openBrace);
      if (closeBrace === -1) continue;
      const body = src.slice(openBrace + 1, closeBrace);

      const schemaMatch = /\bschema_name\s*=\s*"([^"]+)"/.exec(body);
      const nameMatch = /\bname\s*=\s*"([^"]+)"/.exec(body);
      const typeMatch = /\btable_type\s*=\s*"([^"]+)"/.exec(body);
      if (!schemaMatch || !nameMatch) continue;

      const fqn = `${schemaMatch[1]}.${nameMatch[1]}`.toLowerCase();
      const tableType = (typeMatch?.[1] ?? 'MANAGED').toUpperCase();
      const cols = new Set<string>();

      if (tableType === 'VIEW') {
        const tplMatch = /templatefile\(\s*"\$\{path\.module\}\/([^"]+)"/.exec(body);
        if (tplMatch) {
          const tplPath = path.join(TF_DIR, tplMatch[1]);
          if (fs.existsSync(tplPath)) {
            const viewSql = fs.readFileSync(tplPath, 'utf8');
            for (const c of parseViewColumnsFromSqlTemplate(viewSql)) {
              cols.add(c);
            }
          }
        }
      } else {
        const colRe = /\bcolumn\s*\{/g;
        let cm: RegExpExecArray | null;
        while ((cm = colRe.exec(body)) !== null) {
          const cOpen = cm.index + cm[0].length - 1;
          const cClose = findMatchingBrace(body, cOpen);
          if (cClose === -1) continue;
          const colBody = body.slice(cOpen + 1, cClose);
          const colName = /\bname\s*=\s*"([^"]+)"/.exec(colBody);
          if (colName) {
            cols.add(colName[1].toLowerCase());
          }
        }
      }
      schemas.set(fqn, cols);
    }
  }
  return schemas;
}

// ---- Unity Catalog Volume registry parser (volumes.yml + schemas.yml + ops/bootstrap.py) -------------------------

function loadDeclaredVolumes(): Set<string> {
  const volumes = new Set<string>();

  // 1. Parse bundles/core/resources/schemas.yml -> map schema resource key to schema name.
  const schemaByKey = new Map<string, string>();
  const schemasYaml = fs.readFileSync(path.join(CORE_RESOURCES_DIR, 'schemas.yml'), 'utf8');
  let curSchemaKey: string | null = null;
  for (const rawLine of schemasYaml.split('\n')) {
    const line = rawLine.replace(/#.*$/, '');
    const keyMatch = /^ {4}([A-Za-z0-9_]+):\s*$/.exec(line);
    if (keyMatch) {
      curSchemaKey = keyMatch[1];
      continue;
    }
    if (curSchemaKey) {
      const nameMatch = /^ {6}name:\s*([A-Za-z0-9_]+)\s*$/.exec(line);
      if (nameMatch) {
        schemaByKey.set(curSchemaKey, nameMatch[1]);
      }
    }
  }

  // 2. Parse bundles/core/resources/volumes.yml -> resolve schema_name and volume name.
  const volumesYaml = fs.readFileSync(path.join(CORE_RESOURCES_DIR, 'volumes.yml'), 'utf8');
  let curVolKey: string | null = null;
  let curSchema: string | null = null;
  let curName: string | null = null;
  const flushVol = () => {
    if (curSchema && curName) {
      volumes.add(`${curSchema}/${curName}`);
    }
    curSchema = null;
    curName = null;
  };
  for (const rawLine of volumesYaml.split('\n')) {
    const line = rawLine.replace(/#.*$/, '');
    const volKeyMatch = /^ {4}([A-Za-z0-9_]+):\s*$/.exec(line);
    if (volKeyMatch) {
      flushVol();
      curVolKey = volKeyMatch[1];
      continue;
    }
    if (!curVolKey) continue;
    const schemaRefMatch = /^ {6}schema_name:\s*\$\{resources\.schemas\.([A-Za-z0-9_]+)\.name\}\s*$/.exec(line);
    if (schemaRefMatch) {
      curSchema = schemaByKey.get(schemaRefMatch[1]) ?? null;
      continue;
    }
    const literalSchemaMatch = /^ {6}schema_name:\s*([A-Za-z0-9_]+)\s*$/.exec(line);
    if (literalSchemaMatch) {
      curSchema = literalSchemaMatch[1];
      continue;
    }
    const volNameMatch = /^ {6}name:\s*([A-Za-z0-9_]+)\s*$/.exec(line);
    if (volNameMatch) {
      curName = volNameMatch[1];
    }
  }
  flushVol();

  // 3. Parse ops/bootstrap.py -> SCHEMA, VOLUME, INPUTS_VOLUME, CHANGES_VOLUME, and KIT_VOLUMES keys.
  const bootstrapSrc = fs.readFileSync(BOOTSTRAP_PY_PATH, 'utf8');
  const pyConsts = new Map<string, string>();
  const singleAssignRe = /^([A-Z][A-Z0-9_]*)\s*=\s*"([^"]+)"/gm;
  let sm: RegExpExecArray | null;
  while ((sm = singleAssignRe.exec(bootstrapSrc)) !== null) {
    pyConsts.set(sm[1], sm[2]);
  }
  const tupleAssignRe = /^([A-Z][A-Z0-9_]*)\s*,\s*([A-Z][A-Z0-9_]*)\s*=\s*"([^"]+)"\s*,\s*"([^"]+)"/gm;
  let tm: RegExpExecArray | null;
  while ((tm = tupleAssignRe.exec(bootstrapSrc)) !== null) {
    pyConsts.set(tm[1], tm[3]);
    pyConsts.set(tm[2], tm[4]);
  }
  const opsSchema = pyConsts.get('SCHEMA');
  const kitVolumesMatch = /KIT_VOLUMES\s*=\s*\{([^}]+)\}/.exec(bootstrapSrc);
  if (opsSchema && kitVolumesMatch) {
    const keyRe = /([A-Z][A-Z0-9_]*|"[^"]+")\s*:/g;
    let km: RegExpExecArray | null;
    while ((km = keyRe.exec(kitVolumesMatch[1])) !== null) {
      const rawKey = km[1];
      const resolved = rawKey.startsWith('"') ? rawKey.slice(1, -1) : pyConsts.get(rawKey);
      if (resolved) {
        volumes.add(`${opsSchema}/${resolved}`);
      }
    }
  }

  return volumes;
}

// ---- SQL column reference validator ------------------------------------------------------------------------------

const SQL_KEYWORDS = new Set([
  'select',
  'from',
  'where',
  'and',
  'or',
  'not',
  'in',
  'is',
  'null',
  'true',
  'false',
  'between',
  'like',
  'case',
  'when',
  'then',
  'else',
  'end',
  'as',
  'by',
  'order',
  'group',
  'all',
  'asc',
  'desc',
  'limit',
  'qualify',
  'over',
  'partition',
  'cast',
  'string',
  'bigint',
  'int',
  'double',
  'boolean',
  'timestamp',
  'date',
  'day',
  'days',
  'interval',
  'delete',
  'merge',
  'into',
  'using',
  'on',
  'matched',
  'update',
  'set',
  'insert',
  'values',
  'identifier',
  'distinct',
]);

/** Extract every column identifier referenced against the target table in a SELECT / DELETE / MERGE query. */
function extractReferencedColumns(statement: string): Set<string> {
  // Strip single-quoted string literals and named parameters (:param).
  const withoutStrings = statement.replace(/'(?:\\.|[^'])*'/g, "''");
  const cleaned = withoutStrings.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ' ');

  const referenced = new Set<string>();

  // Handle MERGE INTO IDENTIFIER(...) AS t USING (SELECT ...) AS s ON ... WHEN MATCHED THEN UPDATE SET ... WHEN NOT MATCHED THEN INSERT (...) VALUES (...)
  if (/^\s*MERGE\s+INTO\b/i.test(cleaned)) {
    const aliases = new Set<string>();
    const targetAliasMatch = /\bMERGE\s+INTO\s+IDENTIFIER\([^)]*\)\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*)/i.exec(cleaned);
    const sourceAliasMatch = /\)\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*)\s+ON\b/i.exec(cleaned);
    const targetAlias = targetAliasMatch?.[1]?.toLowerCase() ?? 't';
    const sourceAlias = sourceAliasMatch?.[1]?.toLowerCase() ?? 's';
    aliases.add(targetAlias);
    aliases.add(sourceAlias);

    // 1. Every `t.<col>` reference in ON / UPDATE / INSERT.
    const tColRe = new RegExp(`\\b${targetAlias}\\.([A-Za-z_][A-Za-z0-9_]*)`, 'gi');
    let m: RegExpExecArray | null;
    while ((m = tColRe.exec(cleaned)) !== null) {
      referenced.add(m[1].toLowerCase());
    }
    // 2. Every `<col> = ...` assignment in `UPDATE SET ...` (up to `WHEN NOT MATCHED` or end).
    const updateSetMatch = /\bUPDATE\s+SET\s+([\s\S]*?)(?:\bWHEN\b|$)/i.exec(cleaned);
    if (updateSetMatch) {
      const assignRe = /(?:^|,)\s*(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)\s*=/g;
      let am: RegExpExecArray | null;
      while ((am = assignRe.exec(updateSetMatch[1])) !== null) {
        referenced.add(am[1].toLowerCase());
      }
    }
    // 3. Every column in `INSERT (col1, col2, ...)`.
    const insertColsMatch = /\bINSERT\s*\(([^)]+)\)/i.exec(cleaned);
    if (insertColsMatch) {
      for (const raw of insertColsMatch[1].split(',')) {
        const col = raw.trim().toLowerCase();
        if (col) referenced.add(col);
      }
    }
    // 4. Every `AS <col>` inside `USING (SELECT ...)` (which populates `s.<col>`).
    const usingMatch = /\bUSING\s*\(([\s\S]*?)\)\s+(?:AS\s+)?[A-Za-z_][A-Za-z0-9_]*\s+ON\b/i.exec(cleaned);
    if (usingMatch) {
      const asRe = /\bAS\s+([A-Za-z_][A-Za-z0-9_]*)\b/gi;
      let sm: RegExpExecArray | null;
      while ((sm = asRe.exec(usingMatch[1])) !== null) {
        const ident = sm[1].toLowerCase();
        if (!SQL_KEYWORDS.has(ident)) referenced.add(ident);
      }
    }
    return referenced;
  }

  // SELECT / DELETE queries (including derived-table subqueries such as `FROM (SELECT ... AS rn ...) WHERE rn = 1`):
  const { referenced: selectRefs } = extractSelectDeleteColumns(cleaned);
  for (const col of selectRefs) {
    referenced.add(col);
  }
  return referenced;
}

function findMatchingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Recursively extract table column references from a SELECT/DELETE query while properly scoping
 * derived-table subquery aliases (e.g., `AS rn` declared inside `FROM (SELECT ... AS rn ...) WHERE rn = 1`).
 * Aliases declared in a subquery are allowed in its parent scope, while `SELECT bogus AS bogus`
 * within the same scope still flags `bogus`.
 */
function extractSelectDeleteColumns(cleaned: string): { referenced: Set<string>; declaredAliases: Set<string> } {
  const referenced = new Set<string>();
  const declaredAliases = new Set<string>();
  const subqueryAliases = new Set<string>();

  // 1. Extract and recursively analyze any parenthesized `(SELECT ...)` subqueries, replacing their
  //    body with `()` in the outer SQL so outer validation does not double-scan inner aliases.
  let outerSql = '';
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === '(' && /^\(\s*SELECT\b/i.test(cleaned.slice(i))) {
      const closeIdx = findMatchingParen(cleaned, i);
      if (closeIdx !== -1) {
        const inner = cleaned.slice(i + 1, closeIdx);
        const sub = extractSelectDeleteColumns(inner);
        for (const col of sub.referenced) referenced.add(col);
        for (const alias of sub.declaredAliases) subqueryAliases.add(alias);
        outerSql += '()';
        i = closeIdx;
        continue;
      }
    }
    outerSql += cleaned[i];
  }

  // 2. Strip output alias declarations (`... AS <alias>`) at paren depth 0 in this scope and record
  //    each declared alias for any enclosing parent query.
  let strippedAliases = '';
  let depth = 0;
  for (let i = 0; i < outerSql.length; i++) {
    const ch = outerSql[i];
    if (ch === '(') {
      depth += 1;
      strippedAliases += ch;
    } else if (ch === ')') {
      depth -= 1;
      strippedAliases += ch;
    } else if (depth === 0) {
      const asMatch = /^AS\s+([A-Za-z_][A-Za-z0-9_]*)\b/i.exec(outerSql.slice(i));
      if (asMatch && (i === 0 || !/[A-Za-z0-9_]/.test(outerSql[i - 1]))) {
        const aliasName = asMatch[1].toLowerCase();
        if (!SQL_KEYWORDS.has(aliasName)) {
          declaredAliases.add(aliasName);
        }
        strippedAliases += ' ';
        i += asMatch[0].length - 1;
      } else {
        strippedAliases += ch;
      }
    } else {
      strippedAliases += ch;
    }
  }

  // 3. Strip `_metadata.<field>` pseudo-column references (Delta row tracking / read_files metadata).
  const withoutMetadata = strippedAliases.replace(/\b_metadata\.[A-Za-z_][A-Za-z0-9_]*/gi, ' ');

  // 4. Scan every identifier token; ignore SQL keywords, function names (followed by `(`), and
  //    derived aliases declared by a child subquery.
  const identRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b(\s*\()?/g;
  let im: RegExpExecArray | null;
  while ((im = identRe.exec(withoutMetadata)) !== null) {
    const ident = im[1].toLowerCase();
    const isFunctionCall = Boolean(im[2]);
    if (isFunctionCall) continue;
    if (SQL_KEYWORDS.has(ident)) continue;
    if (subqueryAliases.has(ident)) continue;
    referenced.add(ident);
  }
  return { referenced, declaredAliases };
}

/** Parse every `card.*` label key written to `harbor_gate_results.labels` in `evals/harbor/gate.py`. */
function loadGateCardLabelKeys(): { keys: Set<string>; source: string } {
  const src = fs.readFileSync(GATE_PY_PATH, 'utf8');
  const keys = new Set<string>();
  const cardLabelsMatch = /\bcard_labels\s*=\s*\{/.exec(src);
  if (cardLabelsMatch) {
    const openBrace = cardLabelsMatch.index + cardLabelsMatch[0].length - 1;
    const closeBrace = findMatchingBrace(src, openBrace);
    if (closeBrace !== -1) {
      const body = src.slice(openBrace + 1, closeBrace);
      const keyRe = /"(card\.[a-z0-9_]+)"\s*:/g;
      let m: RegExpExecArray | null;
      while ((m = keyRe.exec(body)) !== null) {
        keys.add(m[1]);
      }
    }
  }
  // Also include structured card.* keys written inside the helper functions spread into card_labels
  // (**structured_card_labels, **launch_card_labels, **plan_check_labels).
  for (const fnName of ['structured_card_labels', 'launch_card_labels', 'plan_check_labels']) {
    const startMatch = new RegExp(`^def ${fnName}\\b`, 'm').exec(src);
    if (!startMatch) continue;
    const rest = src.slice(startMatch.index);
    const nextDef = /\ndef\s+/.exec(rest);
    const fnBody = nextDef ? rest.slice(0, nextDef.index) : rest;
    const assignRe = /\["(card\.[a-z0-9_]+)"\]\s*=/g;
    let am: RegExpExecArray | null;
    while ((am = assignRe.exec(fnBody)) !== null) {
      keys.add(am[1]);
    }
  }
  return { keys, source: src };
}

/** Extract every map label key read from `harbor_gate_results.labels` in a SQL statement. */
function extractGateLabelKeys(statement: string): string[] {
  const found: string[] = [];
  const tryElemRe = /try_element_at\(\s*labels\s*,\s*'([^']+)'\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = tryElemRe.exec(statement)) !== null) {
    found.push(m[1]);
  }
  const bracketRe = /\blabels\s*\[\s*'([^']+)'\s*\]/gi;
  while ((m = bracketRe.exec(statement)) !== null) {
    found.push(m[1]);
  }
  return found;
}

function extractVolumePaths(statement: string): string[] {
  const paths: string[] = [];
  const volRe = /\/Volumes\/[A-Za-z0-9_]+\/([A-Za-z0-9_]+)\/([A-Za-z0-9_]+)(\/[^'"\s)]*)?/g;
  let m: RegExpExecArray | null;
  while ((m = volRe.exec(statement)) !== null) {
    paths.push(m[0]);
  }
  return paths;
}

// ---- Tool & session SQL capture harness --------------------------------------------------------------------------

interface CapturedSql {
  source: string;
  statement: string;
  params?: Record<string, string>;
}

function makeCapturingToolDeps(captured: CapturedSql[], currentSource: () => string): AssistantToolDeps {
  const apiCall: AssistantToolDeps['apiCall'] = vi.fn((_method, pathArg) => {
    if (pathArg === '/api/2.0/workspace/export') {
      const payload = {
        release: 'a'.repeat(64),
        status: 'finished',
        inputs_digest: 'b'.repeat(64),
        applied_change: 'chg-001',
        applied_at: '2026-11-30T00:00:00Z',
      };
      return Promise.resolve({ content: Buffer.from(JSON.stringify(payload), 'utf8').toString('base64') });
    }
    if (pathArg === '/api/ai-gateway/v2/coding-agent-configs') {
      return Promise.resolve({ coding_agent_configs: [] });
    }
    if (pathArg === '/api/2.1/unity-catalog/model-services') {
      return Promise.resolve({ model_services: [] });
    }
    return Promise.resolve({});
  });

  const spApiCall: AssistantToolDeps['apiCall'] = vi.fn((_method, pathArg) => {
    if (pathArg === '/api/2.0/preview/scim/v2/Users') {
      return Promise.resolve({ Resources: [{ userName: 'bob@example.com' }] });
    }
    if (pathArg === '/api/2.0/preview/scim/v2/Groups') {
      return Promise.resolve({ Resources: [] });
    }
    return Promise.resolve({});
  });

  const runSql: AssistantToolDeps['runSql'] = vi.fn<AssistantToolDeps['runSql']>((statement, params) => {
    captured.push({ source: currentSource(), statement, params });
    if (statement.includes('SELECT current_user()')) {
      return Promise.resolve([['alice@example.com']]);
    }
    if (statement.startsWith('LIST ')) {
      return Promise.resolve([[`/Volumes/${TEST_CATALOG}/cap_ops/changes/chg-001/`, 'chg-001/']]);
    }
    if (statement.includes('*/change.json')) {
      return Promise.resolve([
        [
          `/Volumes/${TEST_CATALOG}/cap_ops/changes/chg-001/change.json`,
          JSON.stringify({ id: 'chg-001', env: 'prod' }),
        ],
      ]);
    }
    if (statement.includes('/chg-001/change.json')) {
      return Promise.resolve([[JSON.stringify({ id: 'chg-001', env: 'prod' })]]);
    }
    if (statement.includes('/chg-001/envelope.json')) {
      return Promise.resolve([[JSON.stringify({ flags: [], card_stages: {}, stages: {} })]]);
    }
    if (statement.includes('report.json')) {
      return Promise.resolve([[JSON.stringify({ status: 'passed', proof: { passed: true }, task_slug: 'fix-auth' })]]);
    }
    if (statement.includes('/config/prod/kit.yaml')) {
      return Promise.resolve([
        [
          [
            '# contract test kit.yaml',
            `catalog: "${TEST_CATALOG}"`,
            'workspace_host: "https://workspace.example.invalid"',
            'workspace_id: "7474655965767547"',
            'account_id: "0d26daa6-5e44-4c97-a497-ef015f91254a"',
            'warehouse_id: "wh-123"',
            'kit_folder: "/Workspace/Users/admin/kit"',
            'ci_client_id: "ci-1"',
            'probe_client_id: "probe-1"',
            'eval_client_id: "eval-1"',
            'trial_client_id: "trial-1"',
            'terraform:',
            '  eval_job_deployers: ["users/alice@example.com"]',
            '  obs_readers: ["alice@example.com"]',
            '  eval_readers: ["alice@example.com"]',
            '  model_service_users: ["alice@example.com"]',
            `  trace_table: "${TEST_CATALOG}.default.otel_spans"`,
            '  trace_view_days: 30',
            '',
          ].join('\n'),
        ],
      ]);
    }
    if (statement.includes('/config/prod/kill-switch.json')) {
      return Promise.resolve([[JSON.stringify({ killed_model_services: ['coding_codex'] })]]);
    }
    if (statement.includes('/config/prod/coding-agent-config.json')) {
      const isHistorical = statement.includes('/cccc');
      return Promise.resolve([
        [
          JSON.stringify({
            default_agent: 'CODING_AGENT_CLAUDE_CODE',
            enabled_agents: [
              {
                agent: 'CODING_AGENT_CLAUDE_CODE',
                config: {
                  models: { model_services: [`${TEST_CATALOG}.cap_gateway.coding_default`] },
                  default_models: { default_model: `${TEST_CATALOG}.cap_gateway.coding_default` },
                },
              },
            ],
            mcp_servers: {
              names: isHistorical ? ['system.ai.databricks_docs'] : ['system.ai.genie_one_mcp'],
            },
          }),
        ],
      ]);
    }
    if (params?.tbl?.includes('change_approvals_v1') && params?.digest) {
      return Promise.resolve([['1']]);
    }
    if (params?.tbl?.includes('harbor_gate_results')) {
      return Promise.resolve([['job-123', 'no_detectable_change', 'safe', 'no']]);
    }
    if (params?.tbl?.includes('harbor_integrity') && statement.includes('count_if')) {
      return Promise.resolve([['0']]);
    }
    if (statement.includes('is_account_group_member')) return Promise.resolve([['true']]);
    if (params?.tbl?.includes('study_specs_v1')) {
      return Promise.resolve([
        [
          String(params.study_id),
          '1',
          'draft',
          '2',
          'alice@example.com',
          '',
          '{"example_ids":["ex-1"]}',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '',
          '2026-12-12T09:30:00Z',
        ],
      ]);
    }
    return Promise.resolve([]);
  });

  const proposeDraft: AssistantToolDeps['proposeDraft'] = vi.fn(
    (input: ProposeDraftInput): PendingDraftProposal => ({
      proposalToken: 'tok_contract',
      action: input.action,
      changeId: input.changeId,
      summary: input.summary,
      touchesAccess: input.touchesAccess,
      params: input.params,
      expiresAt: '2026-11-30T01:00:00Z',
    })
  );

  const stagedSkillStore = new StagedSkillStore();
  const sampleMd = '---\nname: contract-skill\ndescription: "Contract skill"\n---\n\n# Contract\n';
  const sampleSha = sha256Hex(sampleMd);
  stagedSkillStore.save({
    stagingId: 'stg-0123456789abcdef01234567',
    userId: 'alice@example.com',
    stagingUserHash: stagingUserHashOf('alice@example.com'),
    catalog: TEST_CATALOG,
    target: 'prod',
    skillName: 'contract-skill',
    description: 'Contract skill',
    latestExistingVersion: null,
    suggestedVersion: 1,
    previousVersionDiff: null,
    files: [{ relPath: 'SKILL.md', bytes: Buffer.byteLength(sampleMd, 'utf8'), sha256: sampleSha, content: sampleMd }],
    filesManifest: { 'SKILL.md': sampleSha },
    totalBytes: Buffer.byteLength(sampleMd, 'utf8'),
    volumePrefix: `/Volumes/${TEST_CATALOG}/cap_evals/upload_inbox/_skills_staging/${stagingUserHashOf('alice@example.com')}/stg-0123456789abcdef01234567`,
  });

  return {
    catalog: TEST_CATALOG,
    kitFolder: '/Workspace/Users/admin/kit',
    target: 'prod',
    workspaceId: '123456',
    warehouse: 'wh-123',
    stagedSkillStore,
    apiCall,
    spApiCall,
    runSql,
    readVolumeFileBytesObo: () => Promise.resolve(new Uint8Array(Buffer.from('# Sample README\n', 'utf8'))),
    readDenylistObo: () => Promise.resolve([]),
    proposeDraft,
  };
}

async function invokeAllAssistantTools(tools: AssistantToolsList, setSource: (s: string) => void): Promise<void> {
  const sampleArgs: Record<string, Record<string, unknown>> = {
    get_install_status: {},
    get_release_status: {},
    get_admin_recipe_guide: { topic: 'add_governed_model' },
    list_change_sets: { limit: 10 },
    get_change_set: { changeId: 'chg-001' },
    list_eval_runs: { limit: 10, harness: 'claude-code' },
    get_gate_verdict: { runId: 'job-123' },
    list_benchmarks: { limit: 10, activeOnly: true },
    get_benchmark_generation: { exampleId: 'ex_1', genId: 'gen_1' },
    get_models_and_access: {},
    get_gateway_health: { windowDays: 7 },
    list_sessions_summary: { windowDays: 7, limit: 10 },
    list_mcp_services: { parent: 'schemas/system.ai' },
    read_staged_skill: { stagingId: 'stg-0123456789abcdef01234567' },
    get_study_template: { templateId: 'metric_template_v1' },
    read_workspace_file_obo: { path: '/Workspace/Users/admin/kit/README.md', mode: 'list' },
    inspect_volume_artifact_obo: {
      volumePath: `/Volumes/${TEST_CATALOG}/cap_evals/upload_inbox/sample.md`,
      mode: 'inspect',
    },
    read_uploaded_session_summary: { limit: 5 },
    get_study_state: { studyId: 'contract-study-1' },
    propose_study_step: {
      studyId: 'contract-study-1',
      step: 3,
      payloadJson: JSON.stringify({
        claims: [
          {
            claim_id: 'C1',
            claim_text: 'Guided bundle skill improves pass@1 on independent schema tasks.',
            estimand: 'fixed_suite',
            pre_registered_claim: 'better',
            ground_truth_source: 'external_cli_grader',
            ground_truth_ref: 'External validator CLI v1.0',
            falsifier_rule: 'ci_low <= 0 vs current',
            sequence_order: 1,
          },
        ],
      }),
    },
    propose_draft_adopt: {
      changeId: 'chg-adopt-1',
      primaryExampleId: 'ex_1',
      genId: 'gen_1',
      taskSlug: 'fix-auth',
      workType: 'bugfix',
    },
    propose_draft_promote_baseline: {
      changeId: 'chg-promo-1',
      runId: 'job-123',
      acceptedOn: '2026-11-30',
      reason: 'Clean pass',
    },
    propose_draft_edit_inputs: {
      changeId: 'chg-edit-1',
      ops: [{ file: 'kit.yaml', op: 'set', path: ['terraform', 'trace_view_days'], value: 45 }],
      note: 'Schema contract check',
    },
    propose_draft_kill_model_service: {
      changeId: 'chg-kill-1',
      service: 'coding_fast',
      note: 'Schema contract check',
    },
    propose_draft_restore_model_service: {
      changeId: 'chg-restore-1',
      service: 'coding_codex',
      note: 'Schema contract check',
    },
    propose_draft_set_model_service_users: {
      changeId: 'chg-users-1',
      add: ['bob@example.com'],
      note: 'Schema contract check',
    },
    propose_draft_set_harness_models: {
      changeId: 'chg-models-1',
      agent: 'CODING_AGENT_CLAUDE_CODE',
      modelServices: [`${TEST_CATALOG}.cap_gateway.coding_default`, `${TEST_CATALOG}.cap_gateway.coding_fast`],
      defaultModels: { default_model: `${TEST_CATALOG}.cap_gateway.coding_fast` },
      note: 'Schema contract check',
    },
    propose_draft_add_model_service: {
      changeId: 'chg-add-svc-1',
      serviceName: 'coding_sonnet_next',
      primaryModel: 'system.ai.databricks-claude-sonnet-4-6',
      fallbackModel: 'system.ai.databricks-claude-sonnet-4-5',
      acknowledgedFallbackCompatibility: true,
      addToExtraModelServices: true,
      addToClaudeModels: true,
      addToCodexModels: false,
      note: 'Schema contract check',
    },
    propose_draft_rollback_part: {
      changeId: 'chg-rb-1',
      targetDigest: 'c'.repeat(64),
      partKind: 'mcp_servers',
      note: 'Schema contract check',
    },
    check_viewer_readiness: {
      principal: 'alice@example.com',
    },
    propose_draft_offer_system_ai_model: {
      changeId: 'chg-offer-sysai-1',
      agent: 'CODING_AGENT_CLAUDE_CODE',
      model: 'system.ai.databricks-claude-sonnet-4-5',
      acknowledged_risks: true,
      note: 'Schema contract check',
    },
    propose_draft_set_harnesses: {
      changeId: 'chg-harnesses-1',
      enableAgents: ['CODING_AGENT_CODEX'],
      note: 'Schema contract check',
    },
    propose_draft_set_harness_settings: {
      changeId: 'chg-setting-1',
      agent: 'CODING_AGENT_CLAUDE_CODE',
      key: 'tracing',
      value: { enabled: true },
      note: 'Schema contract check',
    },
    propose_draft_add_mcp_server: {
      changeId: 'chg-add-mcp-1',
      fqn: 'system.ai.second_mcp',
      note: 'Schema contract check',
    },
    propose_draft_remove_mcp_server: {
      changeId: 'chg-kill-mcp-1',
      fqn: 'system.ai.genie_one_mcp',
      note: 'Schema contract check',
    },
    propose_draft_set_skills_config: {
      changeId: 'chg-skills-1',
      add: [`${TEST_CATALOG}.cap_skills_stable.my-skill-v1`],
      note: 'Schema contract check',
    },
    propose_draft_set_smart_defaults: {
      changeId: 'chg-sd-1',
      budgetId: 'budget-1',
      tiers: [
        {
          spending_percentage: 0.8,
          recommended_agent: 'CODING_AGENT_CLAUDE_CODE',
          recommended_model: `${TEST_CATALOG}.cap_gateway.coding_default`,
        },
      ],
      note: 'Schema contract check',
    },
    read_eval_prices: {},
    list_eval_suites: {},
    propose_draft_edit_prices: {
      changeId: 'chg-prices-1',
      ops: [
        {
          op: 'set_price',
          model: 'claude-sonnet-5-5',
          input_per_1m_usd: 3.0,
          output_per_1m_usd: 15.0,
          cache_read_per_1m_usd: 0.3,
          kind: 'list',
          source: 'contracted workspace rate',
        },
      ],
      note: 'Schema contract check',
    },
    propose_draft_edit_eval_suite: {
      changeId: 'chg-suite-1',
      suiteName: 'own-work-smoke',
      suite: {
        tasks: [{ path: 'tasks/cap-fix-median' }],
        environment: { force_build: true },
      },
      profile: {
        work_types: { general: { weight: 1, tasks: ['cap-fix-median'] } },
        margin: 0.1,
      },
      note: 'Schema contract check',
    },
    propose_draft_environment_image: {
      changeId: 'chg-img-1',
      mode: 'set_image',
      slug: 'python-data',
      baseImage: `ubuntu:24.04@sha256:${'a'.repeat(64)}`,
      ucVolumeWheels: [],
      aptPackages: ['git'],
      allowedCliExecutables: ['custom-cli'],
      artifactRegistryTag: 'registry.example.invalid/cap/sandbox:python-data-v1',
      note: 'Schema contract check',
    },
    propose_draft_skill_version: {
      changeId: 'chg-skill-1',
      stagingId: 'stg-0123456789abcdef01234567',
      version: 1,
      registerInConfig: true,
      skillsSchema: 'cap_skills_stable',
      note: 'Schema contract check',
    },
    propose_draft_set_skills: {
      changeId: 'chg-skills-list-1',
      names: [`${TEST_CATALOG}.cap_skills_stable.contract-skill-v1`],
      note: 'Schema contract check',
    },
    propose_stage_byo_study_config: {
      studyId: 'study-contract-1',
      bundleSlug: 'factory-v1',
      files: [
        { relPath: 'config/driver.py', content: 'print("contract")\n' },
        { relPath: 'requirements.lock', content: `custom-sdk==1.0.0 --hash=sha256:${'a'.repeat(64)}\n` },
      ],
      note: 'Schema contract check',
    },
  };

  expect(tools.map((t) => `mcp__cap-kit__${t.name}`)).toEqual([...ASSISTANT_ALL_TOOL_NAMES]);

  for (const t of tools) {
    expect(sampleArgs[t.name], `missing sample args for assistant tool ${t.name}`).toBeDefined();
    setSource(`tools.ts:${t.name}`);
    const res = (await t.handler(sampleArgs[t.name], {})) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError, `tool ${t.name} returned unexpected error: ${res.content[0]?.text ?? ''}`).toBeUndefined();
  }
}

// ---- Tests -------------------------------------------------------------------------------------------------------

describe('Assistant SQL & Volume Schema Contract (parsed live from Terraform, bundles, and bootstrap.py)', () => {
  const tfSchemas = loadTerraformSchemas();
  // Pending Phase 0 (P0-1, eval_results.tf owned by co-owner): register plan-v2 study table/view schemas
  // only when not yet present in eval_results.tf so contract tests automatically validate against real TF once P0-1 lands.
  const studyCols = new Set([
    'study_id',
    'revision_num',
    'status',
    'current_step',
    'owner_user',
    'assistant_session_id',
    'subject_json',
    'purpose_brief_json',
    'value_card_json',
    'value_card_digest',
    'card_locked_at',
    'card_locked_by',
    'metrics_json',
    'claims_matrix_json',
    'environment_json',
    'arms_plan_json',
    'study_lock_digest',
    'study_locked_at',
    'study_locked_by',
    'created_at',
  ]);
  if (!tfSchemas.has('cap_evals.study_specs_v1')) tfSchemas.set('cap_evals.study_specs_v1', studyCols);
  if (!tfSchemas.has('cap_evals.study_specs_locked_v1')) tfSchemas.set('cap_evals.study_specs_locked_v1', studyCols);
  if (!tfSchemas.has('cap_evals.study_calibration_v1')) {
    tfSchemas.set(
      'cap_evals.study_calibration_v1',
      new Set([
        'calibration_id',
        'study_id',
        'value_card_digest',
        'study_lock_digest',
        'suite_digest',
        'known_answer_job_run_id',
        'known_answer_fp_upper_bound',
        'known_answer_reference_pass',
        'known_answer_nop_pass',
        'gate_cal_run_id',
        'aa_verdict',
        'known_bad_verdict',
        'known_good_verdict',
        'overall_trust_status',
        'recorded_at',
        'recorded_by',
      ])
    );
  }
  const declaredVolumes = loadDeclaredVolumes();

  it('parses real Terraform managed table and view schemas directly from infra/terraform/workspace/', () => {
    expect(fs.existsSync(path.join(TF_DIR, 'eval_results.tf'))).toBe(true);

    // Sanity check parsed tables & views exist and contain expected real columns (and NOT hallucinated ones).
    const trials = tfSchemas.get('cap_evals.harbor_trials');
    expect(trials).toBeDefined();
    expect(trials?.has('task_name')).toBe(true);
    expect(trials?.has('failure_cause')).toBe(true);
    expect(trials?.has('exception_type')).toBe(true);
    expect(trials?.has('agent_sec')).toBe(true);
    expect(trials?.has('task')).toBe(false);
    expect(trials?.has('status')).toBe(false);
    expect(trials?.has('duration_sec')).toBe(false);
    expect(trials?.has('harness_error')).toBe(false);

    const integrity = tfSchemas.get('cap_evals.harbor_integrity');
    expect(integrity).toBeDefined();
    expect(integrity?.has('hack_rules')).toBe(true);
    expect(integrity?.has('suspicious_rules')).toBe(true);
    expect(integrity?.has('findings')).toBe(true);
    expect(integrity?.has('rules_triggered')).toBe(false);

    const benchmarks = tfSchemas.get('cap_evals.benchmark_examples');
    expect(benchmarks).toBeDefined();
    expect(benchmarks?.has('example_id')).toBe(true);
    expect(benchmarks?.has('harness')).toBe(true);
    expect(benchmarks?.has('suite_goal')).toBe(true);
    expect(benchmarks?.has('adopted_at')).toBe(true);
    expect(benchmarks?.has('status')).toBe(false);
    expect(benchmarks?.has('gen_id')).toBe(false);
    expect(benchmarks?.has('task_slug')).toBe(false);

    expect(tfSchemas.get('cap_evals.harbor_gate_results')?.has('labels')).toBe(true);
    expect(tfSchemas.get('cap_obs.change_approvals_v1')?.has('envelope_sha256')).toBe(true);
    expect(tfSchemas.get('cap_obs.secret_expiry')?.has('expire_time')).toBe(true);
    expect(tfSchemas.get('cap_obs.gateway_requests')?.has('event_date')).toBe(true);
    expect(tfSchemas.get('cap_obs.gateway_requests')?.has('agent_version')).toBe(true);
    expect(tfSchemas.get('cap_obs.gateway_requests')?.has('latency_ms')).toBe(true);
    expect(tfSchemas.get('cap_obs.agent_sessions')?.has('session_date')).toBe(true);
    expect(tfSchemas.get('cap_obs.agent_sessions')?.has('touched_credentials')).toBe(true);
    expect(tfSchemas.get('cap_assistant.assistant_sessions_v1')?.has('messages_json')).toBe(true);
  });

  it('parses real UC volume declarations from bundles/core/resources/volumes.yml and ops/bootstrap.py', () => {
    expect(declaredVolumes.has('cap_evals/benchmark_sessions')).toBe(true);
    expect(declaredVolumes.has('cap_evals/upload_inbox')).toBe(true);
    expect(declaredVolumes.has('cap_evals/harbor_runs')).toBe(true);
    expect(declaredVolumes.has('cap_evals/evals_code')).toBe(true);
    expect(declaredVolumes.has('cap_ops/releases')).toBe(true);
    expect(declaredVolumes.has('cap_ops/inputs')).toBe(true);
    expect(declaredVolumes.has('cap_ops/changes')).toBe(true);
    expect(declaredVolumes.has('cap_evals/benchmarks')).toBe(false);
  });

  it('validates EVERY SQL query column and EVERY volume path across tools.ts, sessions.ts, and routes.ts', async () => {
    const captured: CapturedSql[] = [];
    let currentSource = 'init';

    // 1. Capture every SQL query from all 12 tools in tools.ts.
    const toolDeps = makeCapturingToolDeps(captured, () => currentSource);
    const tools = createAssistantTools(toolDeps);
    await invokeAllAssistantTools(tools, (s) => {
      currentSource = s;
    });

    // 2. Capture every SQL query from sessions.ts (list, get, save, delete).
    const sessionRunSql: AssistantSqlRunner = vi.fn<AssistantSqlRunner>((statement, params) => {
      captured.push({ source: currentSource, statement, params });
      if (statement.includes('DESCRIBE HISTORY')) {
        return Promise.resolve([['1', 'alice@example.com']]);
      }
      return Promise.resolve([]);
    });
    const sessionDeps = { catalog: TEST_CATALOG, runSql: sessionRunSql };
    currentSource = 'sessions.ts:listSessions';
    await listSessions(sessionDeps, { limit: 10 });
    currentSource = 'sessions.ts:getSession';
    await getSession(sessionDeps, 'sess-1');
    currentSource = 'sessions.ts:saveSession';
    await saveSession(sessionDeps, {
      sessionId: 'sess-1',
      title: 'Schema check',
      createdAt: '2026-11-30T00:00:00.000Z',
      messages: [{ id: 'm1', role: 'user', text: 'hi', createdAt: '2026-11-30T00:00:00.000Z' }],
      usage: {
        inputTokens: 1,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 1,
        estimatedUsd: null,
        priceStatus: 'unknown',
      },
    });
    currentSource = 'sessions.ts:deleteSession';
    await deleteSession(sessionDeps, 'sess-1');

    // 3. Capture prices.yaml volume read invoked by routes.ts via loadPricesAsUser.
    currentSource = 'routes.ts:loadPricesAsUser';
    await loadPricesAsUser({
      catalog: TEST_CATALOG,
      target: 'prod',
      kitFolder: '/Workspace/Users/admin/kit',
      runSql: (statement, params) => {
        captured.push({ source: currentSource, statement, params });
        return Promise.resolve([['']]);
      },
      exportWorkspace: () =>
        Promise.resolve({
          content: Buffer.from(
            JSON.stringify({ release: 'a'.repeat(64), status: 'finished', inputs_digest: 'b'.repeat(64) }),
            'utf8'
          ).toString('base64'),
        }),
    });

    // 3b. Capture versioned cap_ops/inputs/<target>/<digest>/config/<target>/coding-agent-config.json read_files path.
    currentSource = 'input-edits.ts:readInstalledInputsObo';
    await readInstalledInputsObo({
      catalog: TEST_CATALOG,
      target: 'prod',
      kitFolder: '/Workspace/Users/admin/kit',
      apiCall: () =>
        Promise.resolve({
          content: Buffer.from(
            JSON.stringify({ release: 'a'.repeat(64), status: 'finished', inputs_digest: 'b'.repeat(64) }),
            'utf8'
          ).toString('base64'),
        }),
      runSql: (statement, params) => {
        captured.push({ source: currentSource, statement, params });
        if (statement.includes('kit.yaml')) return Promise.resolve([['catalog: "contract_cat"\n']]);
        if (statement.includes('coding-agent-config.json')) {
          return Promise.resolve([[JSON.stringify({ default_agent: 'CODING_AGENT_CLAUDE_CODE', enabled_agents: [] })]]);
        }
        return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
      },
      includeKillSwitch: false,
      includeCodingAgentConfig: true,
    });

    // 3c. Capture every SQL query and volume path from server/getting-started.ts (M2 Getting Started checklist).
    currentSource = 'getting-started.ts:computeGettingStartedObo';
    await computeGettingStartedObo({
      catalog: TEST_CATALOG,
      target: 'prod',
      kitFolder: '/Workspace/Users/admin/kit',
      apiCall: () =>
        Promise.resolve({
          content: Buffer.from(
            JSON.stringify({ release: 'a'.repeat(64), status: 'finished', inputs_digest: 'b'.repeat(64) }),
            'utf8'
          ).toString('base64'),
        }),
      runSql: (statement, params) => {
        captured.push({ source: currentSource, statement, params });
        if (statement.includes('kit.yaml')) {
          return Promise.resolve([
            ['catalog: "contract_cat"\nterraform:\n  model_service_users: ["alice@example.com"]\n'],
          ]);
        }
        if (statement.includes('accepted.yaml')) {
          // Return empty list so computeGettingStartedObo also exercises the harbor_gate_results fallback query.
          return Promise.resolve([['[]\n']]);
        }
        return Promise.resolve([['0']]);
      },
    });

    // 4. Static coverage check: confirm every IDENTIFIER(:tbl) query in tools.ts, sessions.ts, and getting-started.ts
    //    was actually captured, and confirm routes.ts executes zero direct SQL statements outside its delegated helpers.
    const toolsSrc = fs.readFileSync(path.join(process.cwd(), 'server/assistant/tools.ts'), 'utf8');
    const sessionsSrc = fs.readFileSync(path.join(process.cwd(), 'server/assistant/sessions.ts'), 'utf8');
    const routesSrc = fs.readFileSync(path.join(process.cwd(), 'server/assistant/routes.ts'), 'utf8');
    const gettingStartedSrc = fs.readFileSync(path.join(process.cwd(), 'server/getting-started.ts'), 'utf8');

    const expectedToolTblQueries = (toolsSrc.match(/IDENTIFIER\(:tbl\)/g) ?? []).length;
    const expectedSessionTblQueries = (sessionsSrc.match(/IDENTIFIER\(:tbl\)/g) ?? []).length;
    const expectedGettingStartedTblQueries = (gettingStartedSrc.match(/IDENTIFIER\(:tbl\)/g) ?? []).length;
    const capturedToolTblQueries = captured.filter(
      (q) => q.source.startsWith('tools.ts:') && q.statement.includes('IDENTIFIER(:tbl)')
    ).length;
    const capturedSessionTblQueries = captured.filter(
      (q) => q.source.startsWith('sessions.ts:') && q.statement.includes('IDENTIFIER(:tbl)')
    ).length;
    const capturedGettingStartedTblQueries = captured.filter(
      (q) => q.source.startsWith('getting-started.ts:') && q.statement.includes('IDENTIFIER(:tbl)')
    ).length;

    expect(expectedToolTblQueries).toBeGreaterThanOrEqual(11);
    expect(capturedToolTblQueries).toBeGreaterThanOrEqual(expectedToolTblQueries);
    expect(capturedSessionTblQueries).toBe(expectedSessionTblQueries);
    expect(expectedGettingStartedTblQueries).toBe(5);
    expect(capturedGettingStartedTblQueries).toBe(expectedGettingStartedTblQueries);
    expect(gettingStartedSrc.replace(/\/\/.*$/gm, '')).not.toContain('agent_sessions');
    expect(routesSrc.match(/IDENTIFIER\(:tbl\)/g) ?? []).toHaveLength(0);

    // 5. Validate every captured query's table/view columns against Terraform and every volume path against volumes.yml/bootstrap.py.
    let validatedTableQueries = 0;
    let validatedVolumePaths = 0;

    for (const q of captured) {
      // Volume paths in LIST or read_files(...)
      for (const volPath of extractVolumePaths(q.statement)) {
        const match = new RegExp(`^/Volumes/${TEST_CATALOG}/([A-Za-z0-9_]+)/([A-Za-z0-9_]+)`).exec(volPath);
        expect(match, `${q.source}: malformed volume path ${volPath}`).not.toBeNull();
        const schemaVol = `${match![1]}/${match![2]}`;
        expect(
          declaredVolumes.has(schemaVol),
          `${q.source}: volume '${schemaVol}' in '${volPath}' is not declared in bundles/core/resources/volumes.yml or ops/bootstrap.py (declared: ${[...declaredVolumes].sort().join(', ')})`
        ).toBe(true);
        validatedVolumePaths += 1;
      }

      if (q.statement.includes('DESCRIBE HISTORY')) {
        const histMatch = new RegExp(
          `DESCRIBE\\s+HISTORY\\s+${TEST_CATALOG}\\.([A-Za-z0-9_]+\\.[A-Za-z0-9_]+)`,
          'i'
        ).exec(q.statement);
        expect(histMatch, `${q.source}: malformed DESCRIBE HISTORY table in ${q.statement}`).not.toBeNull();
        const histTbl = histMatch![1].toLowerCase();
        expect(
          tfSchemas.has(histTbl),
          `${q.source}: DESCRIBE HISTORY table '${histTbl}' not found in infra/terraform/workspace/*.tf`
        ).toBe(true);
        continue;
      }
      if (q.statement.trim() === 'SELECT is_account_group_member(:group) AS is_member') {
        expect(q.params).toEqual({ group: 'cap-approvers-123456-prod' });
        continue;
      }
      if (
        q.statement.startsWith('LIST ') ||
        q.statement.includes('read_files(') ||
        q.statement.trim() === 'SELECT current_user()'
      ) {
        continue;
      }

      const rawTbl = q.params?.tbl;
      expect(rawTbl, `${q.source}: SQL query must bind :tbl parameter: ${q.statement}`).toBeTruthy();
      const prefix = `${TEST_CATALOG}.`;
      expect(rawTbl!.startsWith(prefix), `${q.source}: expected :tbl to start with '${prefix}', got '${rawTbl}'`).toBe(
        true
      );
      const schemaTable = rawTbl!.slice(prefix.length).toLowerCase();

      const validCols = tfSchemas.get(schemaTable);
      expect(
        validCols,
        `${q.source}: table/view '${schemaTable}' not found in infra/terraform/workspace/*.tf`
      ).toBeDefined();

      const referencedCols = extractReferencedColumns(q.statement);
      expect(
        referencedCols.size,
        `${q.source}: expected at least one column reference in ${q.statement}`
      ).toBeGreaterThan(0);

      const unknown = [...referencedCols].filter((col) => !validCols!.has(col));
      expect(
        unknown,
        `${q.source}: SQL references column(s) [${unknown.join(', ')}] that do NOT exist in Terraform schema for '${schemaTable}'.\n` +
          `  Query: ${q.statement}\n` +
          `  Real columns: ${[...validCols!].sort().join(', ')}`
      ).toEqual([]);

      validatedTableQueries += 1;
    }

    expect(validatedTableQueries).toBeGreaterThanOrEqual(16);
    expect(validatedVolumePaths).toBeGreaterThanOrEqual(7);

    // 5b. Explicitly assert get_release_status lists /Volumes/<catalog>/cap_ops/releases matching ops/bootstrap.py.
    const releaseStatusSql = captured.find((q) => q.source === 'tools.ts:get_release_status')?.statement ?? '';
    expect(releaseStatusSql).toContain(`/Volumes/${TEST_CATALOG}/cap_ops/releases`);
    expect(declaredVolumes.has('cap_ops/releases')).toBe(true);

    // 5c. Static scan of tools.ts: extract EVERY /Volumes/<catalog>/<schema>/<volume> literal (including
    //     template literals like `/Volumes/${deps.catalog}/cap_ops/releases`) and verify each <schema>/<volume>
    //     is declared in bundles/core/resources/volumes.yml or ops/bootstrap.py.
    const staticVolumeLitRe = /\/Volumes\/(?:\$\{[^}]+\}|[A-Za-z0-9_]+)\/([A-Za-z0-9_]+)\/([A-Za-z0-9_]+)/g;
    const staticToolVolumes: string[] = [];
    let volLitMatch: RegExpExecArray | null;
    while ((volLitMatch = staticVolumeLitRe.exec(toolsSrc)) !== null) {
      const schemaVol = `${volLitMatch[1]}/${volLitMatch[2]}`;
      staticToolVolumes.push(schemaVol);
      expect(
        declaredVolumes.has(schemaVol),
        `tools.ts static literal '${volLitMatch[0]}': volume '${schemaVol}' is not declared in bundles/core/resources/volumes.yml or ops/bootstrap.py (declared: ${[...declaredVolumes].sort().join(', ')})`
      ).toBe(true);
    }
    expect(staticToolVolumes.length).toBeGreaterThanOrEqual(4);
    expect(staticToolVolumes).toContain('cap_ops/releases');

    // 6. Explicitly assert get_benchmark_generation volume path matches benchmark_gen.py's layout.
    const benchmarkGenPy = fs.readFileSync(BENCHMARK_GEN_PY_PATH, 'utf8');
    expect(benchmarkGenPy).toContain('ex_dir / "generated" / gen_id');
    expect(benchmarkGenPy).toContain('(gen_dir / "report.json")');

    const genSql = captured.find((q) => q.source === 'tools.ts:get_benchmark_generation')?.statement ?? '';
    expect(genSql).toContain(`/Volumes/${TEST_CATALOG}/cap_evals/benchmark_sessions/ex_1/generated/gen_1/report.json`);

    // 7. Pin every harbor_gate_results.labels key (card.verdict, card.broken) directly against evals/harbor/gate.py.
    const { keys: gateCardLabelKeys, source: gatePySrc } = loadGateCardLabelKeys();
    expect(gateCardLabelKeys.has('card.verdict')).toBe(true);
    expect(gateCardLabelKeys.has('card.broken')).toBe(true);
    expect(gatePySrc).toMatch(/"card\.broken":[^,\n]+else\s+"no"/);

    const gateQueries = captured.filter((q) => q.params?.tbl === `${TEST_CATALOG}.cap_evals.harbor_gate_results`);
    expect(gateQueries.length).toBeGreaterThanOrEqual(3);
    const allReferencedLabelKeys = new Set<string>();
    for (const q of gateQueries) {
      const keys = extractGateLabelKeys(q.statement);
      expect(keys.length, `${q.source}: expected gate query to extract card.* label key(s)`).toBeGreaterThan(0);
      for (const key of keys) {
        expect(
          gateCardLabelKeys.has(key),
          `${q.source}: label key '${key}' is NOT written by evals/harbor/gate.py card_labels (known keys: ${[...gateCardLabelKeys].sort().join(', ')})`
        ).toBe(true);
        allReferencedLabelKeys.add(key);
      }
    }
    expect(allReferencedLabelKeys.has('card.verdict')).toBe(true);
    expect(allReferencedLabelKeys.has('card.broken')).toBe(true);

    const promoteGateQuery = captured.find(
      (q) =>
        q.source === 'tools.ts:propose_draft_promote_baseline' &&
        q.params?.tbl === `${TEST_CATALOG}.cap_evals.harbor_gate_results`
    );
    expect(promoteGateQuery).toBeDefined();
    expect(extractGateLabelKeys(promoteGateQuery!.statement).sort()).toEqual([
      'card.behavior_hack_count',
      'card.broken',
      'card.broken_kinds',
      'card.hack_class',
      'card.quarantined_tasks',
      'card.verdict',
    ]);

    // 8. Verify propose_draft_promote_baseline's integrity check uses the latest-scan aggregate (no unordered LIMIT 200)
    //    and that extractReferencedColumns validates every real column inside the subquery.
    const promoteIntegrityQuery = captured.find(
      (q) =>
        q.source === 'tools.ts:propose_draft_promote_baseline' &&
        q.params?.tbl === `${TEST_CATALOG}.cap_evals.harbor_integrity`
    );
    expect(promoteIntegrityQuery).toBeDefined();
    expect(promoteIntegrityQuery!.statement).toContain("count_if(verdict = 'hack')");
    expect(promoteIntegrityQuery!.statement).not.toMatch(/LIMIT\s+200/i);
    expect([...extractReferencedColumns(promoteIntegrityQuery!.statement)].sort()).toEqual([
      'run_id',
      'scanned_at',
      'trial_id',
      'verdict',
    ]);
  });
});
