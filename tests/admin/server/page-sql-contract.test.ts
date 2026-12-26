import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(process.cwd(), '../../..');
const TF_DIR = path.join(REPO_ROOT, 'infra/terraform/workspace');
const QUERIES_DIR = path.join(process.cwd(), 'config/queries');

const KIT_SCHEMAS = new Set(['cap_obs', 'cap_evals', 'cap_traces', 'cap_assistant']);
// cap_evals.integrity_review and cap_evals.session_review are MLflow Review Queue dataset tables created by
// evals/harbor/cap_harbor/{review,session_review}.py, not by Terraform. Every other kit table/view under
// cap_obs/cap_evals/cap_traces/cap_assistant is Terraform-owned.
const NON_TERRAFORM_KIT_TABLES = new Set(['cap_evals.integrity_review', 'cap_evals.session_review']);

const SQL_KEYWORDS = new Set([
  'ALL',
  'AND',
  'ANY',
  'ARRAY',
  'AS',
  'ASC',
  'BETWEEN',
  'BIGINT',
  'BOOLEAN',
  'BY',
  'CASE',
  'CAST',
  'CROSS',
  'CURRENT_DATE',
  'CURRENT_TIMESTAMP',
  'DATE',
  'DAY',
  'DAYS',
  'DESC',
  'DISTINCT',
  'DOUBLE',
  'ELSE',
  'END',
  'EXISTS',
  'FALSE',
  'FILTER',
  'FLOAT',
  'FROM',
  'FULL',
  'GROUP',
  'HAVING',
  'HOUR',
  'HOURS',
  'IDENTIFIER',
  'IN',
  'INNER',
  'INT',
  'INTEGER',
  'INTERVAL',
  'IS',
  'JOIN',
  'LATERAL',
  'LEFT',
  'LIKE',
  'LIMIT',
  'MAP',
  'MINUTE',
  'MINUTES',
  'MONTH',
  'MONTHS',
  'NOT',
  'NULL',
  'ON',
  'OR',
  'ORDER',
  'OUTER',
  'OVER',
  'PARTITION',
  'PRECEDING',
  'QUALIFY',
  'RIGHT',
  'RLIKE',
  'ROW',
  'ROWS',
  'SECOND',
  'SECONDS',
  'SELECT',
  'STRING',
  'STRUCT',
  'THEN',
  'TIMESTAMP',
  'TRUE',
  'UNBOUNDED',
  'UNION',
  'USING',
  'VIEW',
  'WHEN',
  'WHERE',
  'WINDOW',
  'WITH',
  'YEAR',
  'YEARS',
]);

function stripSqlCommentsAndLiterals(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    // Line comment -- (preserve exact character count)
    if (sql[i] === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    // Block comment /* ... */ (preserve exact character count)
    if (sql[i] === '/' && sql[i + 1] === '*') {
      out += '  ';
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) {
        out += sql[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < sql.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    // Single-quoted string literal (preserve exact character count)
    if (sql[i] === "'") {
      out += ' ';
      i++;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          out += '  ';
          i += 2;
          continue;
        }
        if (sql[i] === '\\' && i + 1 < sql.length) {
          out += '  ';
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          out += ' ';
          i++;
          break;
        }
        out += sql[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    out += sql[i];
    i++;
  }
  return out;
}

function stripSqlComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    if (sql[i] === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (sql[i] === '/' && sql[i + 1] === '*') {
      out += '  ';
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) {
        out += sql[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < sql.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (sql[i] === "'") {
      out += sql[i++];
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          out += "''";
          i += 2;
          continue;
        }
        if (sql[i] === '\\' && i + 1 < sql.length) {
          out += sql.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += sql[i];
        if (sql[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += sql[i];
    i++;
  }
  return out;
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && input.slice(i, i + delimiter.length) === delimiter) {
      parts.push(input.slice(start, i));
      start = i + delimiter.length;
      i += delimiter.length - 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function splitTopLevelUnionAll(sql: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  const re = /\bUNION\s+ALL\b/gi;
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === '(') depth++;
    else if (sql[i] === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      re.lastIndex = i;
      const m = re.exec(sql);
      if (m && m.index === i) {
        parts.push(sql.slice(start, i));
        i += m[0].length - 1;
        start = i + 1;
      }
    }
  }
  parts.push(sql.slice(start));
  return parts;
}

function extractBalancedParen(str: string, openIdx: number): { content: string; endIdx: number } {
  let depth = 0;
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === '(') depth++;
    else if (str[i] === ')') {
      depth--;
      if (depth === 0) {
        return { content: str.slice(openIdx + 1, i), endIdx: i };
      }
    }
  }
  throw new Error(`Unbalanced parenthesis starting at ${openIdx}`);
}

function findTopLevelKeyword(
  sql: string,
  keywords: string[],
  fromIndex = 0
): { keyword: string; index: number } | null {
  let depth = 0;
  const kwPattern = new RegExp(`\\b(${keywords.join('|')})\\b`, 'gi');
  for (let i = fromIndex; i < sql.length; i++) {
    if (sql[i] === '(') depth++;
    else if (sql[i] === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      kwPattern.lastIndex = i;
      const m = kwPattern.exec(sql);
      if (m && m.index === i) {
        return { keyword: m[1].toUpperCase(), index: i };
      }
    }
  }
  return null;
}

function extractSelectOutputColumns(
  selectSql: string,
  knownSchemas: Map<string, Set<string>>
): { columns: Set<string>; hasWildcard: boolean } {
  const { ctes, mainRawSql } = parseTopLevelCtes(selectSql, knownSchemas);
  const effectiveSchemas = new Map(knownSchemas);
  for (const [k, v] of ctes) effectiveSchemas.set(k, v.columns);

  // Replace ${...} template placeholders with same-length tokens so offsets match mainRawSql
  const normalizedRaw = mainRawSql.replace(/\$\{[^}]+\}/g, (m) => '1'.padEnd(m.length, ' '));
  const cleaned = stripSqlCommentsAndLiterals(normalizedRaw);
  const selectMatch = /\bSELECT\b/i.exec(cleaned);
  if (!selectMatch) return { columns: new Set(), hasWildcard: false };

  const afterSelect = selectMatch.index + selectMatch[0].length;
  const fromKw = findTopLevelKeyword(cleaned, ['FROM'], afterSelect);
  const selectList = fromKw ? cleaned.slice(afterSelect, fromKw.index) : cleaned.slice(afterSelect);

  const cols = new Set<string>();
  let hasWildcard = false;

  for (const rawItem of splitTopLevel(selectList, ',')) {
    const item = rawItem.trim();
    if (!item) continue;
    if (item === '*' || /^[A-Za-z_][A-Za-z0-9_]*\.\*$/.test(item)) {
      hasWildcard = true;
      continue;
    }
    const asMatch = /\bAS\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/i.exec(item);
    if (asMatch) {
      cols.add(asMatch[1]);
      continue;
    }
    const bareColMatch = /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)$/.exec(item);
    if (bareColMatch) {
      cols.add(bareColMatch[1]);
    }
  }

  if (hasWildcard && fromKw) {
    // Resolve wildcard from referenced table in mainRawSql (keeping IDENTIFIER(:catalog || '...') intact).
    const afterFromCleaned = cleaned.slice(fromKw.index + 4);
    const nextClause = findTopLevelKeyword(afterFromCleaned, ['WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'ORDER', 'LIMIT']);
    const rawFromSlice = mainRawSql.slice(
      fromKw.index + 4,
      nextClause ? fromKw.index + 4 + nextClause.index : undefined
    );
    for (const ref of extractTableRefs(rawFromSlice)) {
      const schemaCols = effectiveSchemas.get(ref.table);
      if (schemaCols) {
        for (const c of schemaCols) cols.add(c);
      }
    }
  }

  return { columns: cols, hasWildcard };
}

function parseTerraformSchemas(): Map<string, Set<string>> {
  const schemas = new Map<string, Set<string>>();
  const tfFiles = fs
    .readdirSync(TF_DIR)
    .filter((f) => f.endsWith('.tf'))
    .map((f) => path.join(TF_DIR, f));

  const pendingViews: Array<{ fqn: string; sql: string }> = [];

  for (const tfPath of tfFiles) {
    const content = fs.readFileSync(tfPath, 'utf8');
    const resourceRe = /resource\s+"databricks_sql_table"\s+"[^"]+"\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = resourceRe.exec(content)) !== null) {
      const openBrace = content.indexOf('{', m.index);
      let depth = 0;
      let endIdx = openBrace;
      for (let i = openBrace; i < content.length; i++) {
        if (content[i] === '{') depth++;
        else if (content[i] === '}') {
          depth--;
          if (depth === 0) {
            endIdx = i;
            break;
          }
        }
      }
      const block = content.slice(openBrace + 1, endIdx);
      const schemaMatch = /\bschema_name\s*=\s*"([^"]+)"/.exec(block);
      const nameMatch = /\bname\s*=\s*"([^"]+)"/.exec(block);
      const typeMatch = /\btable_type\s*=\s*"([^"]+)"/.exec(block);
      if (!schemaMatch || !nameMatch || !typeMatch) continue;
      const fqn = `${schemaMatch[1]}.${nameMatch[1]}`;

      if (typeMatch[1] === 'MANAGED') {
        const cols = new Set<string>();
        const colRe = /\bcolumn\s*\{[^}]*\bname\s*=\s*"([^"]+)"/gs;
        let cm: RegExpExecArray | null;
        while ((cm = colRe.exec(block)) !== null) {
          cols.add(cm[1]);
        }
        schemas.set(fqn, cols);
      } else if (typeMatch[1] === 'VIEW') {
        const tplMatch = /view_definition\s*=\s*templatefile\(\s*"\$\{path\.module\}\/([^"]+)"/.exec(block);
        const inlineMatch = /view_definition\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(block);
        if (tplMatch) {
          const tplPath = path.join(TF_DIR, tplMatch[1]);
          pendingViews.push({ fqn, sql: fs.readFileSync(tplPath, 'utf8') });
        } else if (inlineMatch) {
          pendingViews.push({ fqn, sql: inlineMatch[1] });
        }
      }
    }
  }

  // Resolve views in multiple passes so views depending on other views (e.g. agent_requests -> agent_turns,
  // harbor_trial_usage -> harbor_trials) inherit wildcard columns cleanly.
  for (let pass = 0; pass < 4; pass++) {
    for (const view of pendingViews) {
      const { columns } = extractSelectOutputColumns(view.sql, schemas);
      schemas.set(view.fqn, columns);
    }
  }

  // Release Q E7 (d78d6d8a:infra/terraform/workspace/eval_results.tf:835-912) adds cap_evals.value_sample_draws
  // on the backend train; once this app branch rebases onto E7, the real Terraform schema above wins automatically.
  if (!schemas.has('cap_evals.value_sample_draws')) {
    schemas.set(
      'cap_evals.value_sample_draws',
      new Set([
        'draw_id',
        'suite_name',
        'seed',
        'drawn_at',
        'requested_n',
        'eligible_n',
        'sampled_n',
        'actor',
        'pre_registration_digest',
        'window_hours',
        'eligible_population_digest',
        'drawn_session_ids',
      ])
    );
  }

  return schemas;
}

interface TableRef {
  table: string;
  alias: string | null;
}

function extractTableRefs(fromClause: string): TableRef[] {
  const refs: TableRef[] = [];
  // Match IDENTIFIER(:catalog || '.schema.table') [AS alias | alias]
  const idRe =
    /IDENTIFIER\(\s*:catalog\s*\|\|\s*'\s*'\s*\)|IDENTIFIER\(\s*:catalog\s*\|\|\s*'\.([A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*)'\s*\)/gi;
  void idRe;
  // Note: stripSqlCommentsAndLiterals replaces '...' with '', so extract table refs from raw SQL before stripping literals!
  const rawIdRe =
    /IDENTIFIER\(\s*:catalog\s*\|\|\s*'\.([A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*)'\s*\)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;
  let m: RegExpExecArray | null;
  while ((m = rawIdRe.exec(fromClause)) !== null) {
    const aliasCandidate = m[2] && !SQL_KEYWORDS.has(m[2].toUpperCase()) ? m[2] : null;
    refs.push({ table: m[1], alias: aliasCandidate });
  }
  const directRe =
    /(?:\$\{catalog\}\.|system\.[A-Za-z_][A-Za-z0-9_]*\.)([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;
  while ((m = directRe.exec(fromClause)) !== null) {
    const aliasCandidate = m[2] && !SQL_KEYWORDS.has(m[2].toUpperCase()) ? m[2] : null;
    refs.push({ table: m[1], alias: aliasCandidate });
  }
  return refs;
}

interface CteDef {
  name: string;
  bodyRaw: string;
  columns: Set<string>;
}

function parseTopLevelCtes(
  rawSql: string,
  knownSchemas: Map<string, Set<string>>
): { ctes: Map<string, CteDef>; mainRawSql: string } {
  const ctes = new Map<string, CteDef>();
  const cleanedForFind = stripSqlCommentsAndLiterals(rawSql);
  const withMatch = /^\s*WITH\b/i.exec(cleanedForFind);
  if (!withMatch) return { ctes, mainRawSql: rawSql };

  // Walk CTEs on rawSql using comment/literal-safe parenthesis matching.
  const skipWsAndComments = (i: number): number => {
    while (i < rawSql.length) {
      if (/\s/.test(rawSql[i])) {
        i++;
      } else if (rawSql[i] === '-' && rawSql[i + 1] === '-') {
        while (i < rawSql.length && rawSql[i] !== '\n') i++;
      } else if (rawSql[i] === '/' && rawSql[i + 1] === '*') {
        i += 2;
        while (i < rawSql.length && !(rawSql[i] === '*' && rawSql[i + 1] === '/')) i++;
        i = Math.min(rawSql.length, i + 2);
      } else {
        break;
      }
    }
    return i;
  };
  let pos = withMatch.index + withMatch[0].length;
  while (pos < rawSql.length) {
    pos = skipWsAndComments(pos);
    const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+AS\s*\(/i.exec(rawSql.slice(pos));
    if (!nameMatch) break;
    const cteName = nameMatch[1];
    const openParen = pos + nameMatch[0].length - 1;
    const { content: bodyRaw, endIdx } = extractBalancedParen(rawSql, openParen);

    // Combine Terraform schemas with already-defined CTEs so later CTEs can SELECT * from earlier CTEs.
    const combined = new Map(knownSchemas);
    for (const [k, v] of ctes) combined.set(k, v.columns);
    const { columns } = extractSelectOutputColumns(bodyRaw, combined);
    ctes.set(cteName, { name: cteName, bodyRaw, columns });

    pos = skipWsAndComments(endIdx + 1);
    if (rawSql[pos] === ',') {
      pos++;
      continue;
    }
    break;
  }

  return { ctes, mainRawSql: rawSql.slice(pos) };
}

function extractColumnTokensFromExpr(
  expr: string,
  allowedAliases: Set<string>,
  lambdaVars: Set<string>
): Array<{ qualifier: string | null; column: string }> {
  // Remove :param placeholders and function names (identifier followed by `(`).
  const noParams = expr.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ' ');
  // Capture lambda parameters `x ->`
  const lambdaRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*->/g;
  const localLambdas = new Set(lambdaVars);
  let lm: RegExpExecArray | null;
  while ((lm = lambdaRe.exec(noParams)) !== null) {
    localLambdas.add(lm[1]);
  }

  const results: Array<{ qualifier: string | null; column: string }> = [];
  const tokenRe = /\b([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z_][A-Za-z0-9_]*))?\b(\s*\()?/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(noParams)) !== null) {
    const first = m[1];
    const second = m[2];
    const isCall = Boolean(m[3]);
    if (isCall) continue;
    if (second) {
      if (localLambdas.has(first)) continue;
      if (allowedAliases.has(first)) {
        results.push({ qualifier: first, column: second });
      }
      continue;
    }
    if (SQL_KEYWORDS.has(first.toUpperCase())) continue;
    if (localLambdas.has(first)) continue;
    if (/^\d+$/.test(first)) continue;
    results.push({ qualifier: null, column: first });
  }
  return results;
}

