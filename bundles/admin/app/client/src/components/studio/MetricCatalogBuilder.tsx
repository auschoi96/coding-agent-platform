import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Label,
} from '@databricks/appkit-ui/react';
import { Plus, Trash2 } from 'lucide-react';
import { validateStep4MetricsClient } from '@/lib/studies';
import type {
  BenchmarkMetricDirection,
  BenchmarkMetricKind,
  BenchmarkMetricProvenance,
  BenchmarkMetricSource,
} from '../../../../shared/benchmark-types';
import type { MetricParseMode, StudyMetricTemplateSpec } from '../../../../shared/study-types';

export interface MetricCatalogBuilderProps {
  metrics: StudyMetricTemplateSpec[];
  allowedCliExecutables: readonly string[];
  isStudyLocked: boolean;
  canEdit: boolean;
  busy: boolean;
  onChange: (next: StudyMetricTemplateSpec[]) => void;
  onSave: () => void;
}

const METRIC_KINDS: readonly BenchmarkMetricKind[] = ['gating', 'side', 'continuous'];
const METRIC_DIRECTIONS: readonly BenchmarkMetricDirection[] = ['higher_is_better', 'lower_is_better'];
const METRIC_SOURCES: readonly BenchmarkMetricSource[] = ['collector', 'tests'];
const METRIC_PROVENANCES: readonly BenchmarkMetricProvenance[] = [
  'parent-process',
  'oracle-recomputed',
  'in-container',
];
const PARSE_MODES: readonly MetricParseMode[] = [
  'json_path_ratio',
  'json_path_number',
  'exit_code_binary',
  'regex_count',
];

