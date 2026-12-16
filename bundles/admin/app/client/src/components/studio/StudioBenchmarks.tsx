import { useState } from 'react';
import { Button, Label } from '@databricks/appkit-ui/react';
import { BenchmarkTaskUploadPanel, type DraftStages } from '@/components/BenchmarkTaskUploadPanel';
import { useKit } from '@/lib/kit';
import { BenchmarksPage } from '@/pages/Benchmarks';
import type { StudyTaskFilesProposal } from '../../../../shared/assistant-types';
import type { StudySpecRevision } from '../../../../shared/study-types';

interface ExampleProps {
  ids: string;
  onChange: (ids: string) => void;
  disabled: boolean;
  editing?: boolean;
  required?: boolean;
}

export function StudioExamples({ ids, onChange, disabled, editing, required }: ExampleProps) {
  const [picker, setPicker] = useState<'closed' | 'open' | 'hidden'>('closed');
  const open = picker === 'open';
  const [text, setText] = useState(ids);
  const field = editing ? 'step1-examples' : 'new-example-ids';
  const examples = ids
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  function addExamples(selected: string[]) {
    const next = Array.from(new Set([...examples, ...selected])).join(', ');
    setText(next);
    onChange(next);
    setPicker('closed');
  }
  return (
    <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <p className="text-sm font-medium">Session examples{!required && ' (optional with a reference)'}</p>
          <p className="text-xs text-muted-foreground">
            Use real work to build tasks later. Check for sensitive data first.
          </p>
        </div>
        {!disabled && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="studio-add-example"
            aria-expanded={open}
            onClick={() => setPicker(open ? 'hidden' : 'open')}
          >
            {open ? 'Hide session picker' : 'Add a session'}
          </Button>
        )}
      </div>
      {examples.length > 0 && (
        <p role="status" className="break-all text-sm">
          Selected examples · {examples.join(', ')}
        </p>
      )}
      <details>
        <summary className="cursor-pointer text-xs text-link">Enter existing example IDs</summary>
        <Label className="mt-3" htmlFor={field}>
          Example IDs, separated by commas
        </Label>
        <input
          id={field}
          type="text"
          disabled={disabled}
          className="mt-1 w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
          value={editing ? text : ids}
          onChange={(e) => {
            setText(e.target.value);
            onChange(e.target.value);
          }}
          placeholder="ex-001, ex-002"
        />
      </details>
      {picker !== 'closed' && !disabled && (
        <div hidden={!open}>
          <BenchmarksPage
            studio={{
              kind: 'example',
              onSelect: (id) => addExamples([id]),
              onSelectMany: addExamples,
            }}
          />
        </div>
      )}
    </div>
  );
}

interface DraftProps {
  draftTask?: StudyTaskFilesProposal;
  draftDisabled?: boolean;
  onDraftStagesChange?: (stages: DraftStages) => void;
  onSuiteApplied?: () => void;
}

function TaskFiles({ study, ...props }: DraftProps & { study: StudySpecRevision }) {
  const { target } = useKit();
  const matrix = study.claims_matrix;
  return (
    <BenchmarkTaskUploadPanel
      studio={{
        target,
        suitePath: matrix?.suite_name ?? '',
        plannedSlugs: matrix?.rows.map((row) => row.task_slug) ?? [],
      }}
      {...props}
    />
  );
}

export function StudioTasks({
  study,
  onSelectStep,
  guided = false,
  draftTask: proposal,
  draftDisabled,
  onDraftStagesChange,
  onSuiteApplied,
}: DraftProps & {
  study: StudySpecRevision;
  onSelectStep: (step: number) => void;
  guided?: boolean;
}) {
  const [showFiles, setShowFiles] = useState<boolean | null>(null);
  const draftTask =
    proposal &&
    study.status === 'card_locked' &&
    proposal.studyId === study.study_id &&
    proposal.expectedRevision === study.revision_num &&
    study.claims_matrix?.rows.some(
      (row) => row.task_slug === proposal.taskSlug && row.origin === 'uploaded' && !row.proof_status
    )
      ? proposal
      : undefined;
  // Keep the editor and any in-flight proof mounted across task selections.
  if (draftTask && showFiles === null) setShowFiles(false);
  const [builderOpen, setShowBuilder] = useState<boolean | null>(null);
  const rows = study.claims_matrix?.rows ?? [];
  const sessionTask = rows.some((row) => row.origin === 'from_session');
  const upload = rows.some((row) => row.origin === 'uploaded' || row.origin === 'from_pr');
  const showBuilder = builderOpen ?? (guided && sessionTask && study.subject.example_ids.length > 0);
  return (
    <section className="rounded-lg border border-border bg-card p-4 space-y-3 text-sm" data-testid="studio-tasks">
      {draftTask ? (
        <h2 className="font-semibold">
          Review draft · {draftTask.taskSlug} · Revision {draftTask.expectedRevision}
        </h2>
      ) : guided ? (
        <>
          <h2 className="font-semibold">{sessionTask ? 'Build tests from saved sessions' : 'Add task files'}</h2>
          {sessionTask && !study.subject.example_ids.length && (
            <p>Save a session example in Step 1 to build tests for this plan.</p>
          )}
          {upload && (
            <p>
              Each planned upload needs a Harbor task folder or ZIP. Open the editor to upload it or check existing
              files, then run Prove.
            </p>
          )}
        </>
      ) : (
        <>
          <h2 className="font-semibold">Do you already have working tasks?</h2>
          <p className="text-muted-foreground">
            If the tasks in <code className="break-all">{study.claims_matrix?.suite_name}</code> are ready, continue to
            the environment below. Otherwise, build or upload them here, check the proof and record it in Step 5 before
            locking the study.
          </p>
        </>
      )}
      {!draftTask && (
        <div className="flex flex-wrap gap-2">
          {sessionTask &&
            (study.subject.example_ids.length ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="studio-build-task"
                onClick={() => setShowBuilder(!showBuilder)}
              >
                {showBuilder ? 'Hide task builder' : 'Build from a saved session'}
              </Button>
            ) : (
              <Button type="button" variant="outline" size="sm" onClick={() => onSelectStep(1)}>
                Add a session in Step 1
              </Button>
            ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="studio-upload-task"
            onClick={() => setShowFiles(!showFiles)}
          >
            {showFiles ? 'Hide task editor' : guided && upload ? 'Open task editor' : 'Stage and prove task files'}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => onSelectStep(5)}>
            {guided && !study.claims_matrix?.suite_name ? 'Choose a suite in Step 5' : 'Review proof in Step 5'}
          </Button>
        </div>
      )}
      {(showFiles !== null || draftTask) && (
        <div hidden={!showFiles && !draftTask}>
          <TaskFiles
            key={study.study_id + ':' + study.revision_num}
            study={study}
            draftTask={draftTask}
            draftDisabled={draftDisabled}
            onDraftStagesChange={onDraftStagesChange}
            onSuiteApplied={onSuiteApplied}
          />
        </div>
      )}
      {(showBuilder || builderOpen !== null) && (
        <div hidden={!showBuilder}>
          <BenchmarksPage
            studio={{
              kind: 'task',
              studyId: study.study_id,
              revision: study.revision_num,
              guided,
              onAddExample: () => onSelectStep(1),
            }}
          />
        </div>
      )}
    </section>
  );
}