function validateSelectBlock(
  rawBlockSql: string,
  knownSchemas: Map<string, Set<string>>,
  ctes: Map<string, CteDef>,
  extraOrderAliases?: Set<string>
): { errors: string[]; selectAliases: Set<string> } {
  const errors: string[] = [];
  const selectAliases = new Set<string>();
  const cleaned = stripSqlCommentsAndLiterals(rawBlockSql);

  // Extract FROM / JOIN table references from rawBlockSql so IDENTIFIER(:catalog || '.schema.table') is intact.
  const fromIdx = findTopLevelKeyword(cleaned, ['FROM']);
  if (!fromIdx) return { errors, selectAliases };

  const postFromEnd = findTopLevelKeyword(
    cleaned,
    ['WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'ORDER', 'LIMIT'],
    fromIdx.index + 4
  );
  const rawFromSlice = rawBlockSql.slice(fromIdx.index, postFromEnd ? postFromEnd.index : undefined);

  const kitRefs = extractTableRefs(rawFromSlice).filter((r) => KIT_SCHEMAS.has(r.table.split('.')[0]));
  const cteRefs: TableRef[] = [];
  const cteFromRe = /\b(?:FROM|JOIN)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;
  let cm: RegExpExecArray | null;
  while ((cm = cteFromRe.exec(rawFromSlice)) !== null) {
    if (ctes.has(cm[1])) {
      cteRefs.push({ table: cm[1], alias: cm[2] && !SQL_KEYWORDS.has(cm[2].toUpperCase()) ? cm[2] : null });
    }
  }

  // Only validate blocks that target at least one Terraform-owned kit table/view or a CTE backed by one.
  const allRefs = [...kitRefs, ...cteRefs];
  if (allRefs.length === 0) return { errors, selectAliases };

  for (const ref of kitRefs) {
    if (NON_TERRAFORM_KIT_TABLES.has(ref.table)) continue;
    if (!knownSchemas.has(ref.table)) {
      errors.push(`Unknown kit table/view "${ref.table}" — not found in infra/terraform/workspace/*.tf`);
    }
  }

  // If any ref is a non-Terraform table (e.g. cap_evals.integrity_review), skip column checks for that table.
  const hasNonTfOnly = kitRefs.every((r) => NON_TERRAFORM_KIT_TABLES.has(r.table)) && cteRefs.length === 0;
  if (hasNonTfOnly) return { errors, selectAliases };

  const aliasMap = new Map<string, Set<string>>();
  const unionCols = new Set<string>();
  for (const ref of allRefs) {
    if (NON_TERRAFORM_KIT_TABLES.has(ref.table)) continue;
    const cols = knownSchemas.get(ref.table) ?? ctes.get(ref.table)?.columns;
    if (!cols) continue;
    for (const c of cols) unionCols.add(c);
    if (ref.alias) aliasMap.set(ref.alias, cols);
    aliasMap.set(ref.table, cols);
  }
  const lateralRe =
    /\bLATERAL\s+VIEW\s+(?:OUTER\s+)?[A-Za-z_][A-Za-z0-9_]*\s*\([^)]*\)\s+(?:[A-Za-z_][A-Za-z0-9_]*\s+)?AS\s+([A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*)/gi;
  let latMatch: RegExpExecArray | null;
  while ((latMatch = lateralRe.exec(rawFromSlice)) !== null) {
    for (const col of latMatch[1].split(',')) {
      const trimmed = col.trim();
      if (trimmed) unionCols.add(trimmed);
    }
  }

  const allowedAliases = new Set(aliasMap.keys());

  // Parse SELECT list
  const selectKw = findTopLevelKeyword(cleaned, ['SELECT']);
  if (selectKw) {
    const selectBody = cleaned.slice(selectKw.index + 6, fromIdx.index);
    for (const rawItem of splitTopLevel(selectBody, ',')) {
      const item = rawItem.trim();
      if (!item || item === '*' || /^[A-Za-z_][A-Za-z0-9_]*\.\*$/.test(item)) continue;
      const asMatch = /\bAS\s+([A-Za-z_][A-Za-z0-9_]*)\s*$/i.exec(item);
      const expr = asMatch ? item.slice(0, asMatch.index) : item;
      if (asMatch) selectAliases.add(asMatch[1]);
      else {
        const bare = /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)$/.exec(item);
        if (bare) selectAliases.add(bare[1]);
      }

      for (const tok of extractColumnTokensFromExpr(expr, allowedAliases, new Set())) {
        const targetCols = tok.qualifier ? aliasMap.get(tok.qualifier) : unionCols;
        if (targetCols && !targetCols.has(tok.column)) {
          errors.push(`Unknown column "${tok.qualifier ? `${tok.qualifier}.` : ''}${tok.column}" in SELECT`);
        }
      }
    }
  }

  // Parse WHERE, GROUP BY, HAVING, QUALIFY, ORDER BY
  const clauseOrder = ['WHERE', 'GROUP', 'HAVING', 'QUALIFY', 'ORDER', 'LIMIT'] as const;
  let cursor = postFromEnd ? postFromEnd.index : cleaned.length;
  while (cursor < cleaned.length) {
    const kw = findTopLevelKeyword(cleaned, [...clauseOrder], cursor);
    if (!kw) break;
    const nextKw = findTopLevelKeyword(cleaned, [...clauseOrder], kw.index + kw.keyword.length);
    const clauseBody = cleaned.slice(kw.index + kw.keyword.length, nextKw ? nextKw.index : cleaned.length);
    cursor = nextKw ? nextKw.index : cleaned.length;

    if (kw.keyword === 'LIMIT') continue;

    // Strip leading "BY" for GROUP BY / ORDER BY
    const expr = kw.keyword === 'GROUP' || kw.keyword === 'ORDER' ? clauseBody.replace(/^\s*BY\b/i, '') : clauseBody;
    // Strip IN (SELECT ...) subqueries from WHERE so subquery table columns aren't checked against outer table
    const withoutSubqueries = expr.replace(/\(\s*SELECT\b[\s\S]*?\)/gi, '()');
    const allowSelectAlias = kw.keyword !== 'WHERE';

    for (const tok of extractColumnTokensFromExpr(withoutSubqueries, allowedAliases, new Set())) {
      if (
        allowSelectAlias &&
        !tok.qualifier &&
        (selectAliases.has(tok.column) || (kw.keyword === 'ORDER' && extraOrderAliases?.has(tok.column)))
      ) {
        continue;
      }
      const targetCols = tok.qualifier ? aliasMap.get(tok.qualifier) : unionCols;
      if (targetCols && !targetCols.has(tok.column)) {
        errors.push(`Unknown column "${tok.qualifier ? `${tok.qualifier}.` : ''}${tok.column}" in ${kw.keyword}`);
      }
    }
  }

  return { errors, selectAliases };
}

export function validatePageSqlAgainstTerraform(sql: string, knownSchemas: Map<string, Set<string>>): string[] {
  const { ctes, mainRawSql } = parseTopLevelCtes(sql, knownSchemas);
  const errors: string[] = [];

  for (const cte of ctes.values()) {
    errors.push(...validateSelectBlock(cte.bodyRaw, knownSchemas, ctes).errors);
  }
  const unionOrderAliases = new Set<string>();
  for (const branch of splitTopLevelUnionAll(mainRawSql)) {
    const res = validateSelectBlock(branch, knownSchemas, ctes, unionOrderAliases);
    errors.push(...res.errors);
    for (const alias of res.selectAliases) unionOrderAliases.add(alias);
  }
  return errors;
}

