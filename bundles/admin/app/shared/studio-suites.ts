import type { BenchmarkSuiteSummary } from './benchmark-types';
import type { LockedMetricDeclaration } from './metric-lock';

export interface SuiteTaskVersion {
  path: string;
  checksum: string;
  metricsDigest: string | null;
  graderDigest: string;
  proofId: string | null;
  // A matching oracle/nop receipt says nothing about calibration or a new run.
  proof: 'matched' | 'missing' | 'mismatch';
}

export interface StudioSuiteVersion {
  // Content identity is independent of Gateway changes, approvals and renewed proof.
  versionDigest: string;
  inputsDigest: string;
  current: boolean;
  taskVersions: SuiteTaskVersion[];
  metrics: LockedMetricDeclaration[];
  metricsDigest: string;
  graderDigest: string;
  profileDigest: string | null;
  // Harbor hashes the observed task set. Historical gate rows do not pin every profile field.
  suiteDigest: string | null;
  results: { count: number; accepted: boolean | null; latest: string } | null;
}

export interface StudioSuiteVersions {
  suiteUid: string;
  // A read-only precondition scoped to the caller, installation, release and version.
  reviewDigest: string;
  scope: { workspaceId: string; catalog: string; target: string; user: string };
  suiteName: string;
  suitePath: string;
  versions: StudioSuiteVersion[];
  partialHistory: boolean;
  readiness: 'ready' | 'unproven' | 'quarantined' | 'unknown';
}

// The chat owner can save this exact reference alongside its design. It grants no permission to launch.
export type ReviewedSuite = Pick<BenchmarkSuiteSummary, 'suiteName' | 'suitePath' | 'tasks'> &
  Pick<StudioSuiteVersions, 'suiteUid' | 'reviewDigest' | 'scope'> &
  Omit<StudioSuiteVersion, 'current' | 'results'>;

// Only a reference crosses the browser boundary. The signed-in user's
// current installation supplies the cases and scoring definitions.
export type StudioSuiteReference = Pick<ReviewedSuite, 'suiteName' | 'suiteUid' | 'versionDigest' | 'reviewDigest'>;
