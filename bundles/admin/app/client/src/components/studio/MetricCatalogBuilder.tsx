import { useRef, useState } from 'react';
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
import type {
  MetricParseMode,
  MetricTemplateCommand,
  MetricTemplateParse,
  StudyMetricTemplateSpec,
} from '../../../../shared/study-types';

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
const METRIC_PROVENANCES: readonly BenchmarkMetricProvenance[] = ['parent-process', 'in-container'];
const PARSE_MODES: readonly MetricParseMode[] = [
  'json_path_ratio',
  'json_path_number',
  'exit_code_binary',
  'regex_count',
];
const PARSE_ERROR_POLICIES: readonly NonNullable<MetricTemplateParse['on_parse_error']>[] = ['fail_closed', 'null'];

function parseCsvList(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function toArgvEntries(argv: readonly string[]): Array<{ slotKey: string; index: number; value: string }> {
  const out: Array<{ slotKey: string; index: number; value: string }> = [];
  for (let i = 0; i < argv.length; i += 1) {
    out.push({ slotKey: `argv-slot-${i}`, index: i, value: argv[i] });
  }
  return out;
}

function updateCommandField(
  existing: MetricTemplateCommand | undefined,
  patch: Partial<MetricTemplateCommand>
): MetricTemplateCommand {
  const merged: MetricTemplateCommand = {
    argv: existing?.argv ?? [],
    ...existing,
    ...patch,
  };
  if (merged.cwd !== undefined && merged.cwd.trim() === '') delete merged.cwd;
  if (merged.timeout_sec === undefined || !Number.isFinite(merged.timeout_sec)) delete merged.timeout_sec;
  if (!merged.restore_pristine_paths || merged.restore_pristine_paths.length === 0) {
    delete merged.restore_pristine_paths;
  }
  return merged;
}

function updateParseField(
  existing: MetricTemplateParse | undefined,
  patch: Partial<MetricTemplateParse>
): MetricTemplateParse {
  const merged: MetricTemplateParse = {
    mode: existing?.mode ?? 'exit_code_binary',
    ...existing,
    ...patch,
  };
  if (merged.passed_expr !== undefined && merged.passed_expr.trim() === '') delete merged.passed_expr;
  if (merged.total_expr !== undefined && merged.total_expr.trim() === '') delete merged.total_expr;
  if (merged.value_expr !== undefined && merged.value_expr.trim() === '') delete merged.value_expr;
  if (merged.pattern !== undefined && merged.pattern.trim() === '') delete merged.pattern;
  return merged;
}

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
  const incompleteCollector = metrics.some(
    (m) =>
      m.source === 'collector' &&
      m.kind === 'gating' &&
      (m.gating_threshold == null || m.provenance !== 'parent-process')
  );
  const editable = canEdit && !isStudyLocked && !busy;
  const nextRowKeyRef = useRef(metrics.length);
  const [rowKeys, setRowKeys] = useState<string[]>(() => metrics.map((_, i) => `metric-item-${i + 1}`));

  const collectorDrafts = useRef(new WeakMap<StudyMetricTemplateSpec, StudyMetricTemplateSpec>());
  const updateMetricAt = (index: number, patch: Partial<StudyMetricTemplateSpec>) => {
    const previous = metrics[index];
    const next = { ...previous, ...patch };
    // Retain command edits only on this in-memory draft so toggling back before
    // saving is lossless. A loaded study never inherits another study's command.
    const prior = collectorDrafts.current.get(previous);
    if (next.source === 'tests') {
      if (previous.source === 'collector' || prior) collectorDrafts.current.set(next, prior ?? previous);
      delete next.gating_threshold;
      delete next.provenance;
      delete next.command;
      delete next.parse;
    } else {
      if (previous.source === 'tests') {
        next.command = prior?.command ?? { argv: ['pytest', '/tests/test_suite.py'], timeout_sec: 120 };
        next.parse = prior?.parse ?? { mode: 'exit_code_binary', on_parse_error: 'fail_closed' };
        next.provenance = prior?.provenance ?? 'parent-process';
        next.gating_threshold = prior?.gating_threshold;
      }
      if (next.kind !== 'gating') {
        if (next.gating_threshold != null) delete next.gating_threshold;
      } else if (previous.kind !== 'gating' || previous.source === 'tests') {
        next.provenance = 'parent-process';
        if (next.parse) next.parse = { ...next.parse, on_parse_error: 'fail_closed' };
      }
    }
    onChange(metrics.map((m, idx) => (idx === index ? next : m)));
  };

  const addMetric = () => {
    const idx = metrics.length + 1;
    const id = `metric_${idx}`;
    nextRowKeyRef.current += 1;
    const newKey = `metric-item-${nextRowKeyRef.current}`;
    setRowKeys((prev) => [...prev, newKey]);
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

  const removeMetricAt = (index: number) => {
    setRowKeys((prev) => prev.filter((_, idx) => idx !== index));
    onChange(metrics.filter((_, idx) => idx !== index));
  };

  return (
    <Card data-testid="metric-catalog-builder">
      <CardHeader>
        <CardTitle className="text-base">Step 4 — Declarative Metric Catalog (G3)</CardTitle>
        <CardDescription>
          Choose tests for generated Harbor tasks. Choose a collector to run a pinned check on a staged task.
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
          {metrics.map((metric, idx) => {
            const keySlug = metric.template_id || `idx-${idx}`;
            const parseMode = metric.parse?.mode ?? 'exit_code_binary';
            return (
              <div
                key={rowKeys[idx] ?? metric.template_id}
                className="space-y-3 rounded-lg border border-border p-3"
                data-testid={`metric-row-${metric.template_id}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-semibold text-foreground">{metric.template_id}</span>
                    <Badge variant="outline" className="text-xs">
                      {metric.kind !== 'gating'
                        ? 'Report-only'
                        : metric.source === 'tests'
                          ? 'Required tests'
                          : metric.gating_threshold == null
                            ? 'Threshold required'
                            : `Gating (${metric.direction === 'higher_is_better' ? '>=' : '<='} ${metric.gating_threshold})`}
                    </Badge>
                  </div>
                  {editable && (
                    <Button type="button" variant="ghost" size="sm" onClick={() => removeMetricAt(idx)}>
                      <Trash2 className="mr-1 size-3.5" aria-hidden="true" />
                      Remove
                    </Button>
                  )}
                </div>

                <div className="grid gap-3 md:grid-cols-3">
                  <div className="space-y-1">
                    <Label htmlFor={`m-tid-${keySlug}`}>Template ID</Label>
                    <input
                      id={`m-tid-${keySlug}`}
                      data-testid={`m-tid-${idx}`}
                      type="text"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={metric.template_id}
                      onChange={(e) => updateMetricAt(idx, { template_id: e.target.value })}
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`m-name-${keySlug}`}>Metric name</Label>
                    <input
                      id={`m-name-${keySlug}`}
                      type="text"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={metric.name}
                      onChange={(e) => updateMetricAt(idx, { name: e.target.value })}
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`m-unit-${keySlug}`}>Unit (blank = none)</Label>
                    <input
                      id={`m-unit-${keySlug}`}
                      data-testid={`m-unit-${idx}`}
                      type="text"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={metric.unit ?? ''}
                      onChange={(e) =>
                        updateMetricAt(idx, {
                          unit: e.target.value.trim() === '' ? null : e.target.value,
                        })
                      }
                      placeholder="ratio, sec, lines"
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`m-kind-${keySlug}`}>Kind</Label>
                    <select
                      id={`m-kind-${keySlug}`}
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={metric.kind}
                      onChange={(e) => updateMetricAt(idx, { kind: e.target.value as BenchmarkMetricKind })}
                    >
                      {METRIC_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {k}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`m-dir-${keySlug}`}>Direction</Label>
                    <select
                      id={`m-dir-${keySlug}`}
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={metric.direction}
                      onChange={(e) => updateMetricAt(idx, { direction: e.target.value as BenchmarkMetricDirection })}
                    >
                      {METRIC_DIRECTIONS.map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`m-thresh-${keySlug}`}>Required threshold for a gating collector</Label>
                    <input
                      id={`m-thresh-${keySlug}`}
                      type="number"
                      step="0.05"
                      disabled={!editable || metric.source !== 'collector' || metric.kind !== 'gating'}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={metric.gating_threshold ?? ''}
                      onChange={(e) =>
                        updateMetricAt(idx, {
                          gating_threshold: e.target.value === '' ? null : Number(e.target.value),
                        })
                      }
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`m-range-min-${keySlug}`}>Range min</Label>
                    <input
                      id={`m-range-min-${keySlug}`}
                      data-testid={`m-range-min-${idx}`}
                      type="number"
                      step="any"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={metric.range[0]}
                      onChange={(e) => {
                        const nextMin = Number(e.target.value);
                        updateMetricAt(idx, {
                          range: [Number.isFinite(nextMin) ? nextMin : 0, metric.range[1]],
                        });
                      }}
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`m-range-max-${keySlug}`}>Range max</Label>
                    <input
                      id={`m-range-max-${keySlug}`}
                      data-testid={`m-range-max-${idx}`}
                      type="number"
                      step="any"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={metric.range[1]}
                      onChange={(e) => {
                        const nextMax = Number(e.target.value);
                        updateMetricAt(idx, {
                          range: [metric.range[0], Number.isFinite(nextMax) ? nextMax : 1],
                        });
                      }}
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`m-src-${keySlug}`}>Source</Label>
                    <select
                      id={`m-src-${keySlug}`}
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={metric.source}
                      onChange={(e) => updateMetricAt(idx, { source: e.target.value as BenchmarkMetricSource })}
                    >
                      {METRIC_SOURCES.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </div>

                  {metric.source === 'collector' && (
                    <>
                      <div className="space-y-1">
                        <Label htmlFor={`m-prov-${keySlug}`}>Provenance</Label>
                        <select
                          id={`m-prov-${keySlug}`}
                          disabled={!editable}
                          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                          value={metric.provenance ?? 'parent-process'}
                          onChange={(e) =>
                            updateMetricAt(idx, { provenance: e.target.value as BenchmarkMetricProvenance })
                          }
                        >
                          {METRIC_PROVENANCES.filter((p) => metric.kind !== 'gating' || p === 'parent-process').map(
                            (p) => (
                              <option key={p} value={p}>
                                {p}
                              </option>
                            )
                          )}
                        </select>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`m-timeout-${keySlug}`}>Command timeout (sec)</Label>
                        <input
                          id={`m-timeout-${keySlug}`}
                          data-testid={`m-timeout-${idx}`}
                          type="number"
                          min={1}
                          disabled={!editable}
                          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                          value={metric.command?.timeout_sec ?? ''}
                          onChange={(e) =>
                            updateMetricAt(idx, {
                              command: updateCommandField(metric.command, {
                                timeout_sec: e.target.value === '' ? undefined : Number(e.target.value),
                              }),
                            })
                          }
                          placeholder="120"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`m-cwd-${keySlug}`}>Command cwd (optional)</Label>
                        <input
                          id={`m-cwd-${keySlug}`}
                          data-testid={`m-cwd-${idx}`}
                          type="text"
                          disabled={!editable}
                          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                          value={metric.command?.cwd ?? ''}
                          onChange={(e) =>
                            updateMetricAt(idx, {
                              command: updateCommandField(metric.command, { cwd: e.target.value }),
                            })
                          }
                          placeholder="/workspace"
                        />
                      </div>
                      <div className="space-y-1.5 md:col-span-2" data-testid={`m-argv-editor-${idx}`}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Label htmlFor={`m-argv-${keySlug}-0`}>
                            Command argv tokens (G3 allowlist, preserves spaces)
                          </Label>
                          {editable && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              data-testid={`m-argv-add-${idx}`}
                              onClick={() =>
                                updateMetricAt(idx, {
                                  command: updateCommandField(metric.command, {
                                    argv: [...(metric.command?.argv ?? []), ''],
                                  }),
                                })
                              }
                            >
                              <Plus className="mr-1 size-3" aria-hidden="true" />
                              Add arg
                            </Button>
                          )}
                        </div>
                        <div className="space-y-1.5">
                          {toArgvEntries(metric.command?.argv ?? []).map((entry) => (
                            <div key={entry.slotKey} className="flex items-center gap-1.5">
                              <input
                                id={`m-argv-${keySlug}-${entry.index}`}
                                data-testid={`m-argv-token-${idx}-${entry.index}`}
                                type="text"
                                disabled={!editable}
                                className="w-full rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs"
                                value={entry.value}
                                onChange={(e) => {
                                  const nextArgv = [...(metric.command?.argv ?? [])];
                                  nextArgv[entry.index] = e.target.value;
                                  updateMetricAt(idx, {
                                    command: updateCommandField(metric.command, { argv: nextArgv }),
                                  });
                                }}
                              />
                              {editable && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  data-testid={`m-argv-remove-${idx}-${entry.index}`}
                                  onClick={() => {
                                    const nextArgv = (metric.command?.argv ?? []).filter((_, i) => i !== entry.index);
                                    updateMetricAt(idx, {
                                      command: updateCommandField(metric.command, { argv: nextArgv }),
                                    });
                                  }}
                                >
                                  <Trash2 className="size-3.5" aria-hidden="true" />
                                </Button>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`m-restore-paths-${keySlug}`}>
                          Relative paths to restore (comma-separated)
                        </Label>
                        <input
                          id={`m-restore-paths-${keySlug}`}
                          data-testid={`m-restore-paths-${idx}`}
                          type="text"
                          disabled={!editable}
                          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                          value={(metric.command?.restore_pristine_paths ?? []).join(', ')}
                          onChange={(e) =>
                            updateMetricAt(idx, {
                              command: updateCommandField(metric.command, {
                                restore_pristine_paths: parseCsvList(e.target.value),
                              }),
                            })
                          }
                          placeholder="tests, fixtures"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`m-parse-${keySlug}`}>Parse mode</Label>
                        <select
                          id={`m-parse-${keySlug}`}
                          disabled={!editable}
                          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                          value={parseMode}
                          onChange={(e) =>
                            updateMetricAt(idx, {
                              parse: updateParseField(metric.parse, {
                                mode: e.target.value as MetricParseMode,
                                on_parse_error: metric.parse?.on_parse_error ?? 'fail_closed',
                              }),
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
                      <div className="space-y-1">
                        <Label htmlFor={`m-parse-err-${keySlug}`}>On parse error</Label>
                        <select
                          id={`m-parse-err-${keySlug}`}
                          data-testid={`m-parse-err-${idx}`}
                          disabled={!editable}
                          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                          value={metric.parse?.on_parse_error ?? 'fail_closed'}
                          onChange={(e) =>
                            updateMetricAt(idx, {
                              parse: updateParseField(metric.parse, {
                                on_parse_error: e.target.value as NonNullable<MetricTemplateParse['on_parse_error']>,
                              }),
                            })
                          }
                        >
                          {PARSE_ERROR_POLICIES.map((pol) => (
                            <option key={pol} value={pol}>
                              {pol}
                            </option>
                          ))}
                        </select>
                      </div>
                      {(parseMode === 'json_path_ratio' || Boolean(metric.parse?.passed_expr)) && (
                        <div className="space-y-1">
                          <Label htmlFor={`m-parse-passed-${keySlug}`}>Parse passed_expr</Label>
                          <input
                            id={`m-parse-passed-${keySlug}`}
                            data-testid={`m-parse-passed-${idx}`}
                            type="text"
                            disabled={!editable}
                            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                            value={metric.parse?.passed_expr ?? ''}
                            onChange={(e) =>
                              updateMetricAt(idx, {
                                parse: updateParseField(metric.parse, { passed_expr: e.target.value }),
                              })
                            }
                            placeholder="summary.passed"
                          />
                        </div>
                      )}
                      {(parseMode === 'json_path_ratio' || Boolean(metric.parse?.total_expr)) && (
                        <div className="space-y-1">
                          <Label htmlFor={`m-parse-total-${keySlug}`}>Parse total_expr</Label>
                          <input
                            id={`m-parse-total-${keySlug}`}
                            data-testid={`m-parse-total-${idx}`}
                            type="text"
                            disabled={!editable}
                            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                            value={metric.parse?.total_expr ?? ''}
                            onChange={(e) =>
                              updateMetricAt(idx, {
                                parse: updateParseField(metric.parse, { total_expr: e.target.value }),
                              })
                            }
                            placeholder="summary.total"
                          />
                        </div>
                      )}
                      {(parseMode === 'json_path_number' || Boolean(metric.parse?.value_expr)) && (
                        <div className="space-y-1">
                          <Label htmlFor={`m-parse-value-${keySlug}`}>Parse value_expr</Label>
                          <input
                            id={`m-parse-value-${keySlug}`}
                            data-testid={`m-parse-value-${idx}`}
                            type="text"
                            disabled={!editable}
                            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                            value={metric.parse?.value_expr ?? ''}
                            onChange={(e) =>
                              updateMetricAt(idx, {
                                parse: updateParseField(metric.parse, { value_expr: e.target.value }),
                              })
                            }
                            placeholder="metrics.elapsed_sec"
                          />
                        </div>
                      )}
                      {(parseMode === 'regex_count' || Boolean(metric.parse?.pattern)) && (
                        <div className="space-y-1">
                          <Label htmlFor={`m-parse-pattern-${keySlug}`}>Parse regex pattern</Label>
                          <input
                            id={`m-parse-pattern-${keySlug}`}
                            data-testid={`m-parse-pattern-${idx}`}
                            type="text"
                            disabled={!editable}
                            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                            value={metric.parse?.pattern ?? ''}
                            onChange={(e) =>
                              updateMetricAt(idx, {
                                parse: updateParseField(metric.parse, { pattern: e.target.value }),
                              })
                            }
                            placeholder="ERROR:"
                          />
                        </div>
                      )}
                    </>
                  )}
                  <div className="space-y-1 md:col-span-3">
                    <Label htmlFor={`m-desc-${keySlug}`}>Description</Label>
                    <input
                      id={`m-desc-${keySlug}`}
                      type="text"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={metric.description}
                      onChange={(e) => updateMetricAt(idx, { description: e.target.value })}
                    />
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {incompleteCollector && (
          <p role="alert">Choose parent-process and enter a threshold for every gating collector.</p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
          <Button type="button" variant="outline" size="sm" disabled={!editable} onClick={addMetric}>
            <Plus className="mr-1.5 size-3.5" aria-hidden="true" />
            Add Metric Template
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="save-metrics-btn"
            disabled={!canEdit || isStudyLocked || busy || !validation.ok || incompleteCollector}
            onClick={onSave}
          >
            Save Metrics Revision
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