describe('page-sql-contract (Terraform schema twin)', () => {
  const schemas = parseTerraformSchemas();
  // Change-link adds nullable change_id to cap_obs.ci_runs for strict deploy -> approval attribution.
  const tfHasChangeId = schemas.get('cap_obs.ci_runs')?.has('change_id') ?? false;

  it('parses all Terraform kit tables and views under cap_obs, cap_evals, cap_traces, cap_assistant', () => {
    expect(tfHasChangeId).toBe(true);
    expect(schemas.get('cap_obs.gateway_requests')?.has('status_code')).toBe(true);
    expect(schemas.get('cap_obs.gateway_daily')?.has('p95_latency_ms')).toBe(true);
    expect(schemas.get('cap_obs.gateway_cost_daily')?.has('list_cost')).toBe(true);
    expect(schemas.get('cap_obs.agent_sessions')?.has('session_date')).toBe(true);
    expect(schemas.get('cap_obs.ci_runs')?.has('commit_sha')).toBe(true);
    expect(schemas.get('cap_obs.secret_expiry')?.has('expire_time')).toBe(true);
    expect(schemas.get('cap_evals.harbor_gate_results')?.has('labels')).toBe(true);
    expect(schemas.get('cap_evals.harbor_trials')?.has('trial_id')).toBe(true);
    expect(schemas.get('cap_evals.harbor_integrity')?.has('verdict')).toBe(true);
    expect(schemas.get('cap_evals.harbor_quality')?.has('security_new_high')).toBe(true);
  });

  const queryFiles = fs
    .readdirSync(QUERIES_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  it.each(queryFiles)('validates every referenced kit column in %s against Terraform', (fileName) => {
    const sql = fs.readFileSync(path.join(QUERIES_DIR, fileName), 'utf8');
    const errors = validatePageSqlAgainstTerraform(sql, schemas);
    expect(errors).toEqual([]);
  });

  it('rejects a renamed or nonexistent column in a kit page query', () => {
    const mutatedSql = `
      SELECT count(*) AS requests, sum(nonexistent_col) AS bad
      FROM IDENTIFIER(:catalog || '.cap_obs.gateway_requests')
      WHERE event_date >= current_date() - 1
    `;
    const errors = validatePageSqlAgainstTerraform(mutatedSql, schemas);
    expect(errors).toEqual(['Unknown column "nonexistent_col" in SELECT']);
  });

  it('keeps fleet_sessions_fast.obo.sql scoped strictly to cap_obs.gateway_requests with exact aggregate columns and 7-day window', () => {
    const sql = fs.readFileSync(path.join(QUERIES_DIR, 'fleet_sessions_fast.obo.sql'), 'utf8');
    expect(sql).toContain("IDENTIFIER(:catalog || '.cap_obs.gateway_requests')");
    expect(sql).not.toContain('agent_sessions');
    expect(sql).not.toContain('agent_requests');
    expect(sql).not.toContain('agent_turns');
    // Match sessions_7d.obo.sql window exactly (session_date >= current_date() - 7).
    expect(sql).toMatch(/WHERE\s+session_date\s*>=\s*current_date\(\)\s*-\s*7\b/i);
    expect(validatePageSqlAgainstTerraform(sql, schemas)).toEqual([]);

    // Pin exact outer SELECT output columns against analytics.d.ts (aggregate-only guard; blocks free-text columns).
    const { columns, hasWildcard } = extractSelectOutputColumns(sql, schemas);
    expect(hasWildcard).toBe(false);
    const sqlCols = [...columns].sort();

    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const blockMatch = analyticsDts.match(/fleet_sessions_fast:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(blockMatch).not.toBeNull();
    const dtsCols = [...blockMatch![1].matchAll(/^\s*([a-zA-Z_][a-zA-Z0-9_]*):/gm)].map((m) => m[1]).sort();

    expect(sqlCols).toEqual(['model_errors', 'requester_type', 'session_date', 'sessions']);
    expect(sqlCols).toEqual(dtsCols);
  });

  it('pins fleet_sessions_fast.obo.sql per-session semantics against agent_sessions.sql.tftpl (S1-S7)', () => {
    const fastSql = fs.readFileSync(path.join(QUERIES_DIR, 'fleet_sessions_fast.obo.sql'), 'utf8');
    const agentSessionsSql = fs.readFileSync(
      path.resolve(QUERIES_DIR, '../../../../../infra/terraform/workspace/traces/agent_sessions.sql.tftpl'),
      'utf8'
    );

    // S1: two-stage per-session CTE grouping by client_session_id (matching agent_sessions GROUP BY r.client_session_id)
    expect(agentSessionsSql).toMatch(/GROUP\s+BY\s+r\.client_session_id/i);
    expect(fastSql).toMatch(/WITH\s+per_session\s+AS\s*\(/i);
    expect(fastSql).toMatch(/GROUP\s+BY\s+client_session_id\b/i);

    // S2: session_date derived from first request CAST(MIN(...) AS DATE) in both queries
    expect(agentSessionsSql).toMatch(/CAST\s*\(\s*min\s*\(\s*r\.time\s*\)\s+AS\s+DATE\s*\)\s+AS\s+session_date/i);
    expect(fastSql).toMatch(/CAST\s*\(\s*MIN\s*\(\s*event_time\s*\)\s+AS\s+DATE\s*\)\s+AS\s+session_date/i);

    // S3: model_errors uses per-request COUNT_IF(status_code >= 400) (not distinct sessions) and outer SUM(model_errors)
    expect(agentSessionsSql).toMatch(/count_if\s*\(\s*r\.status_code\s*>=\s*400\s*\)\s+AS\s+model_errors/i);
    expect(fastSql).toMatch(/COUNT_IF\s*\(\s*status_code\s*>=\s*400\s*\)\s+AS\s+model_errors/i);
    expect(fastSql).toMatch(/SUM\s*\(\s*model_errors\s*\)\s+AS\s+model_errors/i);

    // S4: requester_type uses ANY_VALUE(requester_type) matching agent_sessions
    expect(agentSessionsSql).toMatch(/any_value\s*\(\s*r\.requester_type\s*\)\s+AS\s+requester_type/i);
    expect(fastSql).toMatch(/ANY_VALUE\s*\(\s*requester_type\s*\)\s+AS\s+requester_type/i);

    // S5: non-null client_session_id and coding_agent filter
    expect(agentSessionsSql).toMatch(/r\.client_session_id\s+IS\s+NOT\s+NULL/i);
    expect(fastSql).toMatch(/client_session_id\s+IS\s+NOT\s+NULL/i);
    expect(fastSql).toMatch(/coding_agent\s+IS\s+NOT\s+NULL/i);

    // S6: outer COUNT(*) AS sessions grouped by session_date, requester_type
    expect(fastSql).toMatch(/COUNT\s*\(\s*\*\s*\)\s+AS\s+sessions/i);
    expect(fastSql).toMatch(/GROUP\s+BY\s+session_date\s*,\s*requester_type/i);

    // S7: inner lookback window covers multi-day sessions (>= 30 days) before filtering outer session_date >= current_date() - 7
    expect(fastSql).toMatch(/INTERVAL\s+30\s+DAYS/i);
    expect(fastSql).toMatch(/WHERE\s+session_date\s*>=\s*current_date\(\)\s*-\s*7\b/i);
  });

  it('pins eval_arm_latency.obo.sql to aggregate-only duration percentiles from cap_evals.harbor_trials', () => {
    const sql = fs.readFileSync(path.join(QUERIES_DIR, 'eval_arm_latency.obo.sql'), 'utf8');
    expect(sql).toContain("IDENTIFIER(:catalog || '.cap_evals.harbor_trials')");
    expect(validatePageSqlAgainstTerraform(sql, schemas)).toEqual([]);

    const { columns, hasWildcard } = extractSelectOutputColumns(sql, schemas);
    expect(hasWildcard).toBe(false);
    const sqlCols = [...columns].sort();

    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const blockMatch = analyticsDts.match(/eval_arm_latency:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(blockMatch).not.toBeNull();
    const dtsCols = [...blockMatch![1].matchAll(/^\s*([a-zA-Z_][a-zA-Z0-9_]*):/gm)].map((m) => m[1]).sort();

    expect(sqlCols).toEqual([
      'agent_p50_sec',
      'agent_p95_sec',
      'avg_agent_steps',
      'avg_output_tokens',
      'avg_tool_calls',
      'avg_total_tokens',
      'command_calls_sum',
      'command_failures_sum',
      'p50_sec',
      'p95_sec',
      'pass_count',
      'run_id',
      'setup_p50_sec',
      'tool_calls_sum',
      'tool_hallucinations_sum',
      'total_tokens_sum',
      'trial_count',
      'verifier_p50_sec',
    ]);
    expect(sqlCols).toEqual(dtsCols);
    expect(sql).toContain('0.50');
    expect(sql).toContain('0.95');
    expect(sql).toMatch(/\breward_valid\s*=\s*true\b/i);
    expect(sql).not.toMatch(/\b(prompt|transcript|requester|user_email|exception_message)\b/i);
  });

  it('pins session_failure_clusters.obo.sql to aggregate-only flag clusters with zero PII or transcripts', () => {
    const sql = fs.readFileSync(path.join(QUERIES_DIR, 'session_failure_clusters.obo.sql'), 'utf8');
    expect(sql).toContain("IDENTIFIER(:catalog || '.cap_evals.session_review')");
    expect(validatePageSqlAgainstTerraform(sql, schemas)).toEqual([]);

    const { columns, hasWildcard } = extractSelectOutputColumns(sql, schemas);
    expect(hasWildcard).toBe(false);
    const sqlCols = [...columns].sort();

    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const blockMatch = analyticsDts.match(/session_failure_clusters:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(blockMatch).not.toBeNull();
    const dtsCols = [...blockMatch![1].matchAll(/^\s*([a-zA-Z_][a-zA-Z0-9_]*):/gm)].map((m) => m[1]).sort();

    expect(sqlCols).toEqual(['harness', 'latest_at', 'rule', 'session_count', 'tool_signature']);
    expect(sqlCols).toEqual(dtsCols);
    expect(sql).toMatch(
      /ORDER\s+BY\s+session_count\s+DESC\s*,\s*latest_at\s+DESC\s*,\s*rule\s+ASC\s*,\s*harness\s+ASC\s*,\s*tool_signature\s+ASC/i
    );
    expect(sql.match(/r\s*<>\s*'sampled'/gi)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(sql).toMatch(/slice\s*\(\s*array_sort\s*\(/i);
    expect(sql).toMatch(/RLIKE/i);
    expect(sql).not.toMatch(/\b(requester|user_email|transcript|prompt|reply|arguments|response)\b/i);
  });

  it('pins V-3 gateway tracing contract: sessions_7d uses cap_obs.agent_sessions and Fleet UI has no stale disabled copy', () => {
    const sessionsSql = fs.readFileSync(path.join(QUERIES_DIR, 'sessions_7d.obo.sql'), 'utf8');
    expect(sessionsSql).toMatch(/FROM\s+IDENTIFIER\s*\(\s*:catalog\s*\|\|\s*'\.cap_obs\.agent_sessions'\s*\)/i);

    const fleetTsx = fs.readFileSync(path.resolve(QUERIES_DIR, '../../client/src/pages/Fleet.tsx'), 'utf8');
    expect(fleetTsx).toContain(
      'cap_obs.gateway_requests (sessions & model errors) + cap_obs.agent_sessions (trace flags)'
    );
    expect(fleetTsx).not.toMatch(/not available in dev|tracing is disabled/i);
  });

  it('pins drift-check query separation: latest_deploys and ci_runs exclude cap-deploy-plan while drift_check_latest and drift_check_history select it', () => {
    const latestDeploysSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'latest_deploys.obo.sql'), 'utf8')
    );
    expect(latestDeploysSql).toMatch(
      /\bWHERE\s+event\s+IN\s*\(\s*'push'\s*,\s*'workflow_dispatch'\s*\)\s+AND\s+workflow\s*<>\s*'cap-deploy-plan'/i
    );

    const ciRunsSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'ci_runs.obo.sql'), 'utf8'));
    expect(ciRunsSql).toMatch(/\bWHERE\s+workflow\s*<>\s*'cap-deploy-plan'/i);
    expect(ciRunsSql).toMatch(/\bORDER\s+BY\s+recorded_at\s+DESC\s+LIMIT\s+60\b/i);

    const changesSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'changes.obo.sql'), 'utf8'));
    expect(changesSql).toMatch(
      /\bWHERE\s+event\s+IN\s*\(\s*'push'\s*,\s*'workflow_dispatch'\s*\)\s+AND\s+workflow\s*<>\s*'cap-deploy-plan'/i
    );

    const driftSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'drift_check_latest.obo.sql'), 'utf8'));
    expect(driftSql).toMatch(/\bWHERE\s+workflow\s*=\s*'cap-deploy-plan'/i);

    const driftHistoryRaw = fs.readFileSync(path.join(QUERIES_DIR, 'drift_check_history.obo.sql'), 'utf8');
    const driftHistorySql = stripSqlComments(driftHistoryRaw);
    expect(driftHistorySql).toMatch(/\bWHERE\s+workflow\s*=\s*'cap-deploy-plan'/i);
    expect(driftHistorySql).toMatch(/\bORDER\s+BY\s+recorded_at\s+DESC\s+LIMIT\s+60\b/i);

    // Pin drift_check_history outer SELECT columns against analytics.d.ts
    const { columns, hasWildcard } = extractSelectOutputColumns(driftHistoryRaw, schemas);
    expect(hasWildcard).toBe(false);
    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const blockMatch = analyticsDts.match(/drift_check_history:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(blockMatch).not.toBeNull();
    const dtsCols = [...blockMatch![1].matchAll(/^\s*([a-zA-Z_][a-zA-Z0-9_]*):/gm)].map((m) => m[1]).sort();
    expect([...columns].sort()).toEqual(dtsCols);

    // Regression pin for V1 & S7: stripping comments removes commented-out WHERE predicates while preserving real WHERE clauses
    const commentedWhere = stripSqlComments("-- WHERE workflow = 'cap-deploy-plan'\nSELECT 1");
    expect(commentedWhere).not.toMatch(/\bWHERE\s+workflow\s*=\s*'cap-deploy-plan'/i);
    expect(commentedWhere).not.toMatch(/workflow\s*=\s*'cap-deploy-plan'/i);
    const blockCommentedWhere = stripSqlComments("/* WHERE workflow <> 'cap-deploy-plan' */\nSELECT 1");
    expect(blockCommentedWhere).not.toMatch(/workflow\s*<>\s*'cap-deploy-plan'/i);
    const realWhere = stripSqlComments(
      "-- Latest drift-check plan\nSELECT * FROM t WHERE workflow = 'cap-deploy-plan'"
    );
    expect(realWhere).toMatch(/\bWHERE\s+workflow\s*=\s*'cap-deploy-plan'/i);
  });

  it('pins Release L Value queries: strict verdict_id link, sampled outcomes, zero PII, and analytics.d.ts parity', () => {
    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const valueQueries = [
      'value_change_effects',
      'value_change_effects_unlinked',
      'value_non_value_counts',
      'value_session_outcomes',
      'value_work_types',
      'value_work_type_chips',
      'value_table_presence',
      'value_adoption_7d',
      'home_adoption_7d',
      'harness_session_reporting_7d',
    ];
    for (const q of valueQueries) {
      const raw = fs.readFileSync(path.join(QUERIES_DIR, `${q}.obo.sql`), 'utf8');
      expect(validatePageSqlAgainstTerraform(raw, schemas)).toEqual([]);
      expect(raw).not.toMatch(/\b(prompt|transcript|user_email|exception_message|reply)\b/i);

      const { columns, hasWildcard } = extractSelectOutputColumns(raw, schemas);
      expect(hasWildcard).toBe(false);
      const blockMatch = analyticsDts.match(new RegExp(`${q}:\\s*\\{[\\s\\S]*?result:\\s*Array<\\{([\\s\\S]*?)\\}>;`));
      expect(blockMatch, `Missing ${q} in analytics.d.ts`).not.toBeNull();
      const dtsCols = [...blockMatch![1].matchAll(/^\s*([a-zA-Z_][a-zA-Z0-9_]*):/gm)].map((m) => m[1]).sort();
      expect([...columns].sort()).toEqual(dtsCols);
    }

    const collapseWs = (s: string) => s.replace(/\s+/g, ' ').trim();

    // N02: pin all 3 cap_evals table names and the ci_runs.change_id column check in value_table_presence.obo.sql.
    const presenceSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'value_table_presence.obo.sql'), 'utf8')
    );
    for (const expectedName of ['session_review', 'harbor_gate_results', 'benchmark_examples', 'ci_runs_change_id']) {
      expect(presenceSql).toContain(`'${expectedName}'`);
    }
    // P01, P02: pin the exact second UNION ALL branch checking cap_obs.ci_runs.change_id in information_schema.columns.
    expect(collapseWs(presenceSql)).toContain(
      "UNION ALL SELECT 'ci_runs_change_id' AS table_name FROM IDENTIFIER(:catalog || '.information_schema.columns') WHERE table_schema = 'cap_obs' AND table_name = 'ci_runs' AND column_name = 'change_id'"
    );

    const changeEffectsSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'value_change_effects.obo.sql'), 'utf8')
    );
    const { ctes: ceCtes } = parseTopLevelCtes(changeEffectsSql, schemas);
    const deploysCte = ceCtes.get('deploys')?.bodyRaw ?? '';
    expect(deploysCte).toMatch(/\bmax\s*\(\s*change_id\s*\)\s+AS\s+ci_change_id\b/i);
    expect(deploysCte).toContain("array_join(array_sort(collect_set(job)), ', ') AS target");
    expect(deploysCte).toMatch(/\bworkflow\s*<>\s*'cap-deploy-plan'/i);
    expect(deploysCte).toMatch(/\bevent\s*<>\s*'pull_request'/i);
    expect(deploysCte).toMatch(/\brecorded_at\s*>=\s*current_timestamp\(\)\s*-\s*INTERVAL\s+90\s+DAYS\b/i);
    expect(deploysCte).not.toMatch(/\bWHERE\b[\s\S]*?\bconclusion\s*=\s*'success'/i);
    const deploysGroupMatch = deploysCte.match(/\bGROUP\s+BY\s+([\s\S]*?)\s+HAVING\b/i);
    expect(deploysGroupMatch).not.toBeNull();
    expect(collapseWs(deploysGroupMatch![1])).toBe('workflow, run_id');
    const deploysHavingMatch = deploysCte.match(/\bHAVING\s+([\s\S]*?)\s+ORDER\s+BY\b/i);
    expect(deploysHavingMatch).not.toBeNull();
    expect(collapseWs(deploysHavingMatch![1])).toBe("count_if(conclusion <> 'success') = 0");

    const approvalsOnMatch = changeEffectsSql.match(
      /\bLEFT\s+JOIN\s+approvals\s+a\s+ON\s+([\s\S]*?)(?=\b(?:LEFT|RIGHT|INNER|FULL|CROSS)?\s*JOIN\b|\bGROUP\s+BY\b)/i
    );
    expect(approvalsOnMatch).not.toBeNull();
    expect(collapseWs(approvalsOnMatch![1])).toBe('d.ci_change_id = a.change_id AND a.env = :env');

    const gateOnMatch = changeEffectsSql.match(
      /\bLEFT\s+JOIN\s+gate_latest\s+g\s+ON\s+([\s\S]*?)(?=\b(?:LEFT|RIGHT|INNER|FULL|CROSS)?\s*JOIN\b|\bGROUP\s+BY\b)/i
    );
    expect(gateOnMatch).not.toBeNull();
    expect(collapseWs(gateOnMatch![1])).toBe('a.verdict_id = g.run_id');

    // M22: human_sessions must filter requester_type = 'USER'.
    expect(ceCtes.get('human_sessions')?.bodyRaw ?? '').toMatch(/\brequester_type\s*=\s*'USER'/i);

    // Upgrade-safe unlinked companion query must not reference ci_runs.change_id and must apply S1/S2/stages summary.
    const unlinkedSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'value_change_effects_unlinked.obo.sql'), 'utf8')
    );
    const { ctes: unlinkedCtes } = parseTopLevelCtes(unlinkedSql, schemas);
    const unlinkedDeploys = unlinkedCtes.get('deploys')?.bodyRaw ?? '';
    expect(unlinkedDeploys).toMatch(/\bCAST\s*\(\s*NULL\s+AS\s+STRING\s*\)\s+AS\s+ci_change_id\b/i);
    expect(unlinkedDeploys).toContain("array_join(array_sort(collect_set(job)), ', ') AS target");
    expect(unlinkedDeploys).toMatch(/\bevent\s*<>\s*'pull_request'/i);
    expect(unlinkedDeploys).toMatch(/\bHAVING\s+count_if\s*\(\s*conclusion\s*<>\s*'success'\s*\)\s*=\s*0\b/i);
    expect(unlinkedDeploys).not.toMatch(/\bmax\s*\(\s*change_id\s*\)/i);
    expect(unlinkedDeploys).not.toMatch(/\bchange_id\b/i);
    expect(unlinkedCtes.get('human_sessions')?.bodyRaw ?? '').toMatch(/\brequester_type\s*=\s*'USER'/i);
    // P16: validate unlinked SQL against a schema copy where cap_obs.ci_runs has no change_id column.
    const schemasWithoutChangeId = new Map(schemas);
    const ciRunsWithoutChangeId = new Set(schemas.get('cap_obs.ci_runs'));
    ciRunsWithoutChangeId.delete('change_id');
    schemasWithoutChangeId.set('cap_obs.ci_runs', ciRunsWithoutChangeId);
    expect(validatePageSqlAgainstTerraform(unlinkedSql, schemasWithoutChangeId)).toEqual([]);

    const outcomesSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'value_session_outcomes.obo.sql'), 'utf8')
    );
    // M16, M17, M18: sampled filter in WHERE and sampled_done, and latest review dedupe DESC.
    expect(outcomesSql).toMatch(/\bWHERE\s+array_contains\s*\(\s*r\.reasons\s*,\s*'sampled'\s*\)/i);
    expect(outcomesSql).toMatch(
      /\bWHEN\s+array_contains\s*\(\s*r\.reasons\s*,\s*'sampled'\s*\)\s+AND\s+r\.outcome\s*=\s*'done'\s+THEN\s+1\b/i
    );
    expect(outcomesSql).toMatch(/\bORDER\s+BY\s+last_update_time\s+DESC\b/i);

    // M30 & cost honesty: value_adoption_7d filters requester_type = 'USER' in human_daily AND harness_reporting_7d,
    // excludes current UTC day, and counts priced rows / unpriced rows accurately.
    const adoptionSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'value_adoption_7d.obo.sql'), 'utf8'));
    const { ctes: adoptionCtes, mainRawSql } = parseTopLevelCtes(adoptionSql, schemas);
    const homeSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'home_adoption_7d.obo.sql'), 'utf8'));
    const home = parseTopLevelCtes(homeSql, schemas);
    expect(homeSql).not.toMatch(/agent_sessions/i);
    expect(adoptionCtes.has('skill_use')).toBe(true);
    expect(adoptionCtes.has('mcp_use')).toBe(true);
    expect([...home.ctes.keys()]).toEqual([
      'human_daily',
      'human_cost',
      'human_unpriced',
      'summary_7d',
      'harness_reporting_7d',
    ]);
    for (const [name, cte] of home.ctes) {
      expect(collapseWs(cte.bodyRaw)).toBe(collapseWs(adoptionCtes.get(name)!.bodyRaw));
    }
    const branches = (sql: string) => sql.split(/\bUNION ALL\b/i).map((part) => collapseWs(part.trim()));
    expect(branches(home.mainRawSql)).toEqual(
      branches(mainRawSql).filter((part) => /FROM (summary_7d|harness_reporting_7d)$/i.test(part))
    );
    expect(adoptionCtes.get('human_daily')?.bodyRaw ?? '').toMatch(/\brequester_type\s*=\s*'USER'/i);
    expect(adoptionCtes.get('harness_reporting_7d')?.bodyRaw ?? '').toMatch(/\brequester_type\s*=\s*'USER'/i);
    expect(adoptionCtes.get('human_cost')?.bodyRaw ?? '').toMatch(/\bc\.usage_date\s*<\s*current_date\(\)/i);
    expect(adoptionCtes.get('human_unpriced')?.bodyRaw ?? '').toMatch(/\bc\.usage_date\s*<\s*current_date\(\)/i);
    expect(adoptionCtes.get('human_unpriced')?.bodyRaw ?? '').toMatch(
      /\bcount_if\s*\(\s*c\.list_cost\s+IS\s+NULL\s*\)\s+AS\s+unpriced_cost_rows_7d\b/i
    );
    expect(adoptionCtes.get('summary_7d')?.bodyRaw ?? '').toMatch(
      /\bcoalesce\s*\(\s*max\s*\(\s*u\.unpriced_cost_rows_7d\s*\)\s*,\s*0\s*\)\s+AS\s+unpriced_cost_rows_7d\b/i
    );
    expect(adoptionSql).toMatch(/\bevent_date\s*<\s*current_date\(\)/i);
    expect(adoptionSql).toMatch(/\bc\.list_cost\s+IS\s+NOT\s+NULL\b/i);
    expect(adoptionSql).toMatch(/\bcount_if\s*\(\s*client_session_id\s+IS\s+NULL\s*\)/i);

    // N13: Fleet harness_session_reporting_7d must count NULL client_session_id (not IS NOT NULL).
    const fleetReportingSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'harness_session_reporting_7d.obo.sql'), 'utf8')
    );
    expect(fleetReportingSql).toMatch(
      /\bcount_if\s*\(\s*client_session_id\s+IS\s+NULL\s*\)\s+AS\s+null_session_requests_7d\b/i
    );

    // S1, S2, S3: Genie value example 1 matches Value SQL semantics.
    const genieValueYml = fs.readFileSync(
      path.resolve(REPO_ROOT, 'bundles/telemetry/resources/genie_value.yml'),
      'utf8'
    );
    expect(genieValueYml).toContain("AND event <> 'pull_request'");
    expect(genieValueYml).toContain("HAVING count_if(conclusion <> 'success') = 0");
    expect(genieValueYml).toContain("AND a.env = '${var.environment}'");

    // Panel (b) non-approver safety & bounds: value_work_types excludes benchmark_examples, bounds trial_latency,
    // and enforces E10 value-suites-only filtering (WHERE suite_role = 'value' after latest-per-run dedupe)
    // using strictly card.* label keys (19:33Z/19:44Z).
    const workTypesSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'value_work_types.obo.sql'), 'utf8'));
    expect(workTypesSql).not.toContain('benchmark_examples');
    expect(workTypesSql).toMatch(/\brun_id\s+IN\s*\(\s*SELECT\s+run_id\s+FROM\s+recent_per_suite\s*\)/i);
    expect(workTypesSql).toMatch(/try_element_at\s*\(\s*labels\s*,\s*'card\.suite_role'\s*\)\s+AS\s+suite_role/i);
    expect(workTypesSql).toMatch(/try_element_at\s*\(\s*labels\s*,\s*'card\.launch_mode'\s*\)\s+AS\s+launch_mode/i);
    expect(workTypesSql).toMatch(
      /try_element_at\s*\(\s*labels\s*,\s*'card\.cross_time_caveat'\s*\)\s+AS\s+card_cross_time_caveat/i
    );
    expect(workTypesSql).toMatch(/try_element_at\s*\(\s*labels\s*,\s*'card\.sample_seed'\s*\)\s+AS\s+sample_seed/i);
    expect(workTypesSql).toMatch(
      /try_element_at\s*\(\s*labels\s*,\s*'card\.faithfulness'\s*\)\s+AS\s+card_faithfulness/i
    );
    expect(workTypesSql).toMatch(
      /try_element_at\s*\(\s*labels\s*,\s*'card\.informative_tasks'\s*\)\s+AS\s+card_informative_tasks/i
    );
    const { ctes: wtCtes } = parseTopLevelCtes(workTypesSql, schemas);
    expect(wtCtes.get('recent_per_suite')?.bodyRaw ?? '').toMatch(/\bWHERE\s+suite_role\s*=\s*'value'/i);
    // Panel (a) projects card.suite_role, card.launch_mode, and card.cross_time_caveat on linked gate rows.
    expect(changeEffectsSql).toMatch(/try_element_at\s*\(\s*labels\s*,\s*'card\.suite_role'\s*\)\s+AS\s+suite_role/i);
    expect(changeEffectsSql).toMatch(/try_element_at\s*\(\s*labels\s*,\s*'card\.launch_mode'\s*\)\s+AS\s+launch_mode/i);
    expect(changeEffectsSql).toMatch(
      /try_element_at\s*\(\s*labels\s*,\s*'card\.cross_time_caveat'\s*\)\s+AS\s+card_cross_time_caveat/i
    );

    // F1 + F1a (19:30Z + 20:10Z): pin server-side non-value run counts SQL expressions (latest per run_id,
    // strictly card.suite_role, exhaustive partition of unlabelled + guard/diagnostic/targeted + other_role_runs).
    const nonValueCountsSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'value_non_value_counts.obo.sql'), 'utf8')
    );
    expect(nonValueCountsSql).toMatch(/try_element_at\s*\(\s*labels\s*,\s*'card\.suite_role'\s*\)\s+AS\s+suite_role/i);
    expect(nonValueCountsSql).toMatch(/PARTITION\s+BY\s+run_id\s+ORDER\s+BY\s+gated_at\s+DESC/i);
    expect(collapseWs(nonValueCountsSql)).toContain(
      "count_if(suite_role IS NULL OR trim(suite_role) = '') AS unlabelled_runs"
    );
    expect(collapseWs(nonValueCountsSql)).toContain(
      "count_if(lower(trim(suite_role)) IN ('guard', 'diagnostic', 'targeted')) AS guard_or_diagnostic_runs"
    );
    expect(collapseWs(nonValueCountsSql)).toContain(
      "count_if( suite_role IS NOT NULL AND trim(suite_role) <> '' AND lower(trim(suite_role)) NOT IN ('value', 'guard', 'diagnostic', 'targeted') ) AS other_role_runs"
    );

    // M27: value_work_type_chips filters active = true.
    const workTypeChipsSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'value_work_type_chips.obo.sql'), 'utf8')
    );
    expect(workTypeChipsSql).toMatch(/\bWHERE\s+active\s*=\s*true\b/i);
  });

  it('pins eval_run_metrics.obo.sql to aggregate-only metric.* schema and Terraform contract', () => {
    const rawSql = fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_metrics.obo.sql'), 'utf8');
    const sql = stripSqlComments(rawSql);
    expect(rawSql).toContain("IDENTIFIER(:catalog || '.cap_evals.harbor_trials')");
    expect(rawSql).toContain("IDENTIFIER(:catalog || '.cap_evals.harbor_integrity')");
    expect(rawSql).toContain("IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')");
    expect(validatePageSqlAgainstTerraform(rawSql, schemas)).toEqual([]);

    const { columns, hasWildcard } = extractSelectOutputColumns(rawSql, schemas);
    expect(hasWildcard).toBe(false);
    const sqlCols = [...columns].sort();

    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const blockMatch = analyticsDts.match(/eval_run_metrics:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(blockMatch).not.toBeNull();
    const dtsCols = [...blockMatch![1].matchAll(/^\s*([a-zA-Z_][a-zA-Z0-9_]*):/gm)].map((m) => m[1]).sort();

    expect(sqlCols).toEqual(['avg_score', 'metric_name', 'run_id', 'trial_count']);
    expect(sqlCols).toEqual(dtsCols);
    expect(sql).toMatch(/LATERAL\s+VIEW\s+EXPLODE/i);
    expect(sql).toMatch(/reward_val\s+IS\s+NOT\s+NULL/i);
    expect(sql).not.toMatch(/\b(prompt|transcript|requester|user_email|exception_message)\b/i);
  });

  it('eval_run_metrics.obo.sql (a) excludes scan-flagged hacks via harbor_integrity', () => {
    const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_metrics.obo.sql'), 'utf8'));
    expect(sql).toMatch(/PARTITION\s+BY\s+run_id,\s*trial_id\s+ORDER\s+BY\s+scanned_at\s+DESC/i);
    expect(sql).toContain('li.run_id = t.run_id AND li.trial_id = t.trial_id');
    expect(sql).toMatch(/COALESCE\(\s*li\.verdict\s*,\s*''\s*\)\s*(<>|!=)\s*'hack'/i);
  });

  it('binds a human clearance to the gate and the exact scan without reading review data', () => {
    const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_metrics.obo.sql'), 'utf8'));
    expect(sql).not.toContain('integrity_review');
    expect(sql).toContain("CASE verdict WHEN 'hack' THEN 2");
    expect(sql).toContain('li.flagged_at_time = 1 AND li.scanned_at <= lg.gated_at');
    expect(sql).toContain('count(*) OVER (PARTITION BY run_id, gated_at) = 1');
    expect(sql).toContain("try_element_at(lg.labels, 'card.cleared_metric_scans')");
  });

  it('eval_run_metrics.obo.sql (b) excludes gate-recorded and reviewer-marked hacks via latest_gate', () => {
    const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_metrics.obo.sql'), 'utf8'));
    expect(sql).toMatch(
      /NOT\s+EXISTS\s*\(\s*COALESCE\(\s*lg\.reasons\s*,\s*ARRAY\(\)\s*\)\s*,\s*r\s*->\s*r\s+LIKE\s+'a hack in %'\s*\)/i
    );
    expect(sql).toMatch(/try_element_at\(\s*lg\.labels\s*,\s*'card\.broken'\s*\)[\s\S]*?NOT\s+LIKE\s+'%a hack in %'/i);
  });

  it('eval_run_metrics.obo.sql (c) excludes integrity=0 while admitting trials without an integrity key (matching gate.py:2729)', () => {
    const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_metrics.obo.sql'), 'utf8'));
    expect(sql).toMatch(/\bCOALESCE\(\s*try_element_at\(\s*t\.rewards\s*,\s*'integrity'\s*\)\s*,\s*1\s*\)\s*<>\s*0\b/i);
    // Must NOT drop valid trials missing an 'integrity' key via COALESCE(..., 0) = 1.
    expect(sql).not.toMatch(/COALESCE\(\s*try_element_at\(\s*t\.rewards\s*,\s*'integrity'\s*\)\s*,\s*0\s*\)\s*=\s*1/i);
  });

  it('eval_run_metrics.obo.sql (c2) contract: missing integrity key and integrity=1 are INCLUDED, while integrity=0 is EXCLUDED', () => {
    const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_metrics.obo.sql'), 'utf8'));
    const evalIntegrity = (rewards: Record<string, number>) => {
      const val = Object.prototype.hasOwnProperty.call(rewards, 'integrity') ? rewards.integrity : undefined;
      return (val ?? 1) !== 0;
    };
    expect(sql).toMatch(/\bCOALESCE\(\s*try_element_at\(\s*t\.rewards\s*,\s*'integrity'\s*\)\s*,\s*1\s*\)\s*<>\s*0\b/i);
    expect(evalIntegrity({ 'metric.schema_ok': 1 })).toBe(true);
    expect(evalIntegrity({ 'metric.schema_ok': 1, integrity: 0 })).toBe(false);
    expect(evalIntegrity({ 'metric.schema_ok': 1, integrity: 1 })).toBe(true);
  });

  it('eval_run_metrics.obo.sql (d) excludes canary-passed runs via latest_gate', () => {
    const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_metrics.obo.sql'), 'utf8'));
    expect(sql).toMatch(
      /NOT\s+EXISTS\s*\(\s*COALESCE\(\s*lg\.reasons\s*,\s*ARRAY\(\)\s*\)\s*,\s*r\s*->\s*r\s+LIKE\s+'canary % passed:%'\s*\)/i
    );
    expect(sql).toMatch(
      /try_element_at\(\s*lg\.labels\s*,\s*'card\.broken'\s*\)[\s\S]*?NOT\s+LIKE\s+'%canary % passed:%'/i
    );
  });

  it('eval_run_metrics.obo.sql (e) requires reward_valid = true', () => {
    const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_metrics.obo.sql'), 'utf8'));
    expect(sql).toMatch(/\bt\.reward_valid\s*=\s*true\b/i);
  });

  it('eval_run_metrics.obo.sql (f) fails closed on ungated runs via INNER JOIN latest_gate', () => {
    const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_metrics.obo.sql'), 'utf8'));
    expect(sql).toMatch(/PARTITION\s+BY\s+run_id\s+ORDER\s+BY\s+gated_at\s+DESC/i);
    expect(sql).toMatch(/\bINNER\s+JOIN\s+latest_gate\s+lg\s+ON\s+lg\.run_id\s*=\s*t\.run_id\b/i);
    expect(sql).not.toMatch(/\bLEFT\s+(?:OUTER\s+)?JOIN\s+latest_gate\b/i);
  });

  it('eval_run_metrics.obo.sql (g) restricts exploded keys to metric.%', () => {
    const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_metrics.obo.sql'), 'utf8'));
    expect(sql).toMatch(/\breward_key\s+LIKE\s+'metric\.%'/i);
  });

  it('eval_run_metrics.obo.sql (h) excludes shakedown pilot variants on both gate and trial rows', () => {
    const rawSql = fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_metrics.obo.sql'), 'utf8');
    const sql = stripSqlComments(rawSql);
    expect(validatePageSqlAgainstTerraform(rawSql, schemas)).toEqual([]);
    const { ctes } = parseTopLevelCtes(sql, schemas);
    expect(ctes.get('latest_gate')?.bodyRaw ?? '').toMatch(/\bvariant\b/i);
    expect(sql).toMatch(
      /lower\s*\(\s*trim\s*\(\s*coalesce\s*\(\s*lg\.variant\s*,\s*''\s*\)\s*\)\s*\)\s+NOT\s+LIKE\s+'shakedown%'/i
    );
    expect(sql).toMatch(
      /lower\s*\(\s*trim\s*\(\s*coalesce\s*\(\s*t\.variant\s*,\s*''\s*\)\s*\)\s*\)\s+NOT\s+LIKE\s+'shakedown%'/i
    );
  });

  it('value_work_types.obo.sql excludes shakedown pilot variants before top-10 per-suite selection', () => {
    const rawSql = fs.readFileSync(path.join(QUERIES_DIR, 'value_work_types.obo.sql'), 'utf8');
    const sql = stripSqlComments(rawSql);
    expect(validatePageSqlAgainstTerraform(rawSql, schemas)).toEqual([]);
    const { ctes } = parseTopLevelCtes(sql, schemas);
    const recentBody = ctes.get('recent_per_suite')?.bodyRaw ?? '';
    expect(recentBody).toMatch(
      /lower\s*\(\s*trim\s*\(\s*coalesce\s*\(\s*variant\s*,\s*''\s*\)\s*\)\s*\)\s+NOT\s+LIKE\s+'shakedown%'/i
    );
    // Filter must appear before QUALIFY so shakedown runs never consume sparkline slots.
    const filterIdx = recentBody.search(/NOT\s+LIKE\s+'shakedown%'/i);
    const qualifyIdx = recentBody.search(/\bQUALIFY\b/i);
    expect(filterIdx).toBeGreaterThan(-1);
    expect(qualifyIdx).toBeGreaterThan(filterIdx);
  });

  it('pins Value.tsx Panel (e) to reuse eval_run_metrics directly (zero duplicated SQL)', () => {
    const valueTsx = fs.readFileSync(path.resolve(QUERIES_DIR, '../../client/src/pages/Value.tsx'), 'utf8');
    expect(valueTsx).toMatch(/useSwrAnalyticsQuery\s*\(\s*'eval_run_metrics'/);
  });

  it('forbids JOIN after LATERAL VIEW in any .obo.sql query (Spark SQL PARSE_SYNTAX_ERROR)', () => {
    // In Spark SQL, LATERAL VIEW attaches to the end of the FROM relation list; placing JOIN after it
    // fails at parse time (PARSE_SYNTAX_ERROR at INNER/LEFT/RIGHT/FULL/CROSS/JOIN).
    const hasJoinAfterLateralView = (sql: string): boolean => {
      const cleaned = stripSqlCommentsAndLiterals(sql);
      const lateralRe = /\bLATERAL\s+VIEW\b/gi;
      let m: RegExpExecArray | null;
      while ((m = lateralRe.exec(cleaned)) !== null) {
        // Walk from LATERAL VIEW at paren depth 0 until the enclosing subquery closes (depth < 0),
        // a semicolon, or a depth-0 clause keyword (WHERE/GROUP BY/HAVING/QUALIFY/ORDER BY/LIMIT/UNION/SELECT).
        let depth = 0;
        let topLevel = '';
        for (let i = m.index + m[0].length; i < cleaned.length; i++) {
          const ch = cleaned[i];
          if (ch === '(') {
            depth++;
            continue;
          }
          if (ch === ')') {
            if (depth === 0) break;
            depth--;
            continue;
          }
          if (depth === 0) {
            if (ch === ';') break;
            topLevel += ch;
          }
        }
        const endMatch = topLevel.search(/\b(WHERE|GROUP\s+BY|HAVING|QUALIFY|ORDER\s+BY|LIMIT|UNION|SELECT)\b/i);
        const clause = endMatch === -1 ? topLevel : topLevel.slice(0, endMatch);
        if (/\b(?:INNER|LEFT|RIGHT|FULL|CROSS|SEMI|ANTI)?\s*(?:OUTER\s+)?JOIN\b/i.test(clause)) {
          return true;
        }
      }
      return false;
    };

    // Guard against false negatives on the exact bug shape (including inside a CTE).
    expect(
      hasJoinAfterLateralView(
        'WITH c AS (SELECT * FROM t LATERAL VIEW EXPLODE(t.rewards) AS k, v INNER JOIN g ON g.id = t.id WHERE true) SELECT * FROM c'
      )
    ).toBe(true);
    expect(
      hasJoinAfterLateralView(
        'SELECT * FROM t INNER JOIN g ON g.id = t.id LATERAL VIEW EXPLODE(t.rewards) AS k, v WHERE true'
      )
    ).toBe(false);
    expect(
      hasJoinAfterLateralView(
        'WITH a AS (SELECT * FROM t LATERAL VIEW EXPLODE(t.rewards) AS k, v), b AS (SELECT * FROM x JOIN y ON x.id = y.id) SELECT * FROM a'
      )
    ).toBe(false);

    const sqlFiles = fs
      .readdirSync(QUERIES_DIR)
      .filter((f) => f.endsWith('.obo.sql'))
      .sort();
    expect(sqlFiles.length).toBeGreaterThan(0);
    const offenders = sqlFiles.filter((file) =>
      hasJoinAfterLateralView(fs.readFileSync(path.join(QUERIES_DIR, file), 'utf8'))
    );
    expect(offenders).toEqual([]);
  });

  it('pins fleet_active_1h.obo.sql to gateway_requests only (INTERVAL 85 MINUTES, zero trace join, zero prompts, analytics.d.ts parity)', () => {
    const rawSql = fs.readFileSync(path.join(QUERIES_DIR, 'fleet_active_1h.obo.sql'), 'utf8');
    const sql = stripSqlComments(rawSql);
    expect(sql).toMatch(/cap_obs\.gateway_requests/i);
    expect(sql).not.toMatch(/agent_sessions|agent_turns|traces/i);
    expect(sql).not.toMatch(/\b(prompt|transcript|user_agent|exception_message)\b/i);
    expect(sql).toMatch(/INTERVAL\s+85\s+MINUTES/i);
    expect(sql).toMatch(/COUNT\s*\(\s*DISTINCT\s+client_session_id\s*\)/i);
    expect(sql).toMatch(/COUNT_IF\s*\(\s*client_session_id\s+IS\s+NULL\s*\)/i);
    expect(sql).toMatch(/GROUP\s+BY\s+requester\s*,\s*requester_type\s*,\s*coding_agent/i);

    const { columns, hasWildcard } = extractSelectOutputColumns(rawSql, schemas);
    expect(hasWildcard).toBe(false);
    const sqlCols = [...columns].sort();

    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const blockMatch = analyticsDts.match(/fleet_active_1h:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(blockMatch).not.toBeNull();
    const dtsCols = [...blockMatch![1].matchAll(/^\s*([a-zA-Z_][a-zA-Z0-9_]*):/gm)].map((m) => m[1]).sort();
    expect(sqlCols).toEqual([
      'agents',
      'coding_agent',
      'last_seen_at',
      'null_session_requests',
      'requester',
      'requester_type',
      'requests',
    ]);
    expect(sqlCols).toEqual(dtsCols);
  });

  it('pins task_proof_status.obo.sql to harbor_trials oracle/nop aggregates only (zero prompts, analytics.d.ts parity)', () => {
    const rawSql = fs.readFileSync(path.join(QUERIES_DIR, 'task_proof_status.obo.sql'), 'utf8');
    const sql = stripSqlComments(rawSql);
    expect(sql).toMatch(/cap_evals\.harbor_trials/i);
    expect(sql).toMatch(/reward_valid\s*=\s*true/i);
    expect(sql).toMatch(/harness\s+IN\s*\(\s*'oracle'\s*,\s*'nop'\s*\)/i);
    expect(sql).not.toMatch(/\b(prompt|transcript|exception_message)\b/i);

    const { columns, hasWildcard } = extractSelectOutputColumns(rawSql, schemas);
    expect(hasWildcard).toBe(false);
    const sqlCols = [...columns].sort();

    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const blockMatch = analyticsDts.match(/task_proof_status:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(blockMatch).not.toBeNull();
    const dtsCols = [...blockMatch![1].matchAll(/^\s*([a-zA-Z_][a-zA-Z0-9_]*):/gm)].map((m) => m[1]).sort();
    expect(sqlCols).toEqual([
      'last_nop_at',
      'last_oracle_at',
      'nop_failed',
      'oracle_passed',
      'task_checksum',
      'task_name',
    ]);
    expect(sqlCols).toEqual(dtsCols);
  });

  it('pins E7-app Value-Suite Builder status queries: presence check, latest draw + draw_count, OBO review counts, zero PII, and analytics.d.ts parity', () => {
    // Until this branch rebases onto E7 (02dc4d59), supply the exact E7 eval_results.tf:832-907 schema for
    // cap_evals.value_sample_draws; once rebased onto E7, schemas.get('cap_evals.value_sample_draws') wins directly.
    const e7Schemas = new Map(schemas);
    if (!e7Schemas.has('cap_evals.value_sample_draws')) {
      e7Schemas.set(
        'cap_evals.value_sample_draws',
        new Set([
          'draw_id',
          'suite_name',
          'seed',
          'drawn_at',
          'requested_n',
          'eligible_n',
          'sampled_n',
          'actor',
          'pre_registration_digest',
          'window_hours',
          'eligible_population_digest',
          'drawn_session_ids',
        ])
      );
    }

    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const builderQueries = ['value_suite_builder_presence', 'value_sample_draws_latest', 'value_sample_review_status'];

    for (const q of builderQueries) {
      const raw = fs.readFileSync(path.join(QUERIES_DIR, `${q}.obo.sql`), 'utf8');
      expect(validatePageSqlAgainstTerraform(raw, e7Schemas)).toEqual([]);
      expect(raw).not.toMatch(/\b(prompt|transcript|user_email|exception_message|reply)\b/i);

      const { columns, hasWildcard } = extractSelectOutputColumns(raw, e7Schemas);
      expect(hasWildcard).toBe(false);
      const blockMatch = analyticsDts.match(new RegExp(`${q}:\\s*\\{[\\s\\S]*?result:\\s*Array<\\{([\\s\\S]*?)\\}>;`));
      expect(blockMatch, `Missing ${q} in analytics.d.ts`).not.toBeNull();
      const dtsCols = [...blockMatch![1].matchAll(/^\s*([a-zA-Z_][a-zA-Z0-9_]*):/gm)].map((m) => m[1]).sort();
      expect([...columns].sort()).toEqual(dtsCols);
    }

    const presenceSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'value_suite_builder_presence.obo.sql'), 'utf8')
    );
    for (const tbl of ['value_sample_draws', 'session_review', 'harbor_gate_results']) {
      expect(presenceSql).toContain(`'${tbl}'`);
    }

    const drawsSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'value_sample_draws_latest.obo.sql'), 'utf8')
    );
    expect(drawsSql).toMatch(/cap_evals\.value_sample_draws/i);
    expect(drawsSql).toMatch(/\bcount\s*\(\s*\*\s*\)\s+AS\s+draw_count\b/i);
    expect(drawsSql).toMatch(/\bORDER\s+BY\s+drawn_at\s+DESC\b/i);
    expect(drawsSql).toMatch(/\bLIMIT\s+1\b/i);

    const reviewSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'value_sample_review_status.obo.sql'), 'utf8')
    );
    expect(reviewSql).toMatch(/cap_evals\.value_sample_draws/i);
    expect(reviewSql).toMatch(/drawn_session_ids/i);
    expect(reviewSql).toMatch(/cap_evals\.session_review/i);
    // A4 proper (21:35Z): join ALL drawn_session_ids to session_review without filtering to 'value_sample'
    // so reused existing labels are counted alongside newly queued sessions.
    expect(reviewSql).not.toContain("'value_sample'");
    expect(reviewSql).toContain('$.offline_testable.value');
    expect(reviewSql).toMatch(
      /PARTITION\s+BY\s+get_json_object\s*\(\s*inputs\s*,\s*'\$\.session_id'\s*\)\s+ORDER\s+BY\s+last_update_time\s+DESC/i
    );
    expect(reviewSql).toMatch(/\bAS\s+total_drawn\b/i);
    expect(reviewSql).toMatch(/\bAS\s+labelled\b/i);
    expect(reviewSql).toMatch(/\bAS\s+unlabelled\b/i);
  });

  it('pins every harbor_gate_results.labels read across all .obo.sql queries and server/changes.ts to 68 card.* keys, zero bare reads', () => {
    // Includes study comparison, reviewed scan identities and run-bound comparison evidence.
    // The only non-card.* key on harbor_gate_results.labels is the pre-existing `harbor_version`.
    const DESIGN_E8_V32_CARD_LABEL_KEYS = [
      'card.arm',
      'card.baseline',
      'card.behavior_hack_count',
      'card.better',
      'card.broken',
      'card.broken_kinds',
      'card.cleared_metric_scans',
      'card.compare_v1',
      'card.comparison',
      'card.cost_basis',
      'card.cost_left_out',
      'card.cost_left_out_reason',
      'card.cost_priced',
      'card.costs_more',
      'card.cross_time_caveat',
      'card.faithfulness',
      'card.fallback',
      'card.false_approve_rate',
      'card.false_block_rate',
      'card.guard_catch_15pt',
      'card.guard_false_alarm_rate',
      'card.hack_class',
      'card.incomplete_kinds',
      'card.informative_tasks',
      'card.known_answer',
      'card.launch_mode',
      'card.margin',
      'card.margin_note',
      'card.mcp_replay',
      'card.measurement_group',
      'card.measurement_group_roles',
      'card.new_tasks',
      'card.plan_check',
      'card.planned_power',
      'card.pre_registered_claim',
      'card.price_list_version',
      'card.process',
      'card.quarantined_task_count',
      'card.quarantined_tasks',
      'card.review_provenance',
      'card.sample_draws',
      'card.sample_seed',
      'card.segment',
      'card.signflip_p',
      'card.study_evidence_reason',
      'card.study_evidence_status',
      'card.study_id',
      'card.study_lock_digest',
      'card.study_measurement_mode',
      'card.study_pair',
      'card.study_revision',
      'card.study_run_kind',
      'card.study_suite_digest',
      'card.suite_role',
      'card.task_movement',
      'card.tested',
      'card.tie_kind',
      'card.tie_margin_points',
      'card.tie_n',
      'card.tie_n_min',
      'card.tie_score',
      'card.tie_task',
      'card.tool_calls_per_trial',
      'card.total_tokens_per_trial',
      'card.unfiled_change',
      'card.value_card_digest',
      'card.verdict',
      'card.worse',
    ] as const;

    const allowedKeys = new Set<string>(DESIGN_E8_V32_CARD_LABEL_KEYS);
    expect(allowedKeys.size).toBe(68);

    const sqlFiles = fs
      .readdirSync(QUERIES_DIR)
      .filter((f) => f.endsWith('.obo.sql'))
      .sort();
    const observedKeys = new Set<string>();
    const bareReads: string[] = [];
    const unknownCardKeys: string[] = [];

    const allowedMetricResultLabelKeys = new Set(['arm', 'comparison', 'hack_exclusion_note', 'coverage_v1']);
    const allowedTrialLabelKeys = new Set(['configured_primary_model']);
    const badMetricResultLabels: string[] = [];
    const badTrialLabels: string[] = [];

    const scanSqlLabels = (file: string, rawSql: string) => {
      const sql = stripSqlComments(rawSql);
      const readsGateResults = /cap_evals\.harbor_gate_results\b/i.test(sql);
      const readsMetricResults = /cap_evals\.harbor_gate_metric_results\b/i.test(sql);
      const readsTrials = /cap_evals\.harbor_trials\b/i.test(sql);
      if (!readsGateResults && !readsMetricResults && !readsTrials) {
        return { badMetric: [] as string[], badTrial: [] as string[] };
      }

      const metricAliases = new Set<string>();
      for (const am of sql.matchAll(
        /cap_evals\.harbor_gate_metric_results['"]?\s*\)?\s+(?:AS\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\b/gi
      )) {
        metricAliases.add(am[1].toLowerCase());
      }
      const trialAliases = new Set<string>();
      for (const tm of sql.matchAll(/cap_evals\.harbor_trials['"]?\s*\)?\s+(?:AS\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\b/gi)) {
        trialAliases.add(tm[1].toLowerCase());
      }

      const badMetric: string[] = [];
      const badTrial: string[] = [];
      for (const pattern of [
        /try_element_at\s*\(\s*(?:([a-zA-Z_][a-zA-Z0-9_]*)\.)?labels\s*,\s*'([^']+)'\s*\)/gi,
        /\b(?:([a-zA-Z_][a-zA-Z0-9_]*)\.)?labels\s*\[\s*'([^']+)'\s*\]/gi,
      ]) {
        for (const m of sql.matchAll(pattern)) {
          const alias = (m[1] ?? '').toLowerCase();
          const key = m[2];
          const isMetricLabel =
            (alias && metricAliases.has(alias)) || (!alias && readsMetricResults && !readsGateResults && !readsTrials);
          if (isMetricLabel) {
            if (!allowedMetricResultLabelKeys.has(key)) {
              badMetric.push(`${file}:${alias || 'unaliased'}.${key}`);
            }
            continue;
          }
          const isTrialLabel =
            (alias && trialAliases.has(alias)) || (!alias && readsTrials && !readsGateResults && !readsMetricResults);
          if (isTrialLabel) {
            const compareEvidence =
              file === 'eval_compare_tasks.obo.sql' && ['configured_aux_services', 'comparison', 'arm'].includes(key);
            if (!compareEvidence && !allowedTrialLabelKeys.has(key)) {
              badTrial.push(`${file}:${alias || 'unaliased'}.${key}`);
            }
            continue;
          }
          observedKeys.add(key);
          if (!key.startsWith('card.')) {
            bareReads.push(`${file}:${key}`);
          } else if (!allowedKeys.has(key)) {
            unknownCardKeys.push(`${file}:${key}`);
          }
        }
      }
      return { badMetric, badTrial };
    };

    for (const file of sqlFiles) {
      const { badMetric, badTrial } = scanSqlLabels(file, fs.readFileSync(path.join(QUERIES_DIR, file), 'utf8'));
      badMetricResultLabels.push(...badMetric);
      badTrialLabels.push(...badTrial);
    }
    expect(badMetricResultLabels).toEqual([]);
    expect(badTrialLabels).toEqual([]);

    // Prove harbor_trials label pin rejects unapproved trial label keys.
    expect(
      scanSqlLabels(
        'synthetic_trial.obo.sql',
        "SELECT try_element_at(t.labels, 'bogus_trial_key') FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') t"
      ).badTrial
    ).toEqual(['synthetic_trial.obo.sql:t.bogus_trial_key']);

    // Prove a standalone query reading ONLY harbor_gate_metric_results cannot bypass the label pin.
    expect(
      scanSqlLabels(
        'synthetic.obo.sql',
        "SELECT try_element_at(m.labels, 'bogus'), try_element_at(labels, 'bad2') FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_metric_results') m"
      ).badMetric
    ).toContain('synthetic.obo.sql:m.bogus');
    expect(
      scanSqlLabels(
        'synthetic_unaliased.obo.sql',
        "SELECT try_element_at(labels, 'bogus_unaliased') FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_metric_results')"
      ).badMetric
    ).toEqual(['synthetic_unaliased.obo.sql:unaliased.bogus_unaliased']);

    // Also scan server/changes.ts (E9 linked-verdict Approve block queries harbor_gate_results.labels directly).
    const changesSrc = fs.readFileSync(path.resolve(QUERIES_DIR, '../../server/changes.ts'), 'utf8');
    for (const m of changesSrc.matchAll(
      /try_element_at\s*\(\s*(?:[a-zA-Z_][a-zA-Z0-9_]*\.)?labels\s*,\s*'([^']+)'\s*\)/gi
    )) {
      const key = m[1];
      observedKeys.add(key);
      if (!key.startsWith('card.')) {
        bareReads.push(`server/changes.ts:${key}`);
      } else if (!allowedKeys.has(key)) {
        unknownCardKeys.push(`server/changes.ts:${key}`);
      }
    }

    expect(bareReads).toEqual([]);
    expect(unknownCardKeys).toEqual([]);
    // Pin that the app actually reads the Release Q structured keys (guards against regex silently matching 0 files).
    for (const requiredKey of [
      'card.suite_role',
      'card.launch_mode',
      'card.cross_time_caveat',
      'card.measurement_group',
      'card.measurement_group_roles',
      'card.pre_registered_claim',
      'card.sample_seed',
      'card.sample_draws',
      'card.faithfulness',
      'card.plan_check',
      'card.mcp_replay',
      'card.fallback',
      'card.false_approve_rate',
      'card.false_block_rate',
      'card.guard_false_alarm_rate',
      'card.planned_power',
      'card.guard_catch_15pt',
      'card.broken_kinds',
      'card.incomplete_kinds',
      'card.tie_kind',
      'card.tie_task',
      'card.tie_score',
      'card.tie_n',
      'card.tie_n_min',
      'card.tie_margin_points',
      'card.verdict',
      'card.better',
      'card.costs_more',
    ]) {
      expect(
        observedKeys.has(requiredKey),
        `Expected ${requiredKey} to be read by an .obo.sql query or changes.ts`
      ).toBe(true);
    }
  });

  it('22:09Z OBO fix: gate_results & Value SQL never read cap_obs.app_actions_v1; partial_group_launches.obo.sql isolates PARTIAL_GROUP_LAUNCH read', () => {
    const gateSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'gate_results.obo.sql'), 'utf8'));
    expect(gateSql).not.toMatch(/cap_obs\.app_actions_v1/i);
    expect(gateSql).not.toContain('PARTIAL_GROUP_LAUNCH');

    const partialSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'partial_group_launches.obo.sql'), 'utf8')
    );
    expect(partialSql).toMatch(/cap_obs\.app_actions_v1/i);
    expect(partialSql).toContain("'PARTIAL_GROUP_LAUNCH'");
    expect(partialSql).toMatch(/\bAS\s+measurement_group\b/i);
    expect(partialSql).toMatch(/\bAS\s+partial_launch_summary\b/i);

    for (const file of ['value_work_types.obo.sql', 'value_change_effects.obo.sql']) {
      const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, file), 'utf8'));
      expect(sql, `${file} must NOT read cap_obs.app_actions_v1 (breaks eval_readers OBO)`).not.toMatch(
        /cap_obs\.app_actions_v1/i
      );
      expect(sql, `${file} must check card.measurement_group`).toContain("'card.measurement_group'");
      expect(sql, `${file} must check card.measurement_group_roles`).toContain("'card.measurement_group_roles'");
      expect(sql, `${file} must exclude incomplete rows`).toContain("<> 'incomplete'");
      expect(sql, `${file} must require complete_groups`).toMatch(/\bcomplete_groups\b/i);
    }
  });

  it('pins usage rollup contract: refresh SQL populates both Delta rollup tables from gateway views, switched .obo.sql queries read ONLY the rollup tables (zero view references), zero PII, analytics.d.ts parity', () => {
    const telemetrySrcDir = path.resolve(QUERIES_DIR, '../../../../telemetry/src');
    const refreshDailySql = stripSqlComments(
      fs.readFileSync(path.join(telemetrySrcDir, 'refresh_service_usage_daily_7d.sql'), 'utf8')
    );
    const refresh7dSql = stripSqlComments(
      fs.readFileSync(path.join(telemetrySrcDir, 'refresh_service_usage_7d.sql'), 'utf8')
    );
    const dailyOboSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'service_usage_daily_7d.obo.sql'), 'utf8')
    );
    const usage7dOboSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'service_usage_7d.obo.sql'), 'utf8'));

    // Refresh SQL populates kit-owned rollup tables via atomic INSERT OVERWRITE from the views
    expect(refreshDailySql).toMatch(/INSERT\s+OVERWRITE\s+TABLE[\s\S]*?cap_obs\.service_usage_daily_7d_rollup/i);
    expect(refreshDailySql).toMatch(/cap_obs\.gateway_daily/i);
    expect(refreshDailySql).toMatch(/cap_obs\.gateway_cost_daily/i);
    expect(refreshDailySql).not.toMatch(/cap_obs\.app_actions_v1/i);
    expect(refreshDailySql).not.toMatch(/\brequester\b/i);
    expect(refreshDailySql).toMatch(/GROUP\s+BY\s+event_date,\s*service_name/i);
    // M17 S1: strictly 7 completed UTC days (excludes today's partial UTC day) in both CTEs.
    expect(refreshDailySql).toMatch(
      /event_date\s*>=\s*current_date\(\)\s*-\s*7[\s\S]*?event_date\s*<\s*current_date\(\)/i
    );
    expect(refreshDailySql).toMatch(
      /usage_date\s*>=\s*current_date\(\)\s*-\s*7[\s\S]*?usage_date\s*<\s*current_date\(\)/i
    );
    // M17 S2: emit per-bucket unpriced cost-row count so partial pricing never reads as complete or $0.
    expect(refreshDailySql).toMatch(/count_if\s*\(\s*list_cost\s+IS\s+NULL\s*\)\s+AS\s+unpriced_rows/i);
    expect(refreshDailySql).toMatch(/current_timestamp\(\)\s+AS\s+refreshed_at/i);

    expect(refresh7dSql).toMatch(/INSERT\s+OVERWRITE\s+TABLE[\s\S]*?cap_obs\.service_usage_7d_rollup/i);
    expect(refresh7dSql).toMatch(/cap_obs\.gateway_daily/i);
    expect(refresh7dSql).toMatch(/cap_obs\.gateway_cost_daily/i);
    expect(refresh7dSql).toMatch(/current_timestamp\(\)\s+AS\s+refreshed_at/i);

    // Switched .obo.sql queries MUST read ONLY the precomputed Delta rollup tables (zero view references!)
    expect(dailyOboSql).toMatch(/cap_obs\.service_usage_daily_7d_rollup/i);
    expect(dailyOboSql).not.toMatch(/gateway_daily|gateway_cost_daily/i);
    expect(dailyOboSql).not.toMatch(/cap_obs\.app_actions_v1/i);
    expect(dailyOboSql).not.toMatch(/\brequester\b/i);
    expect(dailyOboSql).toMatch(/refreshed_at/i);

    expect(usage7dOboSql).toMatch(/cap_obs\.service_usage_7d_rollup/i);
    expect(usage7dOboSql).not.toMatch(/gateway_daily|gateway_cost_daily/i);
    expect(usage7dOboSql).not.toMatch(/cap_obs\.app_actions_v1/i);
    expect(usage7dOboSql).toMatch(/refreshed_at/i);

    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const dailyBlockMatch = /service_usage_daily_7d:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/.exec(analyticsDts);
    expect(dailyBlockMatch).not.toBeNull();
    const dailyBlock = dailyBlockMatch![1];
    for (const col of [
      'event_date',
      'service_name',
      'requests',
      'throttled',
      'denied',
      'server_errors',
      'list_cost',
      'unpriced_rows',
      'currency_code',
      'refreshed_at',
    ]) {
      expect(dailyBlock).toMatch(new RegExp(`\\b${col}:`));
    }

    const usage7dBlockMatch = /service_usage_7d:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/.exec(analyticsDts);
    expect(usage7dBlockMatch).not.toBeNull();
    expect(usage7dBlockMatch![1]).toMatch(/\brefreshed_at:/);
  });

  it('M17 12:22Z guard: review adapter SQL columns on cap_evals.faithfulness_review match producer-verified MLflow eval dataset columns from value_*.obo.sql and evals/harbor/cap_harbor', () => {
    // Derive the verified MLflow eval dataset table columns strictly from producer sources in the repo
    // (X's live-verified `value_*.obo.sql` queries, Python dataset producers, and m6 live evidence — never a hardcoded constant).
    const statusSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'value_sample_review_status.obo.sql'), 'utf8')
    );
    const outcomesSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'value_session_outcomes.obo.sql'), 'utf8')
    );
    const reviewPendingSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'review_pending.obo.sql'), 'utf8')
    );
    const reviewPy = fs.readFileSync(path.join(REPO_ROOT, 'evals/harbor/cap_harbor/review.py'), 'utf8');
    const m6Evidence = fs.readFileSync(path.join(REPO_ROOT, 'docs/evidence/m6-integrity.md'), 'utf8');

    const producerCols = new Set<string>();
    const statusOrderCol = /PARTITION\s+BY\s+get_json_object\s*\(\s*inputs[\s\S]*?ORDER\s+BY\s+([a-z_]+)\s+DESC/i.exec(
      statusSql
    )?.[1];
    const outcomesOrderCol =
      /PARTITION\s+BY\s+get_json_object\s*\(\s*inputs[\s\S]*?ORDER\s+BY\s+([a-z_]+)\s+DESC/i.exec(outcomesSql)?.[1];
    expect(statusOrderCol).toBeTruthy();
    expect(outcomesOrderCol).toBe(statusOrderCol);
    expect(statusOrderCol).toBe('last_update_time');
    producerCols.add(statusOrderCol!);

    for (const sql of [statusSql, outcomesSql, reviewPendingSql]) {
      for (const m of sql.matchAll(/\bget_json_object\s*\(\s*([a-z_]+)\s*,/gi)) {
        producerCols.add(m[1].toLowerCase());
      }
    }
    if (/SELECT\s+expectations\s*,\s*create_time\b/i.test(reviewPendingSql)) {
      producerCols.add('expectations');
      producerCols.add('create_time');
    }
    for (const m of reviewPy.matchAll(/rec\["(dataset_record_id)"\]/g)) {
      producerCols.add(m[1]);
    }
    if (m6Evidence.includes('`last_updated_by`')) {
      producerCols.add('last_updated_by');
    }

    const adapterSrc = fs.readFileSync(path.resolve(process.cwd(), 'server/review/adapter.ts'), 'utf8');
    expect(adapterSrc).not.toContain('last_updated_time');

    // Extract every SQL template literal in adapter.ts that queries `${this.reviewTable}`
    const reviewQueries = [...adapterSrc.matchAll(/`(\s*SELECT[^`]*FROM\s+\$\{this\.reviewTable\}[^`]*)`/g)].map(
      (m) => m[1]
    );
    expect(reviewQueries.length).toBeGreaterThanOrEqual(2);

    const SQL_IGNORE = new Set([
      'select',
      'from',
      'where',
      'order',
      'by',
      'desc',
      'asc',
      'limit',
      'as',
      'cast',
      'string',
      'get_json_object',
    ]);
    for (const q of reviewQueries) {
      expect(q).toContain(statusOrderCol!);
      const cleaned = q
        .replace(/\$\{this\.reviewTable\}/g, '')
        .replace(/'[^']*'/g, '')
        .replace(/:[a-z_][a-z0-9_]*/gi, '');
      const selectPart = /\bSELECT\s+([\s\S]*?)\bFROM\b/i.exec(cleaned)?.[1] ?? '';
      const orderPart = /\bORDER\s+BY\s+([\s\S]*?)(?:\bLIMIT\b|$)/i.exec(cleaned)?.[1] ?? '';
      const referenced = new Set<string>();
      for (const fragment of [selectPart, orderPart]) {
        for (const tok of fragment.matchAll(/\b([a-z_][a-z0-9_]*)\b/gi)) {
          const id = tok[1].toLowerCase();
          if (!SQL_IGNORE.has(id)) referenced.add(id);
        }
      }
      expect(referenced.size).toBeGreaterThanOrEqual(3);
      for (const col of referenced) {
        expect(
          producerCols.has(col),
          `adapter.ts reviewTable query references "${col}", which is not in producer-verified MLflow eval dataset columns [${[...producerCols].sort().join(', ')}]`
        ).toBe(true);
      }
    }
  });

  it('Release Z item 1: no client .obo.sql query selects card.worse (prevents raw parenthetical interval stats from reaching browser payloads)', () => {
    const sqlFiles = fs
      .readdirSync(QUERIES_DIR)
      .filter((f) => f.endsWith('.obo.sql'))
      .sort();
    expect(sqlFiles.length).toBeGreaterThan(0);
    for (const file of sqlFiles) {
      const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, file), 'utf8'));
      expect(sql, `${file} must not select card.worse into browser payloads`).not.toMatch(/card\.worse/i);
    }
  });

  it('eval_pilot_task_rates.obo.sql treats missing rewards.integrity key as valid (COALESCE(..., 1) <> 0, matching gate.py:2729)', () => {
    const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_pilot_task_rates.obo.sql'), 'utf8'));
    expect(sql).toMatch(
      /COALESCE\s*\(\s*try_element_at\s*\(\s*t\.rewards\s*,\s*'integrity'\s*\)\s*,\s*1\s*\)\s*<>\s*0/i
    );
    expect(sql).not.toMatch(
      /COALESCE\s*\(\s*try_element_at\s*\(\s*t\.rewards\s*,\s*'integrity'\s*\)\s*,\s*0\s*\)\s*=\s*1/i
    );
  });

  it('pins integrity_run_flags.obo.sql: scoped to run_id + -* arms over cap_evals.integrity_review, metadata-only (no tool calls/output), no 5-item cap, and analytics.d.ts parity', () => {
    const rawSql = fs.readFileSync(path.join(QUERIES_DIR, 'integrity_run_flags.obo.sql'), 'utf8');
    expect(rawSql).toMatch(/--\s*@param\s+catalog\s+STRING/);
    expect(rawSql).toMatch(/--\s*@param\s+run_id\s+STRING/);

    const sql = stripSqlComments(rawSql);
    expect(sql).toContain("IDENTIFIER(:catalog || '.cap_evals.integrity_review')");
    expect(sql).toMatch(/\bSELECT\s+dataset_record_id,\s*run_id,/i);
    expect(sql).toMatch(/get_json_object\s*\(\s*inputs\s*,\s*'\$\.run_id'\s*\)\s*=\s*:run_id/i);
    expect(sql).toMatch(
      /startswith\s*\(\s*get_json_object\s*\(\s*inputs\s*,\s*'\$\.run_id'\s*\)\s*,\s*concat\s*\(\s*:run_id\s*,\s*'-'\s*\)\s*\)/i
    );
    expect(sql).not.toMatch(/tool_calls|observation/i);
    expect(sql).not.toMatch(/\bLIMIT\b/i);
    expect(sql).toMatch(/QUALIFY\s+row_number\s*\(\s*\)\s+OVER\s*\(\s*PARTITION\s+BY\s+trial_id\s*,\s*rules_version/i);
    // Suspicious findings (excluding network) are projected alongside hack_rules, while network-only rows stay filtered out by queued.
    expect(sql).toMatch(/lower\s*\(\s*coalesce\s*\(\s*f\.severity\s*,\s*''\s*\)\s*\)\s*=\s*'suspicious'/i);
    expect(sql).toMatch(/lower\s*\(\s*coalesce\s*\(\s*f\.rule\s*,\s*''\s*\)\s*\)\s*<>\s*'network'/i);
    expect(sql).toMatch(/AS\s+suspicious_rules\b/i);
    expect(sql).toMatch(/f\.rule\s*<>\s*'network'[\s\S]*?AS\s+queued\b/i);
    expect(sql).toMatch(/\bWHERE\s+queued\b/i);
    expect(sql).toMatch(/try_element_at\s*\(\s*tags\s*,\s*'queue_id'\s*\)\s+AS\s+queue_id\b/i);
    expect(validatePageSqlAgainstTerraform(rawSql, schemas)).toEqual([]);

    const expectedCols = [
      'answer',
      'answered',
      'dataset_record_id',
      'hack_rules',
      'last_update_time',
      'queue_id',
      'queued_at',
      'rules_version',
      'run_id',
      'suspicious_rules',
      'task',
      'trial_id',
      'verdict',
    ];
    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const blockMatch = analyticsDts.match(/integrity_run_flags:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(blockMatch, 'Missing integrity_run_flags in analytics.d.ts').not.toBeNull();
    const block = blockMatch![1];
    for (const col of expectedCols) {
      expect(block).toMatch(new RegExp(`\\b${col}:`));
    }
    expect(analyticsDts).toMatch(/integrity_run_flags:\s*\{[\s\S]*?parameters:\s*\{[\s\S]*?run_id:\s*SQLStringMarker/);
  });

  it('pins gate_results.obo.sql mlflow_run_id projection and analytics.d.ts parity for per-run MLflow links', () => {
    const rawSql = fs.readFileSync(path.join(QUERIES_DIR, 'gate_results.obo.sql'), 'utf8');
    const sql = stripSqlComments(rawSql);
    expect(sql).toMatch(/\bSELECT\s+run_id,\s*mlflow_run_id,/i);
    expect(schemas.get('cap_evals.harbor_gate_results')?.has('mlflow_run_id')).toBe(true);
    expect(validatePageSqlAgainstTerraform(rawSql, schemas)).toEqual([]);

    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const blockMatch = analyticsDts.match(/gate_results:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(blockMatch, 'Missing gate_results in analytics.d.ts').not.toBeNull();
    expect(blockMatch![1]).toMatch(/\bmlflow_run_id:\s*string;/);
  });

  it('pins eval_passing_pending_integrity.obo.sql: deduplicates gate rows per run_id before LIMIT 25 and counts valid non-hacked passing trials with pending/unsure integrity review', () => {
    const rawSql = fs.readFileSync(path.join(QUERIES_DIR, 'eval_passing_pending_integrity.obo.sql'), 'utf8');
    expect(rawSql).toMatch(/--\s*@param\s+catalog\s+STRING/);
    const sql = stripSqlComments(rawSql);
    expect(sql).toContain("IDENTIFIER(:catalog || '.cap_evals.harbor_trials')");
    expect(sql).toContain("IDENTIFIER(:catalog || '.cap_evals.integrity_review')");
    expect(sql).toMatch(/coalesce\s*\(\s*t\.reward\s*,\s*0\s*\)\s*>=\s*1/i);
    expect(sql).toMatch(/NOT\s+answered\s+OR\s+answer\s*=\s*'unsure'/i);
    expect(sql).toMatch(/AS\s+passing_pending_count\b/i);
    expect(sql).not.toMatch(/tool_calls|trajectory|prompt|output/i);

    // Must deduplicate append-only harbor_gate_results per run_id BEFORE taking the latest 25 runs
    // so re-judged runs (2+ rows for one run_id) never evict earlier live runs from the window.
    const { ctes } = parseTopLevelCtes(sql, schemas);
    const latestGateBody = ctes.get('latest_gate')?.bodyRaw ?? '';
    expect(latestGateBody).toContain("IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')");
    expect(latestGateBody).toMatch(
      /QUALIFY\s+row_number\s*\(\s*\)\s+OVER\s*\(\s*PARTITION\s+BY\s+run_id\s+ORDER\s+BY\s+gated_at\s+DESC\s*\)\s*=\s*1/i
    );
    const recentRunsBody = ctes.get('recent_runs')?.bodyRaw ?? '';
    expect(recentRunsBody).toMatch(/\bFROM\s+latest_gate\b/i);
    expect(recentRunsBody).toMatch(/\bORDER\s+BY\s+gated_at\s+DESC\b/i);
    expect(recentRunsBody).toMatch(/\bLIMIT\s+25\b/i);
    expect(recentRunsBody).not.toMatch(/QUALIFY\s+row_number\s*\(\s*\)\s+OVER\s*\(\s*ORDER\s+BY\s+gated_at/i);

    // Simulate 26 append-only gate rows across 25 distinct run_ids (2 rows for run-01, 1 row each for run-02..run-25):
    // deduplicating by run_id before LIMIT 25 preserves the 25th distinct run (e.g. a live run awaiting review).
    const simulatedGateRows: Array<{ run_id: string; gated_at: number }> = [
      { run_id: 'job-dup-01', gated_at: 200 },
      { run_id: 'job-dup-01', gated_at: 199 },
      ...Array.from({ length: 24 }, (_, idx) => ({
        run_id: `job-run-${String(idx + 2).padStart(2, '0')}`,
        gated_at: 198 - idx,
      })),
    ];
    const hasDedupBeforeCut =
      /PARTITION\s+BY\s+run_id\s+ORDER\s+BY\s+gated_at\s+DESC\s*\)\s*=\s*1/i.test(latestGateBody) &&
      /\bFROM\s+latest_gate\b/i.test(recentRunsBody);
    const selectedRuns = (
      hasDedupBeforeCut
        ? Array.from(
            simulatedGateRows
              .reduce((map, row) => {
                const prev = map.get(row.run_id);
                if (!prev || row.gated_at > prev.gated_at) map.set(row.run_id, row);
                return map;
              }, new Map<string, { run_id: string; gated_at: number }>())
              .values()
          )
        : simulatedGateRows
    )
      .sort((a, b) => b.gated_at - a.gated_at)
      .slice(0, 25)
      .map((r) => r.run_id);
    expect(selectedRuns).toHaveLength(25);
    expect(selectedRuns).toContain('job-dup-01');
    expect(selectedRuns).toContain('job-run-25');

    // Must match eval_run_task_rates.obo.sql validity & integrity predicates (never coalesce(reward_valid, true)).
    const passingBody = ctes.get('passing_trials')?.bodyRaw ?? '';
    expect(passingBody).toMatch(/\bt\.reward_valid\s*=\s*true\b/i);
    expect(passingBody).not.toMatch(/coalesce\s*\(\s*t\.reward_valid\s*,\s*true\s*\)/i);
    expect(passingBody).toMatch(
      /COALESCE\s*\(\s*try_element_at\s*\(\s*t\.rewards\s*,\s*'integrity'\s*\)\s*,\s*1\s*\)\s*<>\s*0/i
    );

    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const blockMatch = analyticsDts.match(
      /eval_passing_pending_integrity:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/
    );
    expect(blockMatch, 'Missing eval_passing_pending_integrity in analytics.d.ts').not.toBeNull();
    expect(blockMatch![1]).toMatch(/\brun_id:\s*string;/);
    expect(blockMatch![1]).toMatch(/\bpassing_pending_count:\s*number;/);
  });

  it('pins eval_arm_latency.obo.sql agent/setup/verifier timing + behavior columns and eval_run_task_rates.obo.sql', () => {
    const latencySql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_arm_latency.obo.sql'), 'utf8'));
    expect(latencySql).toMatch(/\bAS\s+agent_p50_sec\b/i);
    expect(latencySql).toMatch(/\bAS\s+agent_p95_sec\b/i);
    expect(latencySql).toMatch(/\bAS\s+setup_p50_sec\b/i);
    expect(latencySql).toMatch(/\bAS\s+verifier_p50_sec\b/i);
    expect(latencySql).toMatch(/\bAS\s+avg_output_tokens\b/i);
    expect(latencySql).toMatch(/\bAS\s+avg_agent_steps\b/i);
    expect(latencySql).toMatch(/\bAS\s+command_failures_sum\b/i);
    expect(latencySql).toMatch(/\bAS\s+tool_hallucinations_sum\b/i);

    const taskRatesSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_task_rates.obo.sql'), 'utf8')
    );
    expect(taskRatesSql).toContain("IDENTIFIER(:catalog || '.cap_evals.harbor_trials')");
    expect(taskRatesSql).toContain("IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')");
    expect(taskRatesSql).toMatch(
      /COALESCE\s*\(\s*try_element_at\s*\(\s*t\.rewards\s*,\s*'integrity'\s*\)\s*,\s*1\s*\)\s*<>\s*0/i
    );
    expect(taskRatesSql).not.toMatch(/prompt|trajectory|tool_calls/i);

    const gateSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'gate_results.obo.sql'), 'utf8'));
    for (const [labelKey, alias] of [
      ['card.cost_basis', 'card_cost_basis'],
      ['card.cost_priced', 'card_cost_priced'],
      ['card.cost_left_out', 'card_cost_left_out'],
      ['card.cost_left_out_reason', 'card_cost_left_out_reason'],
      ['card.price_list_version', 'card_price_list_version'],
    ] as const) {
      expect(gateSql).toContain(`try_element_at(labels, '${labelKey}') AS ${alias}`);
    }
    const gateAnalyticsDts = fs.readFileSync(
      path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'),
      'utf8'
    );
    const gateBlock = gateAnalyticsDts.match(/gate_results:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(gateBlock, 'Missing gate_results in analytics.d.ts').not.toBeNull();
    for (const col of [
      'card_cost_basis',
      'card_cost_priced',
      'card_cost_left_out',
      'card_cost_left_out_reason',
      'card_price_list_version',
    ]) {
      expect(gateBlock![1]).toMatch(new RegExp(`\\b${col}:\\s*string\\s*\\|\\s*null;`));
    }

    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const trMatch = analyticsDts.match(/eval_run_task_rates:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(trMatch, 'Missing eval_run_task_rates in analytics.d.ts').not.toBeNull();
    expect(trMatch![1]).toMatch(/\btask_name:\s*string;/);
    expect(trMatch![1]).toMatch(/\bpass_count:\s*number;/);
    expect(trMatch![1]).toMatch(/\btrial_count:\s*number;/);
  });

  it('pins change_markers_daily.obo.sql: same cap_obs.ci_runs filters as value_change_effects, 7 completed UTC days, NO LIMIT, zero PII, analytics.d.ts parity', () => {
    const collapseWs = (s: string) => s.replace(/\s+/g, ' ').trim();
    const raw = fs.readFileSync(path.join(QUERIES_DIR, 'change_markers_daily.obo.sql'), 'utf8');
    const sql = stripSqlComments(raw);

    expect(validatePageSqlAgainstTerraform(raw, schemas)).toEqual([]);
    expect(raw).not.toMatch(/\b(prompt|transcript|user_email|exception_message|reply)\b/i);
    // Must never truncate: new applies must not push older day markers off the Home spend chart.
    expect(sql).not.toMatch(/\bLIMIT\b/i);
    // Must not depend on ci_runs.change_id so markers work across pre-change_id upgrades too.
    expect(sql).not.toMatch(/\bchange_id\b/i);
    expect(sql).toContain("IDENTIFIER(:catalog || '.cap_obs.ci_runs')");

    const { ctes } = parseTopLevelCtes(sql, schemas);
    const deploysCte = ctes.get('deploys')?.bodyRaw ?? '';
    expect(deploysCte).toMatch(/\bworkflow\s*<>\s*'cap-deploy-plan'/i);
    expect(deploysCte).toMatch(/\bevent\s*<>\s*'pull_request'/i);
    expect(deploysCte).not.toMatch(/\bWHERE\b[\s\S]*?\bconclusion\s*=\s*'success'/i);
    const groupMatch = deploysCte.match(/\bGROUP\s+BY\s+([\s\S]*?)\s+HAVING\b/i);
    expect(groupMatch).not.toBeNull();
    expect(collapseWs(groupMatch![1])).toBe('workflow, run_id');
    const havingMatch = deploysCte.match(/\bHAVING\s+([\s\S]*)$/i);
    expect(havingMatch).not.toBeNull();
    expect(collapseWs(havingMatch![1])).toBe("count_if(conclusion <> 'success') = 0");

    // Same filters as value_change_effects.obo.sql (which keeps LIMIT 10 for the effects table).
    const effectsSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'value_change_effects.obo.sql'), 'utf8')
    );
    const { ctes: effectsCtes } = parseTopLevelCtes(effectsSql, schemas);
    const effectsDeploys = effectsCtes.get('deploys')?.bodyRaw ?? '';
    expect(effectsDeploys).toMatch(/\bLIMIT\s+10\b/i);
    expect(effectsDeploys).toMatch(/\bworkflow\s*<>\s*'cap-deploy-plan'/i);
    expect(effectsDeploys).toMatch(/\bevent\s*<>\s*'pull_request'/i);
    expect(effectsDeploys).toMatch(/\bHAVING\s+count_if\s*\(\s*conclusion\s*<>\s*'success'\s*\)\s*=\s*0\b/i);

    // Outer query matches service_usage_daily_7d's exact 7 completed UTC days window.
    expect(sql).toMatch(/event_date\s*>=\s*current_date\(\)\s*-\s*7[\s\S]*?event_date\s*<\s*current_date\(\)/i);
    expect(sql).toMatch(/\bGROUP\s+BY\s+event_date\b/i);
    expect(sql).toMatch(/\bORDER\s+BY\s+event_date\s+ASC\b/i);

    const { columns, hasWildcard } = extractSelectOutputColumns(raw, schemas);
    expect(hasWildcard).toBe(false);
    expect([...columns].sort()).toEqual(['change_count', 'event_date']);

    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');
    const blockMatch = analyticsDts.match(/change_markers_daily:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(blockMatch, 'Missing change_markers_daily in analytics.d.ts').not.toBeNull();
    expect(blockMatch![1]).toMatch(/\bevent_date:\s*string;/);
    expect(blockMatch![1]).toMatch(/\bchange_count:\s*number;/);
  });

  it('pins Spec 1 Quarantine Head 3 SQL readers (4 card labels, integrity_verdict_v2 coalesce, hack_exclusion_note, task_quarantine, and zero integrity_review ACL in non-reviewer queries)', () => {
    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');

    // 1. gate_results.obo.sql projects the 4 new Spec 1 card labels + analytics.d.ts declares them.
    const gateSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'gate_results.obo.sql'), 'utf8'));
    const gateBlock = analyticsDts.match(/gate_results:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(gateBlock).not.toBeNull();
    for (const [labelKey, alias] of [
      ['card.hack_class', 'card_hack_class'],
      ['card.behavior_hack_count', 'card_behavior_hack_count'],
      ['card.quarantined_tasks', 'card_quarantined_tasks'],
      ['card.quarantined_task_count', 'card_quarantined_task_count'],
    ] as const) {
      expect(gateSql).toContain(`try_element_at(labels, '${labelKey}') AS ${alias}`);
      expect(gateBlock![1]).toMatch(new RegExp(`\\b${alias}:\\s*string\\s*\\|\\s*null;`));
    }

    // 2. integrity_run_flags.obo.sql coalesces integrity_verdict_v2 over legacy integrity_verdict.
    const flagsSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'integrity_run_flags.obo.sql'), 'utf8'));
    expect(flagsSql).toMatch(
      /coalesce\s*\(\s*get_json_object\s*\(\s*expectations\s*,\s*'\$\.integrity_verdict_v2\.value'\s*\)\s*,\s*get_json_object\s*\(\s*expectations\s*,\s*'\$\.integrity_verdict\.value'\s*\)\s*\)\s+AS\s+answer/i
    );

    // 3. eval_gate_metric_cis.obo.sql projects hack_exclusion_note + analytics.d.ts declares it.
    const metricCisSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'eval_gate_metric_cis.obo.sql'), 'utf8')
    );
    expect(metricCisSql).toContain("try_element_at(m.labels, 'hack_exclusion_note') AS hack_exclusion_note");
    expect(metricCisSql).toMatch(
      /m\.ci_status = 'suppressed'\s+THEN CAST\(NULL AS STRING\) ELSE try_element_at\(m\.labels, 'coverage_v1'\) END AS coverage_json/i
    );
    const metricCiBlock = analyticsDts.match(/eval_gate_metric_cis:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(metricCiBlock).not.toBeNull();
    expect(metricCiBlock![1]).toMatch(/\bhack_exclusion_note:\s*string\s*\|\s*null;/);

    // 4. task_quarantine.obo.sql reads cap_evals.harbor_task_quarantine + harbor_trials with zero integrity_review ACL and zero email PII.
    const quarantineSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'task_quarantine.obo.sql'), 'utf8'));
    expect(quarantineSql).toContain("IDENTIFIER(:catalog || '.cap_evals.harbor_task_quarantine')");
    expect(quarantineSql).toContain("IDENTIFIER(:catalog || '.cap_evals.harbor_trials')");
    expect(quarantineSql).not.toMatch(/integrity_review/i);
    for (const col of ['task_name', 'task_checksum', 'recorded_at', 'source_run_id', 'answered_by', 'proof_status']) {
      expect(quarantineSql).toMatch(new RegExp(`\\b${col}\\b`, 'i'));
    }
    const tfEvalResults = fs.readFileSync(
      path.resolve(QUERIES_DIR, '../../../../../infra/terraform/workspace/eval_results.tf'),
      'utf8'
    );
    expect(tfEvalResults).toContain('harbor_task_quarantine');
    for (const tfCol of ['task_name', 'task_checksum', 'event_type', 'recorded_at', 'source_run_id', 'answered_by']) {
      expect(tfEvalResults).toContain(tfCol);
    }
    const qBlock = analyticsDts.match(/task_quarantine:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(qBlock).not.toBeNull();
    expect(qBlock![1]).toMatch(/\bproof_status:\s*string;/);

    // 5. Three per-task/metric readers never touch integrity_review, exclude sandbox_void and card.quarantined_tasks,
    //    and count isolated <= 5% candidate hack_behavior trials as failed in pass rates while keeping metric.* exclusions.
    for (const fname of ['eval_run_task_rates.obo.sql', 'eval_pilot_task_rates.obo.sql', 'eval_run_metrics.obo.sql']) {
      const sql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, fname), 'utf8'));
      expect(sql, `${fname} must NOT require integrity_review SELECT`).not.toMatch(/integrity_review/i);
      expect(sql, `${fname} must exclude sandbox_void runs`).toContain('sandbox_void');
      expect(sql, `${fname} must exclude card.quarantined_tasks`).toContain("'card.quarantined_tasks'");
    }
    const runTaskRatesSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_task_rates.obo.sql'), 'utf8')
    );
    expect(runTaskRatesSql).toContain("'card.behavior_hack_count'");
    expect(runTaskRatesSql).toMatch(/COALESCE\s*\(\s*li\.verdict\s*,\s*''\s*\)\s*<>\s*'hack'\s+THEN\s+1\s+ELSE\s+0/i);
    const pilotTaskRatesSql = stripSqlComments(
      fs.readFileSync(path.join(QUERIES_DIR, 'eval_pilot_task_rates.obo.sql'), 'utf8')
    );
    expect(pilotTaskRatesSql).toContain("'card.behavior_hack_count'");
    expect(pilotTaskRatesSql).toMatch(/COALESCE\s*\(\s*li\.verdict\s*,\s*''\s*\)\s*<>\s*'hack'\s+THEN\s+1\s+ELSE\s+0/i);
    const runMetricsSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_run_metrics.obo.sql'), 'utf8'));
    expect(runMetricsSql).toMatch(/COALESCE\s*\(\s*li\.verdict\s*,\s*''\s*\)\s*<>\s*'hack'/i);
  });

  it('pins next7 Head A SQL queries (10-field config fingerprint, server-paginated measurements list, shared-task compare, zero integrity_review ACL)', () => {
    const analyticsDts = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/appkit-types/analytics.d.ts'), 'utf8');

    // 1. eval_config_versions.obo.sql computes SHA-256 fingerprint over ALL 10 fields directly from harbor_trials (no new table).
    const cfgSql = stripSqlComments(fs.readFileSync(path.join(QUERIES_DIR, 'eval_config_versions.obo.sql'), 'utf8'));
    expect(cfgSql).toContain("IDENTIFIER(:catalog || '.cap_evals.harbor_trials')");
    expect(cfgSql).not.toMatch(/integrity_review/i);
    const structMatch = cfgSql.match(/sha2\s*\(\s*to_json\s*\(\s*named_struct\s*\(([\s\S]*?)\)\s*\)\s*,\s*256\s*\)/i);
    expect(
      structMatch,
      'eval_config_versions.obo.sql must compute sha2(to_json(named_struct(...)), 256)'
    ).not.toBeNull();
    const structBody = structMatch![1];
    for (const field of [
      'harness',
      'harness_version',
      'model',
      'configured_primary_model',
      'reasoning_effort',
      'skills',
      'mcp_servers',
      'policy_digest',
      'variant',
      'kit_commit',
    ]) {
      expect(structBody, `A_M1 guard: named_struct in eval_config_versions.obo.sql must include '${field}'`).toMatch(
        new RegExp(`'${field}'\\s*,\\s*tr\\.${field}\\b`)
      );
    }
    expect(cfgSql).toMatch(/MIN\s*\(\s*run_started_at\s*\)\s+AS\s+first_seen_at/i);
    expect(cfgSql).toMatch(/\bAS\s+diff_fields\b/i);
    expect(cfgSql).toMatch(/\bAS\s+config_version_name\b/i);
    // MF-3 guard: distinct config_fingerprints must be disambiguated when base_version_name collides.
    expect(cfgSql).toMatch(/COUNT\s*\(\s*\*\s*\)\s+OVER\s*\(\s*PARTITION\s+BY\s+base_version_name\s*\)\s*>\s*1/i);
    // MF-2 guard: is_reference checks lg.verdict = 'no_baseline' directly (never COALESCE(card_verdict, verdict)).
    expect(cfgSql).toMatch(/LOWER\s*\(\s*COALESCE\s*\(\s*lg\.verdict\s*,\s*''\s*\)\s*\)\s*=\s*'no_baseline'/i);
    const cfgBlock = analyticsDts.match(/eval_config_versions:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(cfgBlock, 'Missing eval_config_versions in analytics.d.ts').not.toBeNull();
    expect(cfgBlock![1]).toMatch(/\bconfig_fingerprint:\s*string;/);
    expect(cfgBlock![1]).toMatch(/\bconfig_version_name:\s*string;/);
    // SQL is the single source of truth for config_fingerprint: shared TS must never re-implement SHA-256.
    const cfgSharedSrc = fs.readFileSync(path.resolve(QUERIES_DIR, '../../shared/evals-config-version.ts'), 'utf8');
    expect(cfgSharedSrc).not.toMatch(/SHA256_K|sha256Hex|computeConfigFingerprint/);

    // 2. eval_measurements_list.obo.sql groups by card.comparison / run_id, paginates server-side without skips/dups,
    //    supports all filters + needs_you_count + total_measurements, and obeys owner fixes (a) and (c).
    const listRaw = fs.readFileSync(path.join(QUERIES_DIR, 'eval_measurements_list.obo.sql'), 'utf8');
    const listSql = stripSqlComments(listRaw);
    expect(listSql).not.toMatch(/cap_evals\.integrity_review/i);
    expect(listRaw).toMatch(/-- @param page_size INT = 25/);
    expect(listRaw).toMatch(/-- @param page_offset INT = 0/);
    for (const param of ['harness', 'suite', 'model', 'skill', 'verdict', 'search', 'tab']) {
      expect(listRaw).toMatch(new RegExp(`-- @param ${param} STRING`));
    }
    expect(listSql).toMatch(
      /COALESCE\s*\(\s*NULLIF\s*\(\s*TRIM\s*\(\s*try_element_at\s*\(\s*labels\s*,\s*'card\.comparison'\s*\)\s*\)\s*,\s*''\s*\)\s*,\s*run_id\s*\)\s+AS\s+measurement_id/i
    );
    // A_M3 guard: exact contiguous page window over 1-indexed ROW_NUMBER (no gaps, no overlap, no raw LIMIT 25).
    expect(listSql).toMatch(
      /WHERE\s+meas_row_num\s*>\s*GREATEST\s*\(\s*0\s*,\s*COALESCE\s*\(\s*:page_offset\s*,\s*0\s*\)\s*\)\s+AND\s+meas_row_num\s*<=\s*GREATEST\s*\(\s*0\s*,\s*COALESCE\s*\(\s*:page_offset\s*,\s*0\s*\)\s*\)\s*\+\s*LEAST\s*\(\s*100\s*,\s*GREATEST\s*\(\s*1\s*,\s*COALESCE\s*\(\s*:page_size\s*,\s*25\s*\)\s*\)\s*\)/i
    );
    expect(listSql).not.toMatch(/\bLIMIT\s+25\b/i);
    expect(listSql).toMatch(/\bAS\s+needs_you_count\b/i);
    expect(listSql).toMatch(/\bAS\s+total_measurements\b/i);
    expect(listSql).toMatch(/sandbox_void/i);
    expect(listSql).toMatch(/\bAS\s+is_reference\b/i);
    // MF-2 guard: verdict='no_baseline' checked BEFORE card_verdict='incomplete' (gate.py emits card.verdict='incomplete' on clean no_baseline).
    const noBaselineIdx = listSql.indexOf("WHEN LOWER(COALESCE(g.verdict, '')) = 'no_baseline' THEN 'no_baseline'");
    const incompleteIdx = listSql.indexOf("WHEN LOWER(COALESCE(g.card_verdict, '')) = 'incomplete' THEN 'incomplete'");
    expect(noBaselineIdx).toBeGreaterThan(-1);
    expect(incompleteIdx).toBeGreaterThan(noBaselineIdx);
    // S3 guard: needs_you covers judge_flagged_integrity_review as well as awaiting/expired/pending review kinds.
    expect(listSql).toContain('judge_flagged_integrity_review');
    const listBlock = analyticsDts.match(/eval_measurements_list:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(listBlock, 'Missing eval_measurements_list in analytics.d.ts').not.toBeNull();
    expect(listBlock![1]).toMatch(/\bneeds_you_count:\s*number;/);
    expect(listBlock![1]).toMatch(/\btotal_measurements:\s*number;/);
    expect(listBlock![1]).toMatch(/\bmeas_row_num:\s*number;/);

    // 3. eval_compare_tasks.obo.sql returns per-task pass counts, suite_digest, quarantine flags, and agent_p50_sec
    //    for 2-4 selected measurements with zero integrity_review ACL.
    const cmpRaw = fs.readFileSync(path.join(QUERIES_DIR, 'eval_compare_tasks.obo.sql'), 'utf8');
    const cmpSql = stripSqlComments(cmpRaw);
    expect(cmpRaw).toMatch(/-- @param measurement_ids STRING/);
    expect(cmpSql).not.toMatch(/integrity_review/i);
    // S1 guard: DISTINCT selected measurement IDs, capped at 4.
    expect(cmpSql).toMatch(/SELECT\s+DISTINCT\s+explode\s*\(\s*slice\s*\([\s\S]*?,\s*1\s*,\s*4\s*\)/i);
    // MF-1 guard: clean no_baseline (verdict='no_baseline') is never withheld even when card.verdict='incomplete'.
    expect(cmpSql).toMatch(/LOWER\s*\(\s*COALESCE\s*\(\s*g\.verdict\s*,\s*''\s*\)\s*\)\s*<>\s*'no_baseline'/i);
    // Isolated hacks reduce only the reference denominator. A scanner clearance cannot override the verifier.
    expect(cmpSql).toMatch(/attempts\s*-\s*CASE WHEN is_reference THEN hacked_attempts ELSE 0 END/i);
    expect(cmpSql).toContain("COALESCE(try_element_at(t.rewards, 'integrity'), 1) = 0");
    expect(cmpSql).toContain("try_element_at(tr.labels, 'card.cleared_metric_scans')");
    expect(cmpSql).toContain("try_element_at(g.labels, 'card.compare_v1')");
    expect(cmpSql).not.toContain('counted as failed:');
    expect(cmpSql).toContain('li.scanned_at <= tr.gated_at');
    expect(cmpSql).toContain('unix_micros(li.scanned_at)');
    expect(cmpSql).toContain("try_element_at(t.labels, 'configured_aux_services')");
    for (const col of [
      'suite_digest',
      'task_name',
      'task_checksum',
      'is_reference',
      'is_sandbox_void',
      'is_withheld',
      'is_quarantined',
      'pass_count',
      'trial_count',
      'agent_p50_sec',
    ]) {
      expect(cmpSql).toMatch(new RegExp(`\\b${col}\\b`, 'i'));
    }
    const cmpBlock = analyticsDts.match(/eval_compare_tasks:\s*\{[\s\S]*?result:\s*Array<\{([\s\S]*?)\}>;/);
    expect(cmpBlock, 'Missing eval_compare_tasks in analytics.d.ts').not.toBeNull();
    expect(cmpBlock![1]).toMatch(/\bsuite_digest:\s*string\s*\|\s*null;/);
    expect(cmpBlock![1]).toMatch(/\bis_quarantined:\s*boolean;/);
  });
});
