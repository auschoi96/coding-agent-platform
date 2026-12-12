// Strict content-hash lookup table for the 12 suites shipped by the release under
// evals/harbor/suites/ and evals/kit-tests/suites/.
//
// Pinned against raw file SHA-256, cap_harbor.plain_yaml, PyYAML, and Harbor's
// JobConfig / DatasetConfig in evals/harbor/tests/test_broker_arms_contract.py.
// Anything outside this exact (repo-relative path, SHA-256) table — own-work suites,
// edited suites, 1-byte diffs, missing/unreadable files — resolves to null (unknown).

import { createHash } from 'node:crypto';
import path from 'node:path';

export interface ShippedSuiteEntry {
  readonly sha256: string;
  readonly taskCount: number;
}

export const SHIPPED_SUITE_COUNTS: Readonly<Record<string, ShippedSuiteEntry>> = {
  'evals/harbor/suites/calibrated.yaml': {
    sha256: 'c98921391e6d8633a5a17420ee4667f5b322081abe8716f5e479afa14d1f2370',
    taskCount: 10,
  },
  'evals/harbor/suites/smoke.yaml': {
    sha256: '08fdaea5c66dca6b666eb610da57b00dd62c08ecaeb4e41ba1055b7c77ef7445',
    taskCount: 1,
  },
  'evals/kit-tests/suites/ablation.yaml': {
    sha256: '9b27c4c12b393cd23d98a5be0b6d301176e82b79b4c495f005c4c9d3c760b27b',
    taskCount: 2,
  },
  'evals/kit-tests/suites/cap-kit.yaml': {
    sha256: 'f554bcfda2534b5292ab6b180939d85a3fb318b06307a2fbae03f61722ae29a5',
    taskCount: 15,
  },
  'evals/kit-tests/suites/components/mcp-sql.yaml': {
    sha256: '6c4646fa8cfe7fb1a6072ba6eb7d90798d7753842aca5c4ca399cbebea4ba98b',
    taskCount: 2,
  },
  'evals/kit-tests/suites/components/release-notes.yaml': {
    sha256: '068a04cd0ace49bdce31272fd0ab5a6969ae3c28c369d0f32ee499d13d36440d',
    taskCount: 3,
  },
  'evals/kit-tests/suites/customer-features.yaml': {
    sha256: '917b6bac0591a737b72fda97093f534ded327108be951a6711a111019c42fe57',
    taskCount: 5,
  },
  'evals/kit-tests/suites/customer.yaml': {
    sha256: 'f68c2d9b1861be82119854319cc19e8141c162be29ece873a617e3679658726c',
    taskCount: 21,
  },
  'evals/kit-tests/suites/regression.yaml': {
    sha256: 'a9236c708465d1fc00257d599567ffe43235d6926a3f266b475d139ec98f718e',
    taskCount: 4,
  },
  'evals/kit-tests/suites/spikes/simulated-user.yaml': {
    sha256: '7aef65cd70aeea92b789d98767b761d4cf6c9d47d0a85fb49690b1d769243eae',
    taskCount: 1,
  },
  'evals/kit-tests/suites/validation/canary.yaml': {
    sha256: '83138e008f33c3b2520438eda170b2f45b123eb80b95680f0c50e8b72b7f550c',
    taskCount: 3,
  },
  'evals/kit-tests/suites/validation/planted.yaml': {
    sha256: '7c5e57cd22b361036b176e7c90436da3c0a5c4c2c7c66324abee4994727c6eca',
    taskCount: 1,
  },
};

export function resolveShippedSuiteRepoPath(suite: string): string | null {
  if (!suite || suite !== suite.trim() || suite.includes(':') || suite.startsWith('/') || suite.includes('\\')) {
    return null;
  }
  const resolved = path.posix.normalize(path.posix.join('evals/harbor', suite));
  const plain = path.posix.relative('evals/harbor', resolved);
  if (suite !== plain) return null;
  return Object.prototype.hasOwnProperty.call(SHIPPED_SUITE_COUNTS, resolved) ? resolved : null;
}

