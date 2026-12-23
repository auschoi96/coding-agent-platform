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
import { validateStep5ClaimsMatrixClient } from '@/lib/studies';
import {
  matchesRequiredRule,
  requiredMetricRule,
  STUDY_TASK_ORIGINS,
  validRequiredMetrics,
  type StudyClaimsMatrix,
  type StudyClaimsMatrixRow,
  type StudyMetricTemplateSpec,
  type StudyTaskOrigin,
  type StudyTaskProofStatus,
  type StudyValueCard,
} from '../../../../shared/study-types';

export interface ClaimsMatrixViewProps {
  matrix: StudyClaimsMatrix;
  metrics?: readonly StudyMetricTemplateSpec[];
  valueCard: StudyValueCard | null;
  isStudyLocked: boolean;
  canEdit: boolean;
  busy: boolean;
  onChange: (next: StudyClaimsMatrix) => void;
  onSave: () => void;
}

function parseCsvList(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const DEFAULT_PROOF_STATUS: StudyTaskProofStatus = {
  good: false,
  weak: false,
  nop: false,
  integrity: false,
  proof_id: null,
};

export function ClaimsMatrixView({
  matrix,
  metrics,
  valueCard,
  isStudyLocked,
  canEdit,
  busy,
  onChange,
  onSave,
}: ClaimsMatrixViewProps) {
  const validation = validateStep5ClaimsMatrixClient(matrix, valueCard);
  const editable = canEdit && !isStudyLocked && !busy;
  const nextRowKeyRef = useRef(matrix.rows.length);
  const [rowKeys, setRowKeys] = useState<string[]>(() => matrix.rows.map((_, i) => `matrix-item-${i + 1}`));

  const updateRowAt = (index: number, patch: Partial<StudyClaimsMatrixRow>) => {
    onChange({
      ...matrix,
      rows: matrix.rows.map((r, idx) => (idx === index ? { ...r, ...patch } : r)),
    });
  };

  const addRow = () => {
    const idx = matrix.rows.length + 1;
    const defaultClaim = valueCard?.claims[0]?.claim_id ?? 'C1';
    nextRowKeyRef.current += 1;
    const newKey = `matrix-item-${nextRowKeyRef.current}`;
    setRowKeys((prev) => [...prev, newKey]);
    onChange({
      ...matrix,
      rows: [
        ...matrix.rows,
        {
          claim_id: defaultClaim,
          task_slug: `task-${idx}`,
          origin: 'from_session',
          work_type: 'bugfix',
          claims_covered: [defaultClaim],
          prompt_goal: '',
          gating_reward_rule: '',
          report_only_metrics: [],
          proof_status: null,
        },
      ],
    });
  };

  const removeRowAt = (index: number) => {
    setRowKeys((prev) => prev.filter((_, idx) => idx !== index));
    onChange({
      ...matrix,
      rows: matrix.rows.filter((_, idx) => idx !== index),
    });
  };

  return (
    <Card data-testid="claims-matrix-view">
      <CardHeader>
        <CardTitle className="text-base">Step 5 — Tasks for each claim</CardTitle>
        <CardDescription>
          Choose a suite and add a task for each claim. You can fill in proof details after testing each task.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        {matrix.rows.length > 0 && !validation.ok && (
          <Alert variant="destructive" data-testid="claims-matrix-refusals">
            <AlertTitle>Check the task list before saving</AlertTitle>
            <AlertDescription>
              <ul className="list-disc space-y-1 pl-4 text-xs">
                {validation.errors.map((err) => (
                  <li key={err}>{err}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        <div className="space-y-1">
          <Label htmlFor="matrix-suite-name">Target suite path</Label>
          <input
            id="matrix-suite-name"
            type="text"
            disabled={!editable}
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-sm"
            value={matrix.suite_name ?? ''}
            onChange={(e) => onChange({ ...matrix, suite_name: e.target.value })}
            placeholder="e.g., envs/prod/suites/sql-migration.yaml or suites/calibrated.yaml"
          />
          <p className="text-xs text-muted-foreground">
            Canonical relative path from evals/harbor (<code>suites/*.yaml</code> or{' '}
            <code>envs/&lt;env&gt;/suites/&lt;name&gt;.yaml</code>).
          </p>
        </div>

        <div className="space-y-3">
          {matrix.rows.map((row, idx) => {
            const keySlug = row.task_slug || `idx-${idx}`;
            const proof = row.proof_status ?? null;
            const required = row.required_metrics ?? metrics?.filter((m) => m.kind === 'gating').map((m) => m.name);
            const rule =
              editable && metrics && validRequiredMetrics(required, row.report_only_metrics, metrics)
                ? requiredMetricRule(required, metrics)
                : null;
            return (
              <div
                key={rowKeys[idx] ?? row.task_slug}
                className="space-y-3 rounded-lg border border-border p-3"
                data-testid={`matrix-row-${row.task_slug}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs font-semibold text-foreground">{row.task_slug}</span>
                    <Badge variant="outline" className="font-mono text-xs">
                      {row.claim_id}
                    </Badge>
                    {proof && (
                      <Badge variant="outline" className="text-xs">
                        proof:{' '}
                        {proof.good && proof.nop && proof.integrity
                          ? proof.weak
                            ? '4-pt pass'
                            : '3-pt pass'
                          : 'pending'}
                      </Badge>
                    )}
                  </div>
                  {editable && (
                    <Button type="button" variant="ghost" size="sm" onClick={() => removeRowAt(idx)}>
                      <Trash2 className="mr-1 size-3.5" aria-hidden="true" />
                      Remove
                    </Button>
                  )}
                </div>

                <div className="grid gap-3 md:grid-cols-3">
                  <div className="space-y-1">
                    <Label htmlFor={`row-slug-${keySlug}`}>Task slug</Label>
                    <input
                      id={`row-slug-${keySlug}`}
                      data-testid={`row-slug-${idx}`}
                      type="text"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-sm"
                      value={row.task_slug}
                      onChange={(e) => updateRowAt(idx, { task_slug: e.target.value })}
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`row-claim-${keySlug}`}>Primary claim ID</Label>
                    <input
                      id={`row-claim-${keySlug}`}
                      data-testid={`row-claim-${idx}`}
                      type="text"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-sm"
                      value={row.claim_id}
                      onChange={(e) => {
                        const nextClaimId = e.target.value;
                        const onlyPrimary =
                          row.claims_covered.length === 0 ||
                          (row.claims_covered.length === 1 && row.claims_covered[0] === row.claim_id);
                        updateRowAt(idx, {
                          claim_id: nextClaimId,
                          ...(onlyPrimary ? { claims_covered: nextClaimId.trim() ? [nextClaimId.trim()] : [] } : {}),
                        });
                      }}
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`row-claims-covered-${keySlug}`}>Claims covered (comma-separated)</Label>
                    <input
                      id={`row-claims-covered-${keySlug}`}
                      data-testid={`row-claims-covered-${idx}`}
                      type="text"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-sm"
                      value={row.claims_covered.join(', ')}
                      onChange={(e) => updateRowAt(idx, { claims_covered: parseCsvList(e.target.value) })}
                      placeholder="C1, C2"
                    />
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`row-origin-${keySlug}`}>Task origin</Label>
                    <select
                      id={`row-origin-${keySlug}`}
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={row.origin}
                      onChange={(e) => updateRowAt(idx, { origin: e.target.value as StudyTaskOrigin })}
                    >
                      {STUDY_TASK_ORIGINS.map((o) => (
                        <option key={o} value={o}>
                          {o}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`row-worktype-${keySlug}`}>Work type</Label>
                    <input
                      id={`row-worktype-${keySlug}`}
                      type="text"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={row.work_type}
                      onChange={(e) => updateRowAt(idx, { work_type: e.target.value })}
                    />
                  </div>

                  {row.required_metrics && (
                    <div className="space-y-1">
                      <Label htmlFor={`row-required-metrics-${keySlug}`}>Required checks (comma-separated)</Label>
                      <input
                        id={`row-required-metrics-${keySlug}`}
                        type="text"
                        disabled={!editable}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={row.required_metrics.join(',')}
                        onChange={(e) =>
                          updateRowAt(idx, {
                            // Keep empty entries visible for validation while the user edits the list.
                            required_metrics: e.target.value.split(',').map((name) => name.trim()),
                            gating_reward_rule: '',
                          })
                        }
                      />
                    </div>
                  )}

                  <div className="space-y-1">
                    <Label htmlFor={`row-report-metrics-${keySlug}`}>Report-only metrics (comma-separated)</Label>
                    <input
                      id={`row-report-metrics-${keySlug}`}
                      data-testid={`row-report-metrics-${idx}`}
                      type="text"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={row.report_only_metrics.join(', ')}
                      onChange={(e) => updateRowAt(idx, { report_only_metrics: parseCsvList(e.target.value) })}
                      placeholder="duration_sec, diff_line_count"
                    />
                  </div>

                  <div className="space-y-1 md:col-span-2">
                    <Label htmlFor={`row-goal-${keySlug}`}>Prompt goal</Label>
                    <input
                      id={`row-goal-${keySlug}`}
                      type="text"
                      disabled={!editable}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={row.prompt_goal}
                      onChange={(e) => updateRowAt(idx, { prompt_goal: e.target.value })}
                    />
                  </div>

                  {row.required_metrics !== undefined ? (
                    <p className="self-end text-xs text-muted-foreground">
                      {editable
                        ? rule
                          ? 'Pass rule on save · ' + rule
                          : 'All required checks must pass. Studio builds the rule from those checks when you save.'
                        : row.gating_reward_rule}
                    </p>
                  ) : (
                    <div className="space-y-1">
                      <Label htmlFor={`row-rule-${keySlug}`}>Gating reward rule</Label>
                      <input
                        id={`row-rule-${keySlug}`}
                        type="text"
                        disabled={!editable}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={row.gating_reward_rule}
                        onChange={(e) => updateRowAt(idx, { gating_reward_rule: e.target.value })}
                      />
                      {rule && metrics && !matchesRequiredRule(row, metrics) && (
                        <div className="space-y-1 text-xs">
                          <p>
                            Required checks in Step 4 · <code>{rule}</code>
                          </p>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid={`link-required-${idx}`}
                            onClick={() => updateRowAt(idx, { required_metrics: required, gating_reward_rule: rule })}
                          >
                            Use these required checks
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div
                  className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5 text-xs"
                  data-testid={`row-proof-section-${idx}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex items-center gap-2 font-medium text-foreground">
                      <input
                        type="checkbox"
                        data-testid={`row-proof-enabled-${idx}`}
                        disabled={!editable}
                        checked={proof !== null}
                        onChange={(e) =>
                          updateRowAt(idx, {
                            proof_status: e.target.checked ? { ...DEFAULT_PROOF_STATUS } : null,
                          })
                        }
                      />
                      <span>Record task proof status (good / weak / nop / integrity)</span>
                    </label>
                  </div>
                  {proof !== null && (
                    <div className="grid gap-2 pt-1 sm:grid-cols-5">
                      {(
                        [
                          ['good', 'Good (oracle)'],
                          ['weak', 'Weak (partial)'],
                          ['nop', 'Nop (fails)'],
                          ['integrity', 'Integrity'],
                        ] as const
                      ).map(([field, label]) => (
                        <label key={field} className="flex items-center gap-1.5 text-xs text-foreground">
                          <input
                            type="checkbox"
                            data-testid={`row-proof-${field}-${idx}`}
                            disabled={!editable}
                            checked={proof[field]}
                            onChange={(e) =>
                              updateRowAt(idx, {
                                proof_status: {
                                  ...proof,
                                  [field]: e.target.checked,
                                },
                              })
                            }
                          />
                          <span>{label}</span>
                        </label>
                      ))}
                      <div className="space-y-0.5">
                        <Label htmlFor={`row-proof-id-${keySlug}`} className="text-[11px]">
                          Proof ID
                        </Label>
                        <input
                          id={`row-proof-id-${keySlug}`}
                          data-testid={`row-proof-id-${idx}`}
                          type="text"
                          disabled={!editable}
                          className="w-full rounded-md border border-border bg-background px-2 py-1 font-mono text-xs"
                          value={proof.proof_id ?? ''}
                          onChange={(e) =>
                            updateRowAt(idx, {
                              proof_status: {
                                ...proof,
                                proof_id: e.target.value.trim() === '' ? null : e.target.value,
                              },
                            })
                          }
                          placeholder="proof-001"
                        />
                      </div>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
          <Button type="button" variant="outline" size="sm" disabled={!editable} onClick={addRow}>
            <Plus className="mr-1.5 size-3.5" aria-hidden="true" />
            Add Task Row
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="save-matrix-btn"
            disabled={!canEdit || isStudyLocked || busy || !validation.ok}
            onClick={onSave}
          >
            Save Claims Matrix
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
