import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  CHANGES_HUB_TABS,
  EVALS_HUB_TABS,
  OLD_ROUTE_REDIRECTS,
  USAGE_HUB_TABS,
  buildPreservedRedirectTarget,
  resolveEvalsHubView,
  resolveHubView,
} from './navigation';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(THIS_DIR, '../../..');
const CLIENT_SRC = path.join(APP_ROOT, 'client/src');
const SHARED_DIR = path.join(APP_ROOT, 'shared');

const KNOWN_CANONICAL_ROUTES = new Set(['/', '/usage', '/catalog', '/evals', '/changes', '/review']);
const REDIRECT_BY_FROM = new Map(OLD_ROUTE_REDIRECTS.map((r) => [r.from, r]));

const BENCHMARKS_TABS = new Set(['suites', 'create', 'runs']);
const CATALOG_TABS = new Set(['models', 'mcp', 'skills', 'harnesses']);
const BENCHMARKS_RUNBOOKS = new Set(['value-suite']);

/**
 * Maps each canonical `(pathname, view)` surface to the page + child component files mounted on that view,
 * so any `#anchor` is verified to actually render on the destination route/view (not hidden inside a
 * different view or a closed dialog).
 */
const ROUTE_VIEW_COMPONENT_FILES: Readonly<Record<string, readonly string[]>> = {
  '/::default': ['client/src/pages/Value.tsx', 'client/src/components/ValueHeadlineCard.tsx'],
  '/usage::overview': ['client/src/pages/Overview.tsx', 'client/src/components/UsageAdoptionBreakdown.tsx'],
  '/usage::fleet': ['client/src/pages/Fleet.tsx'],
  '/catalog::default': ['client/src/pages/Parts.tsx'],
  '/evals::evals': ['client/src/pages/Evals.tsx', 'client/src/components/EvalsListView.tsx'],
  '/evals::benchmarks': [
    'client/src/pages/Benchmarks.tsx',
    'client/src/components/FailureClustersSection.tsx',
    'client/src/components/BenchmarkTaskUploadPanel.tsx',
  ],
  '/changes::change-sets': ['client/src/pages/ChangeSets.tsx', 'client/src/components/ChangeEffectSection.tsx'],
  '/changes::deployments': ['client/src/pages/ChangeSets.tsx'],
  '/changes::history': ['client/src/pages/ChangeSets.tsx'],
  '/review::default': ['client/src/pages/Review.tsx'],
};

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'dist' || entry.name === 'node_modules' || entry.name === '__fixtures__') continue;
      walkSourceFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

interface ExtractedLink {
  file: string;
  line: number;
  target: string;
}

function isCandidateInAppLink(value: string): boolean {
  if (!value.startsWith('/') || value.startsWith('//')) return false;
  if (!value.includes('?') && !value.includes('#')) return false;
  if (value.startsWith('/api/')) return false;
  if (value.includes('${')) return false;
  return true;
}

/**
 * Extracts every string literal (including no-substitution template literals) starting with `/` that
 * contains `?` or `#`, excluding `/api/` and `${...}` interpolations, using TypeScript's TS/TSX AST
 * so `//`, `/* *\/`, and `{/* *\/}` comments and regex literals are ignored while multiline ternaries,
 * `to={'...'}`, `navigate('...')`, and object fields are all captured.
 */
