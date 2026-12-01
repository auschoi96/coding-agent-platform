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
