import { useContext, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { KitContext, useJson } from '@/lib/kit';
import { validateStep7ArmsPlanClient } from '@/lib/studies';
import type { BenchmarkSuitesResponse } from '../../../../shared/benchmark-types';
import type { StudySpecRevision } from '../../../../shared/study-types';
import { BenchmarksPage } from '@/pages/Benchmarks';
import { StudioTasks } from './StudioBenchmarks';

// Check the applied suite, not self-reported proof checkboxes. The broker
// independently verifies the sealed design and its calibration before launch.
function taskReadiness(study: StudySpecRevision, data: BenchmarkSuitesResponse | null) {
  const matrix = study.claims_matrix;
  if (!data || data.problem || data.proofQueryError || !Array.isArray(data.suites) || !Array.isArray(data.customTasks))
    return 'unavailable';
  const suite = data.suites.find((s) => s.suitePath === matrix?.suite_name);
  if (!suite) return 'missing';
  if (!suite.isEditable || !matrix?.rows.length) return 'manual';
  if (!Array.isArray(suite.tasks) || !Array.isArray(suite.unprovenTasks)) return 'unavailable';
  const tasks = suite.tasks.map((path) => data.customTasks.find((task) => task.taskRelPath === path));
  const names = new Set(tasks.map((t) => t?.taskSlug));
  const planned = new Set(matrix.rows.map((row) => row.task_slug));
  if (names.size !== tasks.length || tasks.some((t) => !t || !planned.has(t.taskSlug))) return 'different';
  if (names.size < planned.size) return 'partial';
  if (
    suite.unprovenTasks.length ||
    tasks.some((t) => !t?.taskChecksum || !t.oraclePassed || !t.nopFailed || t.proofStatus !== 'proven')
  )
    return 'unproven';
  return 'ready';
}

interface Props {
  study: StudySpecRevision;
  busy: boolean;
  hasEdits: boolean;
  onEdit: (step: number) => void;
  onSeal: () => void;
  onAttach: (ids: string[]) => void;
}

export function GuidedSetup({ study, busy, hasEdits, onEdit, onSeal, onAttach }: Props) {
  const kit = useContext(KitContext);
  const suites = useJson<BenchmarkSuitesResponse>('/api/cc/benchmarks/suites');
  const matrix = study.claims_matrix!;
  const plan = study.arms_plan;
  const readiness = taskReadiness(study, suites.data);
  const checking = suites.loading;
  const valid = validateStep7ArmsPlanClient(study, plan, study.metrics, matrix, study.environment, kit?.catalog);
  const missingSetup = !study.environment || !plan || !valid.ok;
  const canSeal = !hasEdits && !missingSetup && readiness === 'ready' && !checking && !suites.error;
  const disabled = busy || checking;
  const build = !hasEdits && !suites.error && ['missing', 'partial', 'unproven'].includes(readiness);
  const [source, setSource] = useState<'session' | 'files' | null>(null);
  const [examples, setExamples] = useState<string[]>([]);
  const canBuildFromExample =
    build &&
    readiness === 'missing' &&
    !study.subject.example_ids.length &&
    matrix.suite_name === `envs/${kit?.target}/suites/${study.study_id}.yaml` &&
    matrix.rows.every((r) => r.origin === 'uploaded' && !r.proof_status) &&
    study.metrics?.every((m) => m.source === 'tests');
  // A read-only recheck must not discard generation progress or unsaved task files.
  const showBuilder = build && (!canBuildFromExample || source === 'files');
  const [builderMounted, setBuilderMounted] = useState(false);
  if (showBuilder && !builderMounted) setBuilderMounted(true);
  const count = matrix.rows.length;
  function nextAction() {
    if (hasEdits) return 'Finish your unsaved edits first';
    if (checking) return 'Checking the installed tasks…';
    if (suites.error || readiness === 'unavailable') return 'Couldn’t verify the installed tasks';
    if (readiness === 'missing') return 'Turn your task plan into working tests';
    if (readiness === 'partial') return 'Build the remaining tasks';
    if (readiness === 'different') return 'The installed tasks differ from your plan';
    if (readiness === 'unproven') return 'Some tasks still need proof';
    if (readiness === 'manual') return 'Review the suite and its proof';
    if (!study.environment) return 'Choose the runtime';
    if (!plan) return 'Choose the setup to compare';
    return valid.ok ? 'Ready to lock the test plan' : 'Finish the run setup';
  }
  return (
    <section className="space-y-4 rounded-xl border border-border bg-card p-5" data-testid="studio-guided-setup">
      <div className="space-y-1">
        <p className="text-sm text-muted-foreground">
          Criteria locked · {count} planned {count === 1 ? 'task' : 'tasks'} · {study.metrics?.length} checks
        </p>
        <h2 role="status" className="text-lg font-semibold">
          {nextAction()}
        </h2>
        {build && (
          <p className="text-sm">
            {canBuildFromExample
              ? 'Attach an example of real work to generate tests, or use task files you already have.'
              : 'Only tested tasks added to this suite can be measured.'}
          </p>
        )}
        {readiness === 'different' && <p className="text-sm">Check the suite and task names before continuing.</p>}
        {canSeal && plan && (
          <p className="text-sm">
            Each installed task passed the reference test and rejected the empty answer. Locking fixes the setup for
            calibration. It does not start a run.
          </p>
        )}
      </div>
      <details className="text-sm">
        <summary className="cursor-pointer text-link">Tasks and setup</summary>
        <p className="break-all py-2">{matrix.suite_name || 'No target suite chosen'}</p>
        <ul className="list-disc space-y-1 pl-5">
          {matrix.rows.map((row) => (
            <li key={row.task_slug} className="break-words">
              {row.prompt_goal}
            </li>
          ))}
        </ul>
        <p className="mt-2">
          {study.environment?.mode === 'default_ubuntu' ? 'Default Ubuntu' : 'Review runtime settings'} ·{' '}
          {plan ? (plan.job_key === 'cap_harbor_codex' ? 'Codex' : 'Claude Code') : 'Comparison setup needed'}
        </p>
      </details>
      {canBuildFromExample && (
        <>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={disabled}
              aria-pressed={source === 'session'}
              data-testid="guided-attach"
              onClick={() => setSource('session')}
            >
              Use a session to build tests
            </Button>
            <Button
              type="button"
              disabled={disabled}
              variant="outline"
              aria-pressed={source === 'files'}
              onClick={() => setSource('files')}
            >
              I have task files
            </Button>
          </div>
          {source === 'session' && (
            <div className="space-y-3">
              {examples.length ? (
                <>
                  <p className="break-all text-sm">
                    Use {examples.join(', ')} as examples for the planned tasks. You’ll see the cost before generation.
                  </p>
                  <Button
                    type="button"
                    disabled={disabled}
                    data-testid="guided-save-examples"
                    onClick={() => onAttach(examples)}
                  >
                    Save examples and prepare tests
                  </Button>
                  <Button type="button" disabled={disabled} variant="ghost" onClick={() => setExamples([])}>
                    Change selection
                  </Button>
                </>
              ) : (
                <BenchmarksPage
                  studio={{ kind: 'example', onSelect: (id) => setExamples([id]), onSelectMany: setExamples }}
                />
              )}
            </div>
          )}
        </>
      )}
      {(builderMounted || showBuilder) && (
        <div hidden={!showBuilder}>
          <StudioTasks study={study} onSelectStep={onEdit} guided />
        </div>
      )}
      {canSeal && plan && (
        <p className="text-sm font-medium">
          {plan.baseline_only ? 'Current setup only' : 'Current setup vs ' + plan.arms.map((a) => a.name).join(', ')} ·{' '}
          {plan.attempts} attempts per task · {count * plan.attempts * (1 + plan.arms.length)} planned trials before
          calibration overhead
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {canSeal && (
          <Button data-testid="guided-seal" disabled={disabled} onClick={onSeal}>
            Lock test plan
          </Button>
        )}
        {!canSeal && !canBuildFromExample && (
          <Button variant="outline" disabled={disabled} onClick={suites.reload}>
            Check again
          </Button>
        )}
        {readiness === 'ready' && missingSetup && (
          <Button disabled={disabled} onClick={() => onEdit(!study.environment ? 6 : 7)}>
            {!study.environment ? 'Choose runtime' : plan ? 'Finish setup' : 'Set up comparison'}
          </Button>
        )}
        <details className="text-sm">
          <summary className="cursor-pointer py-2 text-link">More options</summary>
          {canBuildFromExample && (
            <Button variant="ghost" disabled={disabled} onClick={suites.reload}>
              Check installed tasks again
            </Button>
          )}
          <Button variant="ghost" disabled={busy} onClick={() => onEdit(5)}>
            Edit tasks
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => onEdit(6)}>
            Edit runtime
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => onEdit(7)}>
            Edit run setup
          </Button>
        </details>
      </div>
    </section>
  );
}