export function MetricCatalogBuilder({
  metrics,
  allowedCliExecutables,
  isStudyLocked,
  canEdit,
  busy,
  onChange,
  onSave,
}: MetricCatalogBuilderProps) {
  const validation = validateStep4MetricsClient(metrics, allowedCliExecutables);
  const editable = canEdit && !isStudyLocked && !busy;

  const updateMetric = (templateId: string, patch: Partial<StudyMetricTemplateSpec>) => {
    onChange(metrics.map((m) => (m.template_id === templateId ? { ...m, ...patch } : m)));
  };

  const addMetric = () => {
    const idx = metrics.length + 1;
    const id = `metric_${idx}`;
    onChange([
      ...metrics,
      {
        schema_version: 1,
        template_id: id,
        name: id,
        description: 'Deterministic parent-process check.',
        kind: 'gating',
        direction: 'higher_is_better',
        range: [0, 1],
        unit: 'ratio',
        gating_threshold: 0.9,
        source: 'collector',
        provenance: 'parent-process',
        command: { argv: ['pytest', '/tests/test_suite.py'], timeout_sec: 120 },
        parse: { mode: 'exit_code_binary', on_parse_error: 'fail_closed' },
      },
    ]);
  };

  const removeMetric = (templateId: string) => {
    onChange(metrics.filter((m) => m.template_id !== templateId));
  };

  return (
    <Card data-testid="metric-catalog-builder">
      <CardHeader>
        <CardTitle className="text-base">Step 4 — Declarative Metric Catalog (G3)</CardTitle>
        <CardDescription>
          Define deterministic metrics with closed executable allowlists, no inline-code interpreter flags, and
          parent-process / oracle-recomputed provenance for gating collectors.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        {!validation.ok && (
          <Alert variant="destructive" data-testid="metric-builder-refusals">
            <AlertTitle>Step 4 blocked by G3 metric guardrails</AlertTitle>
            <AlertDescription>
              <ul className="list-disc space-y-1 pl-4 text-xs">
                {validation.errors.map((err) => (
                  <li key={err}>{err}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        <div className="space-y-3">
          {metrics.map((metric) => (
            <div
              key={metric.template_id}
              className="space-y-3 rounded-lg border border-border p-3"
              data-testid={`metric-row-${metric.template_id}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-semibold text-foreground">{metric.template_id}</span>
                  <Badge variant="outline" className="text-xs">
                    {metric.gating_threshold !== undefined && metric.gating_threshold !== null
                      ? `Gating (>= ${metric.gating_threshold})`
                      : 'Report-only'}
                  </Badge>
                </div>
                {editable && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => removeMetric(metric.template_id)}>
                    <Trash2 className="mr-1 size-3.5" aria-hidden="true" />
                    Remove
                  </Button>
                )}
              </div>

              <div className="grid gap-3 md:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor={`m-name-${metric.template_id}`}>Metric name</Label>
                  <input
                    id={`m-name-${metric.template_id}`}
                    type="text"
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={metric.name}
                    onChange={(e) => updateMetric(metric.template_id, { name: e.target.value })}
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`m-kind-${metric.template_id}`}>Kind</Label>
                  <select
                    id={`m-kind-${metric.template_id}`}
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={metric.kind}
                    onChange={(e) => updateMetric(metric.template_id, { kind: e.target.value as BenchmarkMetricKind })}
                  >
                    {METRIC_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`m-dir-${metric.template_id}`}>Direction</Label>
                  <select
                    id={`m-dir-${metric.template_id}`}
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={metric.direction}
                    onChange={(e) =>
                      updateMetric(metric.template_id, { direction: e.target.value as BenchmarkMetricDirection })
                    }
                  >
                    {METRIC_DIRECTIONS.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`m-src-${metric.template_id}`}>Source</Label>
                  <select
                    id={`m-src-${metric.template_id}`}
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={metric.source}
                    onChange={(e) =>
                      updateMetric(metric.template_id, { source: e.target.value as BenchmarkMetricSource })
                    }
                  >
                    {METRIC_SOURCES.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`m-prov-${metric.template_id}`}>Provenance</Label>
                  <select
                    id={`m-prov-${metric.template_id}`}
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={metric.provenance ?? 'parent-process'}
                    onChange={(e) =>
                      updateMetric(metric.template_id, { provenance: e.target.value as BenchmarkMetricProvenance })
                    }
                  >
                    {METRIC_PROVENANCES.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`m-thresh-${metric.template_id}`}>Gating threshold (blank = report-only)</Label>
                  <input
                    id={`m-thresh-${metric.template_id}`}
                    type="number"
                    step="0.05"
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={metric.gating_threshold ?? ''}
                    onChange={(e) =>
                      updateMetric(metric.template_id, {
                        gating_threshold: e.target.value === '' ? null : Number(e.target.value),
                      })
                    }
                  />
                </div>

                <div className="space-y-1 md:col-span-2">
                  <Label htmlFor={`m-argv-${metric.template_id}`}>Command argv (space-separated, G3 allowlist)</Label>
                  <input
                    id={`m-argv-${metric.template_id}`}
                    type="text"
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                    value={(metric.command?.argv ?? []).join(' ')}
                    onChange={(e) =>
                      updateMetric(metric.template_id, {
                        command: {
                          ...metric.command,
                          argv: e.target.value.trim().split(/\s+/).filter(Boolean),
                        },
                      })
                    }
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`m-parse-${metric.template_id}`}>Parse mode</Label>
                  <select
                    id={`m-parse-${metric.template_id}`}
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={metric.parse?.mode ?? 'exit_code_binary'}
                    onChange={(e) =>
                      updateMetric(metric.template_id, {
                        parse: {
                          ...metric.parse,
                          mode: e.target.value as MetricParseMode,
                          on_parse_error: 'fail_closed',
                        },
                      })
                    }
                  >
                    {PARSE_MODES.map((pm) => (
                      <option key={pm} value={pm}>
                        {pm}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1 md:col-span-3">
                  <Label htmlFor={`m-desc-${metric.template_id}`}>Description</Label>
                  <input
                    id={`m-desc-${metric.template_id}`}
                    type="text"
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={metric.description}
                    onChange={(e) => updateMetric(metric.template_id, { description: e.target.value })}
                  />
                </div>
              </div>
            </div>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
          <Button type="button" variant="outline" size="sm" disabled={!editable} onClick={addMetric}>
            <Plus className="mr-1.5 size-3.5" aria-hidden="true" />
            Add Metric Template
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="save-metrics-btn"
            disabled={!canEdit || isStudyLocked || busy || !validation.ok}
            onClick={onSave}
          >
            Save Metrics Revision
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
