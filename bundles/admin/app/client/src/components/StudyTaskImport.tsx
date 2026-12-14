import { useEffect, useState, useRef } from 'react';
import { Link } from 'react-router';
import { getStudy } from '@/lib/studies';
import { prepareStudyTask, studyReference, type TaskSeed } from '@/lib/study-task-import';
import type { StudySpecRevision } from '../../../shared/study-types';
import { escapeInvisibleChars } from '@/lib/format';

interface Props {
  embedded?: boolean;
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
  const [index, setIndex] = useState(0);
  const [example, setExample] = useState('');
  const [replace, setReplace] = useState(false);
  const [checking, setChecking] = useState(false);
  const { studyId, revision } = props;
  const activeRequest = useRef(0);
  useEffect(
    () => () => {
      activeRequest.current++;
    },
    [studyId, revision, props.busy, props.hasDraft]
  );
  useEffect(() => {
    let active = true;
    const ref = studyReference(studyId, revision);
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
  }, [studyId, revision]);
  const rows = study?.claims_matrix?.rows ?? [];
  const row = rows[index];
  const examples = props.exampleIds.filter((id) => study?.subject.example_ids.includes(id));
  const ref = studyReference(studyId, revision);
  let seed: TaskSeed | undefined;
  let problem = '';
  if (study && ref) {
    try {
      const planned = prepareStudyTask(study, ref, index);
      if (study.claims_matrix?.suite_name !== `envs/${props.target}/suites/${planned.suiteName}.yaml`)
        throw new Error('The target suite belongs to a different environment.');
      seed = planned;
    } catch (e) {
      problem = e instanceof Error ? e.message : 'Review the saved task.';
    }
  }
  const chosen = examples.includes(example) ? example : examples.length === 1 ? examples[0] : '';
  const disabled = checking || props.busy;
  async function importTask() {
    if (!seed || !chosen || !ref || disabled || (props.hasDraft && !replace)) return;
    const request = ++activeRequest.current;
    setChecking(true);
    try {
      const latest = await getStudy(ref.id);
      if (!latest.canEdit || !latest.study.subject.example_ids.includes(chosen)) throw new Error();
      const confirmed = prepareStudyTask(latest.study, ref, index);
      if (JSON.stringify(confirmed) !== JSON.stringify(seed)) throw new Error();
      if (request !== activeRequest.current) return;
      props.onUse(confirmed, chosen);
      setReplace(false);
    } catch {
      setError('The study or your access changed. Reopen Studio before importing.');
    } finally {
      setChecking(false);
    }
  }
  return (
    <section className="rounded-xl border border-border bg-card p-4 space-y-3 text-sm" data-testid="study-task-import">
      <div className="flex flex-wrap justify-between gap-2">
        <h2 className="font-semibold">Build a Harbor task from {escapeInvisibleChars(studyId)}</h2>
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
      ) : (
        <>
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
                {rows.map((r, i) => (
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
