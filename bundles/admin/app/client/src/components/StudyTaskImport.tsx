import { useEffect, useEffectEvent, useMemo, useState, useRef } from 'react';
import { Link } from 'react-router';
import { getStudy } from '@/lib/studies';
import { prepareStudyTask, studyReference, type TaskSeed } from '@/lib/study-task-import';
import type { StudySpecRevision } from '../../../shared/study-types';
import { escapeInvisibleChars } from '@/lib/format';

interface Props {
  embedded?: boolean;
  guided?: boolean;
  onAddExample?: () => void;
  examplesLoading?: boolean;
  examplesError?: string | null;
  studyId: string;
  target: string;
  revision: string | null;
  exampleIds: string[];
  busy: boolean;
  hasDraft: boolean;
  onUse: (seed: TaskSeed, example: string) => void;
}

export function StudyTaskImport(props: Props) {
  const [study, setStudy] = useState<StudySpecRevision | null>(null);
  const [error, setError] = useState('');
  const [selectedIndex, setIndex] = useState<number | null>(null);
  const [example, setExample] = useState<string | null>(null);
  const [replace, setReplace] = useState(false);
  const [checking, setChecking] = useState(false);
  const { studyId, revision, guided, target } = props;
  const activeRequest = useRef(0);
  const [prefilledExample, setPrefilledExample] = useState<string | null>(null);
  const ref = useMemo(() => studyReference(studyId, revision), [studyId, revision]);
  useEffect(() => {
    let active = true;
    if (!ref) {
      setError('Reopen the saved task plan from Studio.');
      return;
    }
    void getStudy(ref.id)
      .then((detail) => {
        if (!active) return;
        if (!detail.canEdit || detail.study.study_id !== ref.id || detail.study.revision_num !== ref.revision) {
          setError('The plan changed or edit access is unavailable. Reopen Studio.');
          return;
        }
        setStudy(detail.study);
      })
      .catch(() => {
        if (active) setError('Unable to load the saved study. Check access or reopen Studio.');
      });
    return () => {
      active = false;
    };
  }, [ref]);
  const tasks = useMemo(() => {
    if (!study || !ref) return [];
    return (study.claims_matrix?.rows ?? [])
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => !guided || row.origin === 'from_session')
      .map(({ row, index }) => {
        try {
          const seed = prepareStudyTask(study, ref, index);
          if (study.claims_matrix?.suite_name !== `envs/${target}/suites/${seed.suiteName}.yaml`)
            throw new Error('The target suite belongs to a different environment.');
          return { row, index, seed };
        } catch (e) {
          return { row, index, problem: e instanceof Error ? e.message : 'Review the saved task.' };
        }
      });
  }, [study, ref, guided, target]);
  const preferred = guided ? tasks.find((t) => t.seed && !t.seed.checksToCompile.length) : undefined;
  const task = tasks.find((t) => t.index === selectedIndex) ?? preferred ?? tasks[0];
  const { row, seed, problem, index } = task ?? {};
  // The matrix has no task-to-example mapping. Keep the first active saved example
  // as a suggestion across task changes, and let the user choose the pairing.
  const examples = guided
    ? (study?.subject.example_ids.filter((id) => props.exampleIds.includes(id)) ?? [])
    : props.exampleIds.filter((id) => study?.subject.example_ids.includes(id));
  const chosen =
    example && examples.includes(example)
      ? example
      : examples.length === 1 || (guided && example === null)
        ? (examples[0] ?? '')
        : '';
  const single = guided && tasks.length === 1 && examples.length === 1;
  const unavailable = Boolean(guided && (props.examplesLoading || props.examplesError));
  const disabled = checking || props.busy || unavailable;
  useEffect(
    () => () => {
      activeRequest.current++;
    },
    [ref, target, chosen, single, props.busy, props.hasDraft, unavailable]
  );
  const review = useEffectEvent(() => void importTask());
  const canPrefill = single && preferred && !disabled && !props.hasDraft && !prefilledExample && !error;
  useEffect(() => {
    if (canPrefill) review();
  }, [canPrefill]);
  async function importTask() {
    if (!seed || seed.checksToCompile.length || !chosen || !ref || disabled || (props.hasDraft && !replace)) return;
    const request = ++activeRequest.current;
    setChecking(true);
    try {
      const latest = await getStudy(ref.id);
      if (request !== activeRequest.current) return;
      if (!latest.canEdit || !latest.study.subject.example_ids.includes(chosen)) throw new Error();
      const confirmed = prepareStudyTask(latest.study, ref, index);
      if (JSON.stringify(confirmed) !== JSON.stringify(seed)) throw new Error();
      props.onUse(confirmed, chosen);
      if (single) setPrefilledExample(chosen);
      setReplace(false);
    } catch {
      if (request === activeRequest.current)
        setError('The study or your access changed. Reopen Studio before importing.');
    } finally {
      setChecking(false);
    }
  }
  return (
    <section className="rounded-xl border border-border bg-card p-4 space-y-3 text-sm" data-testid="study-task-import">
      <div className="flex flex-wrap justify-between gap-2">
        <h2 className="font-semibold">
          {guided ? 'Saved task plan' : <>Build a Harbor task from {escapeInvisibleChars(studyId)}</>}
        </h2>
        {!props.embedded && (
          <Link className="text-link underline" to="/evals?view=studio">
            Return to Studio
          </Link>
        )}
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : !study ? (
        <p role="status">Loading study…</p>
      ) : guided && props.examplesLoading ? (
        <p role="status">Checking saved examples…</p>
      ) : guided && props.examplesError ? (
        <p role="alert">Could not load registered examples. {props.examplesError}</p>
      ) : guided && !examples.length ? (
        <div className="space-y-2">
          <p>No active example matches this plan.</p>
          {props.onAddExample && (
            <button type="button" className="text-link underline" onClick={props.onAddExample}>
              Add a session in Step 1
            </button>
          )}
        </div>
      ) : single && prefilledExample === chosen && seed ? (
        <p>
          Revision {study.revision_num} · {escapeInvisibleChars(seed.taskSlug)} · {escapeInvisibleChars(chosen)}. Review
          the draft and cost before starting generation.
        </p>
      ) : single && checking && seed && !props.hasDraft ? (
        <p role="status">
          Checking revision {study.revision_num} for {escapeInvisibleChars(seed.taskSlug)}…
        </p>
      ) : (
        <>
          {guided && !single && <p>Check which example fits this task before reviewing the cost.</p>}
          <div className="grid gap-3 sm:grid-cols-2">
            <label>
              Planned task
              <select
                aria-label="Planned task"
                className="block w-full rounded border border-border bg-background p-2"
                disabled={disabled}
                value={index}
                onChange={(e) => {
                  setIndex(Number(e.target.value));
                  setReplace(false);
                }}
              >
                {tasks.map(({ row: r, index: i }) => (
                  <option key={r.task_slug + '-' + r.claim_id} value={i}>
                    {escapeInvisibleChars(r.task_slug)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Registered example
              <select
                aria-label="Registered example"
                className="block w-full rounded border border-border bg-background p-2"
                disabled={disabled}
                value={chosen}
                onChange={(e) => {
                  setExample(e.target.value);
                  setReplace(false);
                }}
              >
                <option value="">Choose an example</option>
                {examples.map((id) => (
                  <option key={id} value={id}>
                    {escapeInvisibleChars(id)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {row && (
            <div>
              <p>{escapeInvisibleChars(row.prompt_goal)}</p>
              <p className="text-muted-foreground">Pass when {escapeInvisibleChars(row.gating_reward_rule)}</p>
            </div>
          )}
          {problem && <p role="alert">{problem}</p>}
          {seed && (
            <>
              <p className="text-xs text-muted-foreground">
                Revision {study.revision_num} · Suite {seed.suiteName} · {seed.metrics.length} generated test metrics.
                Review costs before starting the job.
              </p>
              {!examples.length && (
                <p>
                  {props.embedded
                    ? 'Add a registered example in Step 1 and save it before importing.'
                    : 'Register an example below and add its ID to the study before importing.'}
                </p>
              )}
              {seed.checksToCompile.length > 0 && (
                <p role="status">
                  Requires separate compilation for {seed.checksToCompile.join(', ')}. Use the staged task editor to
                  preserve collector commands and run Prove.
                </p>
              )}
              {props.hasDraft && (
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} />
                  Replace the current generation draft with this task
                </label>
              )}
              <button
                type="button"
                data-testid="use-study-task"
                className="rounded-md bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50"
                disabled={disabled || !chosen || Boolean(seed.checksToCompile.length) || (props.hasDraft && !replace)}
                onClick={() => void importTask()}
              >
                {checking ? 'Checking revision…' : 'Review generation plan'}
              </button>
            </>
          )}
          {!props.embedded && (
            <Link className="inline-block text-link underline" to="/evals?view=benchmarks&tab=suites">
              Open Suites &amp; tasks
            </Link>
          )}
        </>
      )}
    </section>
  );
}
