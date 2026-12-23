import { validateRequestedMetricsSpec } from '../../shared/metric-spec-contract';
import { matchesInstalledMetrics } from '../../shared/studio-metrics';
import {
  canonicalJsonStringify,
  matchesRequiredRule,
  validRequiredMetrics,
  type StudyClaimsMatrixRow,
  type StudyMetricTemplateSpec,
} from '../../shared/study-types';
import { parseJsonStrict, sha256Hex } from '../input-edits';
import { compileMetricTemplatesToTaskArtifacts } from '../metric-template';

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// Read metrics.json only. The matching proof checksum binds the test IDs and
// implementation, which are never included in the browser response.
export function installedMetrics(text?: string) {
  if (!text) return null;
  try {
    const doc = parseJsonStrict(text, 'metrics.json');
    if (!record(doc)) return null;
    const v2 = 'schema_version' in doc;
    if (v2 && (doc.schema_version !== 2 || Object.keys(doc).length !== 2)) return null;
    const metrics = v2 ? doc.metrics : doc;
    if (!record(metrics) || !Object.keys(metrics).length) return null;
    const fields = Object.create(null) as Record<string, unknown>;
    for (const [name, entry] of Object.entries(metrics)) {
      if (!record(entry) || 'name' in entry) return null;
      const { tests, ...spec } = entry;
      if (
        (v2 ? !('kind' in spec) : Object.keys(spec).length !== 1) ||
        (spec.source !== undefined && spec.source !== 'tests') ||
        !validateRequestedMetricsSpec([{ name, ...spec }]).ok ||
        !Array.isArray(tests) ||
        !tests.length ||
        !tests.every((id) => typeof id === 'string' && id.trim()) ||
        new Set(tests).size !== tests.length
      )
        return null;
      // Session generation can emit Harbor v1 (description + tests). These
      // are the same defaults used by benchmark_metrics.py for test fractions.
      fields[name] = { kind: 'gating', direction: 'higher_is_better', range: [0, 1], source: 'tests', ...spec };
    }
    return sha256Hex(canonicalJsonStringify(fields));
  } catch {
    return null;
  }
}

// Manual collector cases need both files. Recompile the reviewed declarations
// with the installed test IDs and compare both documents without returning
// commands, parser settings or test IDs to the browser.
export function matchesInstalledScoring(
  row: StudyClaimsMatrixRow,
  catalog: StudyMetricTemplateSpec[] | null,
  text: string,
  collectorsText?: string,
  subjectAllowedExecutables?: readonly string[]
) {
  if (!catalog?.length || !matchesRequiredRule(row, catalog)) return false;
  const collectors = collectorsText === undefined ? undefined : parseJsonStrict(collectorsText, 'collectors.json');
  if (collectors === undefined || canonicalJsonStringify(collectors) === '{"collectors":[],"schema_version":1}')
    return matchesInstalledMetrics(row, catalog, installedMetrics(text));

  const required = row.required_metrics ?? catalog.filter((m) => m.kind === 'gating').map((m) => m.name);
  if (!validRequiredMetrics(required, row.report_only_metrics, catalog)) return false;
  const names = [...required, ...row.report_only_metrics];
  const linked = catalog.filter((m) => names.includes(m.name));
  if (linked.length !== names.length || !linked.some((m) => m.source === 'collector')) return false;
  const doc = parseJsonStrict(text, 'metrics.json');
  if (!record(doc) || !record(doc.metrics)) return false;
  const testIdsByMetric: Record<string, string[]> = {};
  for (const m of linked) {
    if (m.source !== 'tests') continue;
    const spec = doc.metrics[m.name];
    if (
      !record(spec) ||
      !Array.isArray(spec.tests) ||
      !spec.tests.every((id: unknown): id is string => typeof id === 'string')
    )
      return false;
    testIdsByMetric[m.name] = spec.tests;
  }
  const compiled = compileMetricTemplatesToTaskArtifacts(linked, { subjectAllowedExecutables, testIdsByMetric });
  return (
    compiled.ok &&
    canonicalJsonStringify(compiled.value.metricsDoc) === canonicalJsonStringify(doc) &&
    canonicalJsonStringify(compiled.value.collectorsDoc) === canonicalJsonStringify(collectors)
  );
}