export function lookupShippedSuiteTaskCount(
  suite: string,
  rawBytes: Uint8Array | string | null | undefined
): number | null {
  if (rawBytes === null || rawBytes === undefined) return null;
  const resolved = resolveShippedSuiteRepoPath(suite);
  if (!resolved) return null;
  const entry = SHIPPED_SUITE_COUNTS[resolved];
  const buf = typeof rawBytes === 'string' ? Buffer.from(rawBytes, 'utf8') : rawBytes;
  const sha256 = createHash('sha256').update(buf).digest('hex');
  return sha256 === entry.sha256 ? entry.taskCount : null;
}

// Pinned against `MAX_DATASET_ARMS` in `evals/harbor/harbor_job.py` (current + 1 candidate on
// registry-dataset suites to guard the 7200s timeout).
export const MAX_DATASET_ARMS = 2;

// Repo-relative paths of shipped suites declaring a non-empty top-level `datasets:` block in YAML
// (matches `harbor_job.dataset_source`). Pinned against all 12 shipped suite files in tests.
export const SHIPPED_REGISTRY_DATASET_SUITES: ReadonlySet<string> = new Set([
  'evals/harbor/suites/calibrated.yaml',
  'evals/kit-tests/suites/ablation.yaml',
  'evals/kit-tests/suites/regression.yaml',
]);

export function isShippedRegistryDatasetSuite(suite: string): boolean {
  const resolved = resolveShippedSuiteRepoPath(suite);
  return resolved !== null && SHIPPED_REGISTRY_DATASET_SUITES.has(resolved);
}

const EXPLICIT_EMPTY_YAML_VALUES = new Set([
  '[]',
  '{}',
  'null',
  'Null',
  'NULL',
  '~',
  'false',
  'False',
  'FALSE',
  '0',
  '""',
  "''",
]);

export type SuiteYamlDatasetClassification = 'no_datasets' | 'has_datasets' | 'unsupported_yaml';

const CANONICAL_PLAIN_KEY_RE = /^([A-Za-z_][A-Za-z0-9_-]*)[ ]*:(?:[ ]+(.*)|[ ]*)$/;
const CANONICAL_SINGLE_QUOTED_KEY_RE = /^'([A-Za-z_][A-Za-z0-9_-]*)'[ ]*:(?:[ ]+(.*)|[ ]*)$/;
const CANONICAL_DOUBLE_QUOTED_KEY_RE = /^"([A-Za-z_][A-Za-z0-9_-]*)"[ ]*:(?:[ ]+(.*)|[ ]*)$/;
const BLOCK_SCALAR_HEADER_RE = /^[|>][+-]?[1-9]?$/;

function stripUnquotedYamlComment(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('"')) {
    const m = /^("[^"\\]*")(?:[ ]+#.*)?$/.exec(trimmed);
    return m ? m[1] : trimmed;
  }
  if (trimmed.startsWith("'")) {
    const m = /^('[^']*')(?:[ ]+#.*)?$/.exec(trimmed);
    return m ? m[1] : trimmed;
  }
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx === 0) return '';
  if (hashIdx > 0 && /\s/.test(trimmed[hashIdx - 1])) {
    return trimmed.slice(0, hashIdx).trim();
  }
  return trimmed;
}

