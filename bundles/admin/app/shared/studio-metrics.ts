import { sha256Utf8Hex } from './metric-lock';
import {
  canonicalJsonStringify,
  studyTaskDraftMetrics,
  type StudyClaimsMatrixRow,
  type StudyMetricTemplateSpec,
} from './study-types';

// Origins select the authoring flow, not the scoring rules. Legacy rows use
// all gates in the catalog. Never infer a threshold from a free-text rule, or
// drop a collector's command, parser or provenance to make it look test-backed.
export function plannedMetrics(row: StudyClaimsMatrixRow, catalog: StudyMetricTemplateSpec[] | null) {
  const linked = studyTaskDraftMetrics(row, catalog);
  if (!linked) return null;
  return sha256Utf8Hex(
    canonicalJsonStringify(
      Object.fromEntries(
        linked.map(({ name, description, kind, direction, range, unit, source }) => [
          name,
          { description, kind, direction, range, ...(unit ? { unit } : {}), source },
        ])
      )
    )
  );
}

export function matchesInstalledMetrics(
  row: StudyClaimsMatrixRow,
  catalog: StudyMetricTemplateSpec[] | null,
  digest?: string | null
) {
  const expected = plannedMetrics(row, catalog);
  return expected !== null && expected === digest;
}
