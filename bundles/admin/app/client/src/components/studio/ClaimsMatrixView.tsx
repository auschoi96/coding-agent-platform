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
  STUDY_TASK_ORIGINS,
  type StudyClaimsMatrix,
  type StudyClaimsMatrixRow,
  type StudyTaskOrigin,
  type StudyValueCard,
} from '../../../../shared/study-types';

export interface ClaimsMatrixViewProps {
  matrix: StudyClaimsMatrix;
  valueCard: StudyValueCard | null;
  isStudyLocked: boolean;
  canEdit: boolean;
  busy: boolean;
  onChange: (next: StudyClaimsMatrix) => void;
  onSave: () => void;
}

export function ClaimsMatrixView({
  matrix,
  valueCard,
  isStudyLocked,
  canEdit,
  busy,
  onChange,
  onSave,
}: ClaimsMatrixViewProps) {
  const validation = validateStep5ClaimsMatrixClient(matrix, valueCard);
  const editable = canEdit && !isStudyLocked && !busy;

  const updateRow = (taskSlug: string, patch: Partial<StudyClaimsMatrixRow>) => {
    onChange({
      ...matrix,
      rows: matrix.rows.map((r) => (r.task_slug === taskSlug ? { ...r, ...patch } : r)),
    });
  };

  const addRow = () => {
    const idx = matrix.rows.length + 1;
    const defaultClaim = valueCard?.claims[0]?.claim_id ?? 'C1';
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
        },
      ],
    });
  };

  const removeRow = (taskSlug: string) => {
    onChange({
      ...matrix,
      rows: matrix.rows.filter((r) => r.task_slug !== taskSlug),
    });
  };

  return (
    <Card data-testid="claims-matrix-view">
      <CardHeader>
        <CardTitle className="text-base">Step 5 — Claims-to-Tasks Matrix</CardTitle>
        <CardDescription>
          Map every locked Value Card claim to concrete deterministic tasks with explicit gating reward rules and proof
          status.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        {!validation.ok && (
          <Alert variant="destructive" data-testid="claims-matrix-refusals">
            <AlertTitle>Step 5 blocked until every locked claim is covered</AlertTitle>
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
          <Label htmlFor="matrix-suite-name">Target suite name</Label>
          <input
            id="matrix-suite-name"
            type="text"
            disabled={!editable}
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
            value={matrix.suite_name ?? ''}
            onChange={(e) => onChange({ ...matrix, suite_name: e.target.value })}
            placeholder="e.g., sql-migration-v1"
          />
        </div>

        <div className="space-y-3">
          {matrix.rows.map((row) => (
            <div
              key={row.task_slug}
              className="space-y-3 rounded-lg border border-border p-3"
              data-testid={`matrix-row-${row.task_slug}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs font-semibold text-foreground">{row.task_slug}</span>
                  <Badge variant="outline" className="font-mono text-xs">
                    {row.claim_id}
                  </Badge>
                  {row.proof_status && (
                    <Badge variant="outline" className="text-xs">
                      proof:{' '}
                      {row.proof_status.good && row.proof_status.nop && row.proof_status.integrity
                        ? '3-pt pass'
                        : 'pending'}
                    </Badge>
                  )}
                </div>
                {editable && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => removeRow(row.task_slug)}>
                    <Trash2 className="mr-1 size-3.5" aria-hidden="true" />
                    Remove
                  </Button>
                )}
              </div>

              <div className="grid gap-3 md:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor={`row-claim-${row.task_slug}`}>Primary claim ID</Label>
                  <input
                    id={`row-claim-${row.task_slug}`}
                    type="text"
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-sm"
                    value={row.claim_id}
                    onChange={(e) =>
                      updateRow(row.task_slug, {
                        claim_id: e.target.value,
                        claims_covered: [e.target.value],
                      })
                    }
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`row-origin-${row.task_slug}`}>Task origin</Label>
                  <select
                    id={`row-origin-${row.task_slug}`}
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={row.origin}
                    onChange={(e) => updateRow(row.task_slug, { origin: e.target.value as StudyTaskOrigin })}
                  >
                    {STUDY_TASK_ORIGINS.map((o) => (
                      <option key={o} value={o}>
                        {o}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`row-worktype-${row.task_slug}`}>Work type</Label>
                  <input
                    id={`row-worktype-${row.task_slug}`}
                    type="text"
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={row.work_type}
                    onChange={(e) => updateRow(row.task_slug, { work_type: e.target.value })}
                  />
                </div>

                <div className="space-y-1 md:col-span-2">
                  <Label htmlFor={`row-goal-${row.task_slug}`}>Prompt goal</Label>
                  <input
                    id={`row-goal-${row.task_slug}`}
                    type="text"
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={row.prompt_goal}
                    onChange={(e) => updateRow(row.task_slug, { prompt_goal: e.target.value })}
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`row-rule-${row.task_slug}`}>Gating reward rule</Label>
                  <input
                    id={`row-rule-${row.task_slug}`}
                    type="text"
                    disabled={!editable}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                    value={row.gating_reward_rule}
                    onChange={(e) => updateRow(row.task_slug, { gating_reward_rule: e.target.value })}
                  />
                </div>
              </div>
            </div>
          ))}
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