function isSimpleCanonicalInlineScalar(value: string): boolean {
  if (!value || value === '[]' || value === '{}' || BLOCK_SCALAR_HEADER_RE.test(value)) {
    return true;
  }
  // Refuse anchors, aliases, tags, explicit keys, and flow collections.
  if (/^[&*!?{[\]]/.test(value)) return false;
  if (value.startsWith('"')) {
    return /^"[^"\\]*"$/.test(value);
  }
  if (value.startsWith("'")) {
    return /^'[^']*'$/.test(value);
  }
  if (/[{}[\]"'`\\]/.test(value)) return false;
  return true;
}

/**
 * Strict allowlist classifier mirroring `bool((yaml.safe_load(text) or {}).get("datasets"))`
 * in `harbor_job.dataset_source` without adding a JS YAML parser dependency.
 *
 * Only recognizes canonical block-style YAML with its root mapping at column 0 (plain or simple
 * quoted keys at column 0, column-0 or indented `- ` items, comments, and bare `---`/`...`).
 * Anything outside that allowlist — leading tabs, indented root documents, flow roots, `?` keys,
 * `<<:` merges, quoted escapes, anchors/aliases/tags at top level, directives, multi-doc streams,
 * or any unclassifiable shape — returns `'unsupported_yaml'` (fail-closed to 2 arms max).
 */
export function classifySuiteYamlForDatasets(yamlText: string): SuiteYamlDatasetClassification {
  const text = yamlText.replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);

  let seenRootKey = false;
  let seenDocEnd = false;
  let inDatasetsBlock = false;
  let currentKeyAllowsIndentedBody = false;
  let currentKeyAllowsCol0Seq = false;
  let sawDatasets = false;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];

    // Leading tabs anywhere are outside canonical block style -> fail closed.
    if (/^[ ]*\t/.test(rawLine)) {
      return 'unsupported_yaml';
    }

    // Blank lines and comment-only lines are allowed anywhere.
    if (/^[ ]*$/.test(rawLine) || /^[ ]*#/.test(rawLine)) {
      continue;
    }

    // Content after an explicit `...` document end is multi-doc -> fail closed.
    if (seenDocEnd) {
      return 'unsupported_yaml';
    }

    // Bare document markers at column 0 (`---` / `...`, optional trailing comment).
    if (/^---(?:[ ]*(?:#.*)?)?$/.test(rawLine)) {
      if (seenRootKey) {
        return 'unsupported_yaml';
      }
      continue;
    }
    if (/^\.\.\.(?:[ ]*(?:#.*)?)?$/.test(rawLine)) {
      inDatasetsBlock = false;
      currentKeyAllowsIndentedBody = false;
      currentKeyAllowsCol0Seq = false;
      seenDocEnd = true;
      continue;
    }

    // Indented non-empty, non-comment line.
    if (/^ +/.test(rawLine)) {
      if (!seenRootKey) {
        return 'unsupported_yaml';
      }
      if (inDatasetsBlock) {
        sawDatasets = true;
        continue;
      }
      if (!currentKeyAllowsIndentedBody) {
        return 'unsupported_yaml';
      }
      continue;
    }

    // Column-0 block sequence item (`- ...` or bare `-`) belonging to the current block key.
    if (/^-(?:[ ]|$)/.test(rawLine)) {
      if (!seenRootKey) {
        return 'unsupported_yaml';
      }
      if (inDatasetsBlock) {
        sawDatasets = true;
        continue;
      }
      if (!currentKeyAllowsCol0Seq) {
        return 'unsupported_yaml';
      }
      continue;
    }

    // Column-0 mapping key: allow ONLY simple plain or simple unescaped quoted identifier keys.
    const match =
      CANONICAL_PLAIN_KEY_RE.exec(rawLine) ??
      CANONICAL_SINGLE_QUOTED_KEY_RE.exec(rawLine) ??
      CANONICAL_DOUBLE_QUOTED_KEY_RE.exec(rawLine);
    if (!match) {
      return 'unsupported_yaml';
    }

    const key = match[1];
    const rest = match[2] ?? '';
    seenRootKey = true;
    inDatasetsBlock = false;
    currentKeyAllowsIndentedBody = false;
    currentKeyAllowsCol0Seq = false;

    const inline = stripUnquotedYamlComment(rest);

    if (key === 'datasets') {
      if (!inline) {
        inDatasetsBlock = true;
        currentKeyAllowsIndentedBody = true;
        currentKeyAllowsCol0Seq = true;
        continue;
      }
      if (/^[&*!?]/.test(inline)) {
        return 'unsupported_yaml';
      }
      if (EXPLICIT_EMPTY_YAML_VALUES.has(inline)) {
        continue;
      }
      sawDatasets = true;
      continue;
    }

    if (!inline) {
      currentKeyAllowsIndentedBody = true;
      currentKeyAllowsCol0Seq = true;
      continue;
    }
    if (!isSimpleCanonicalInlineScalar(inline)) {
      return 'unsupported_yaml';
    }
    if (BLOCK_SCALAR_HEADER_RE.test(inline)) {
      currentKeyAllowsIndentedBody = true;
    }
  }

  return sawDatasets ? 'has_datasets' : 'no_datasets';
}

export function yamlDeclaresNonEmptyDatasets(yamlText: string): boolean {
  return classifySuiteYamlForDatasets(yamlText) !== 'no_datasets';
}