function extractInAppLinksFromSource(source: string, relFile: string): ExtractedLink[] {
  const scriptKind = relFile.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(relFile, source, ts.ScriptTarget.Latest, false, scriptKind);
  const links: ExtractedLink[] = [];

  function visit(node: ts.Node): void {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const target = node.text;
      if (isCandidateInAppLink(target)) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        links.push({ file: relFile, line, target });
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return links;
}

function extractInAppLinks(): ExtractedLink[] {
  const files = [...walkSourceFiles(CLIENT_SRC), ...walkSourceFiles(SHARED_DIR)];
  const links: ExtractedLink[] = [];
  for (const file of files) {
    const rel = path.relative(APP_ROOT, file);
    const source = fs.readFileSync(file, 'utf8');
    links.push(...extractInAppLinksFromSource(source, rel));
  }
  return links;
}

function collectMountedIds(routeKey: string): Set<string> {
  const relFiles = ROUTE_VIEW_COMPONENT_FILES[routeKey] ?? [];
  const ids = new Set<string>();
  const idRe = /\bid\s*=\s*["']([a-z0-9_-]+)["']/gi;
  for (const rel of relFiles) {
    const full = path.join(APP_ROOT, rel);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8');
    let m: RegExpExecArray | null;
    while ((m = idRe.exec(text)) !== null) {
      ids.add(m[1]);
    }
  }
  return ids;
}

function validateInAppLinks(links: readonly ExtractedLink[]): string[] {
  const problems: string[] = [];

  for (const link of links) {
    const parsed = new URL(link.target, 'https://app.local');
    let pathname = parsed.pathname;
    let search = parsed.search;
    let hash = parsed.hash;

    // Resolve legacy route redirects using the real helper from navigation.ts.
    const redirect = REDIRECT_BY_FROM.get(pathname);
    if (redirect) {
      const resolved = buildPreservedRedirectTarget(redirect.toPath, search, hash, redirect.defaultParams);
      pathname = resolved.pathname;
      search = resolved.search;
      hash = resolved.hash;
    }

    if (!KNOWN_CANONICAL_ROUTES.has(pathname)) {
      problems.push(`${link.file}:${link.line} -> ${link.target}: unknown route ${pathname}`);
      continue;
    }

    const qs = new URLSearchParams(search);
    const rawView = qs.get('view');
    let resolvedView = 'default';

    if (pathname === '/usage') {
      if (rawView && !USAGE_HUB_TABS.some((t) => t.view === rawView)) {
        problems.push(`${link.file}:${link.line} -> ${link.target}: unknown /usage view=${rawView}`);
        continue;
      }
      resolvedView = resolveHubView(qs, USAGE_HUB_TABS, 'overview');
    } else if (pathname === '/evals') {
      if (rawView && !EVALS_HUB_TABS.some((t) => t.view === rawView)) {
        problems.push(`${link.file}:${link.line} -> ${link.target}: unknown /evals view=${rawView}`);
        continue;
      }
      resolvedView = resolveEvalsHubView(qs);
    } else if (pathname === '/changes') {
      if (rawView && !CHANGES_HUB_TABS.some((t) => t.view === rawView)) {
        problems.push(`${link.file}:${link.line} -> ${link.target}: unknown /changes view=${rawView}`);
        continue;
      }
      resolvedView = resolveHubView(qs, CHANGES_HUB_TABS, 'history');
    } else if (rawView) {
      problems.push(`${link.file}:${link.line} -> ${link.target}: unexpected ?view=${rawView} on ${pathname}`);
    }

    const rawTab = qs.get('tab');
    if (rawTab) {
      if (pathname === '/evals' && resolvedView === 'benchmarks') {
        if (!BENCHMARKS_TABS.has(rawTab)) {
          problems.push(`${link.file}:${link.line} -> ${link.target}: unknown Benchmarks tab=${rawTab}`);
        }
      } else if (pathname === '/catalog') {
        if (!CATALOG_TABS.has(rawTab)) {
          problems.push(`${link.file}:${link.line} -> ${link.target}: unknown Catalog tab=${rawTab}`);
        }
      } else {
        problems.push(
          `${link.file}:${link.line} -> ${link.target}: unexpected ?tab=${rawTab} on ${pathname} (${resolvedView})`
        );
      }
    }

    const rawRunbook = qs.get('runbook');
    if (rawRunbook) {
      if (!(pathname === '/evals' && resolvedView === 'benchmarks' && BENCHMARKS_RUNBOOKS.has(rawRunbook))) {
        problems.push(
          `${link.file}:${link.line} -> ${link.target}: unsupported ?runbook=${rawRunbook} on ${pathname} (${resolvedView})`
        );
      }
    }

    if (hash && hash.length > 1) {
      const anchorId = hash.slice(1);
      const routeKey = `${pathname}::${resolvedView}`;
      const mountedIds = collectMountedIds(routeKey);
      if (!mountedIds.has(anchorId)) {
        problems.push(
          `${link.file}:${link.line} -> ${link.target}: #${anchorId} is NOT mounted on ${routeKey} (found: ${Array.from(mountedIds).join(', ') || 'none'})`
        );
      }
    }
  }

  return problems;
}

describe('Systemic in-app route, ?view=, ?tab=, ?runbook=, and #anchor contract', () => {
  it('extracts links from multiline ternaries, JSX expression attributes, navigate() calls, and ignores comments and /api/', () => {
    const sample = [
      `// '/evals#commented-out'`,
      `/* '/evals#block-commented' */`,
      `const api = '/api/cc/benchmarks?n=1';`,
      'const interpolated = `/evals?run=${id}`;',
      `const item = {`,
      `  to:`,
      `    flag`,
      `      ? '/changes/123'`,
      `      : '/changes?view=change-sets#dead-ternary',`,
      `};`,
      `function View() {`,
      `  navigate('/evals#dead-navigate');`,
      `  return <Link to={'/evals#dead-jsx-expr'}>{/* '/evals#jsx-comment' */}</Link>;`,
      `}`,
    ].join('\n');

    const extracted = extractInAppLinksFromSource(sample, 'synthetic.tsx');
    expect(extracted.map((l) => l.target)).toEqual([
      '/changes?view=change-sets#dead-ternary',
      '/evals#dead-navigate',
      '/evals#dead-jsx-expr',
    ]);

    const problems = validateInAppLinks(extracted);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain('#dead-ternary');
    expect(problems[1]).toContain('#dead-navigate');
    expect(problems[2]).toContain('#dead-jsx-expr');
  });

  it('verifies every in-app link with ? or # resolves to a live route, view, tab, runbook, and mounted anchor', () => {
    const links = extractInAppLinks();
    expect(links.length).toBeGreaterThanOrEqual(33);
    expect(links.some((l) => l.file === 'client/src/lib/home-attention.ts' && l.line === 235)).toBe(true);

    expect(validateInAppLinks(links)).toEqual([]);
  });
});
