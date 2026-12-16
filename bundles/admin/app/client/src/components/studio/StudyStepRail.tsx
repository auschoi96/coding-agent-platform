import { Badge, Button } from '@databricks/appkit-ui/react';
import { Check, Lock, ShieldCheck } from 'lucide-react';
import { isStudyStatusSealed } from '@/lib/studies';
import type { StudySpecRevision } from '../../../../shared/study-types';

export interface StudyStepRailProps {
  study: StudySpecRevision;
  activeStep: number;
  busy?: boolean;
  onSelectStep: (step: number) => void;
}

const STUDIO_STEPS = [
  {
    label: 'Subject',
    question: 'What are you testing?',
    hint: 'Choose a reference or register a session. You can use both.',
  },
  {
    label: 'Purpose',
    question: 'What does good work look like?',
    hint: 'Choose an outcome you can check on real examples.',
  },
  {
    label: 'Value Card',
    question: 'What should count as success?',
    hint: 'Choose a first measurement or a comparison. Describe how to verify the result and what would fail.',
  },
  {
    label: 'Metrics',
    question: 'How will you score each attempt?',
    hint: 'Choose a check that decides pass or fail. Track other measures separately.',
  },
  {
    label: 'Tasks',
    question: 'Which tasks test each claim?',
    hint: 'Map each claim to a task and a pass rule. Save the list to build or upload these tasks here in Step 6.',
  },
  {
    label: 'Environment',
    question: 'Where will the tasks run?',
    hint: 'Check that the tasks work, then choose the environment for your tasks.',
  },
  {
    label: 'Measurement plan',
    question: 'Which setup will you measure?',
    hint: 'Review the setup and number of attempts before sealing your study.',
  },
  {
    label: 'Trust Check',
    question: 'Can you trust the test?',
    hint: 'Check known answers and calibrate the benchmark before launching.',
  },
  {
    label: 'Launch',
    question: 'Ready to run the evaluation?',
    hint: 'Review the tasks and estimated cost. The run starts only after you confirm.',
  },
  {
    label: 'Results',
    question: 'How did your agent perform?',
    hint: 'Review your outcome, checks and any gaps in the evidence.',
  },
].map((item, i) => ({ ...item, step: i + 1 }));

export function StudyStepRail({ study, activeStep, busy, onSelectStep }: StudyStepRailProps) {
  const isCardLocked = study.status !== 'draft' && Boolean(study.value_card_digest);
  const isStudyLocked = isStudyStatusSealed(study.status) && Boolean(study.study_lock_digest);

  const current = STUDIO_STEPS[activeStep - 1] ?? STUDIO_STEPS[0];
  return (
    <section className="space-y-3" data-testid="study-step-rail">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xs font-semibold text-muted-foreground">
          Step {activeStep} of {STUDIO_STEPS.length}
        </span>
        <div className="h-1.5 min-w-16 flex-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
          <div
            className="h-full rounded-full bg-brand"
            style={{ width: `${(activeStep / STUDIO_STEPS.length) * 100}%` }}
          />
        </div>
        {activeStep > 1 && (
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => onSelectStep(activeStep - 1)}>
            Back
          </Button>
        )}
        {activeStep < 9 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => onSelectStep(activeStep + 1)}
          >
            {activeStep === 7 ? 'View trust checks' : activeStep === 8 ? 'View launch' : 'Next'}
          </Button>
        )}
        {activeStep === 9 && (
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onSelectStep(10)}>
            View results
          </Button>
        )}
      </div>
      <div aria-live="polite">
        <h2 className="text-xl font-semibold">{current.question}</h2>
        <p className="text-sm text-muted-foreground">{current.hint}</p>
      </div>
      <details>
        <summary className="cursor-pointer text-sm text-link">All steps and lock details</summary>
        <div className="mt-2 space-y-3 rounded-lg border border-border bg-card p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-muted-foreground">Two-stage pre-registration digests</span>
              <Badge
                variant="outline"
                data-testid="badge-value-card-digest"
                title={study.value_card_digest ?? 'Value Card not yet locked (Step 3)'}
                className="inline-flex items-center gap-1.5 font-mono text-xs"
              >
                <Lock className="size-3 shrink-0" aria-hidden="true" />
                <span>
                  value_card_digest:{' '}
                  {isCardLocked && study.value_card_digest ? study.value_card_digest.slice(0, 12) : 'Unlocked'}
                </span>
              </Badge>
              <Badge
                variant="outline"
                data-testid="badge-study-lock-digest"
                title={study.study_lock_digest ?? 'Study Lock not yet sealed (Step 7)'}
                className="inline-flex items-center gap-1.5 font-mono text-xs"
              >
                <ShieldCheck className="size-3 shrink-0" aria-hidden="true" />
                <span>
                  study_lock_digest:{' '}
                  {isStudyLocked && study.study_lock_digest ? study.study_lock_digest.slice(0, 12) : 'Unsealed'}
                </span>
              </Badge>
            </div>
            <span className="text-xs text-muted-foreground">
              Rev {study.revision_num} &middot; status:{' '}
              <span className="font-mono text-foreground">{study.status}</span>
            </span>
          </div>

          <nav aria-label="Value Study Studio steps" className="flex flex-wrap gap-1.5">
            {STUDIO_STEPS.map((item) => {
              const isActive = activeStep === item.step;
              const isLockedStep = (item.step === 3 && isCardLocked) || (item.step === 7 && isStudyLocked);
              const isComplete =
                (item.step === 1 && (study.subject.example_ids.length > 0 || Boolean(study.subject.subject_ref))) ||
                (item.step === 2 && Boolean(study.purpose_brief)) ||
                (item.step === 3 && isCardLocked) ||
                (item.step === 4 && Boolean(study.metrics && study.metrics.length > 0)) ||
                (item.step === 5 && Boolean(study.claims_matrix && study.claims_matrix.rows.length > 0)) ||
                (item.step === 6 && Boolean(study.environment)) ||
                (item.step === 7 && isStudyLocked) ||
                (item.step === 8 &&
                  (study.status === 'calibrated' || study.status === 'running' || study.status === 'completed')) ||
                (item.step === 10 && study.status === 'completed');

              return (
                <Button
                  key={item.step}
                  type="button"
                  variant={isActive ? 'default' : 'outline'}
                  size="sm"
                  data-testid={`studio-step-btn-${item.step}`}
                  disabled={busy}
                  aria-current={isActive ? 'step' : undefined}
                  onClick={(event) => {
                    event.currentTarget?.closest?.('details')?.removeAttribute('open');
                    onSelectStep(item.step);
                  }}
                  className="h-8 gap-1.5 text-xs"
                >
                  {isLockedStep ? (
                    <Lock className="size-3 shrink-0" aria-hidden="true" />
                  ) : isComplete ? (
                    <Check className="size-3 shrink-0" aria-hidden="true" />
                  ) : null}
                  <span>
                    {item.step}. {item.label}
                  </span>
                </Button>
              );
            })}
          </nav>
        </div>
      </details>
    </section>
  );
}
