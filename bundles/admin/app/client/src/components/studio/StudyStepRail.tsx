import { Badge, Button } from '@databricks/appkit-ui/react';
import { Check, Lock, ShieldCheck } from 'lucide-react';
import { isStudyStatusSealed } from '@/lib/studies';
import type { StudySpecRevision } from '../../../../shared/study-types';

export interface StudyStepRailProps {
  study: StudySpecRevision;
  activeStep: number;
  onSelectStep: (step: number) => void;
}

const STUDIO_STEPS: ReadonlyArray<{ step: number; label: string; phaseNote?: string }> = [
  { step: 1, label: '1. Subject & Intake' },
  { step: 2, label: '2. Purpose Brief' },
  { step: 3, label: '3. Value Card (Lock 1)' },
  { step: 4, label: '4. Metric Catalog' },
  { step: 5, label: '5. Claims Matrix' },
  { step: 6, label: '6. Environment & BYO Runtime' },
  { step: 7, label: '7. Arms & Study Lock (Lock 2)' },
  { step: 8, label: '8. Trust Check' },
  { step: 9, label: '9. Launch' },
  { step: 10, label: '10. Four-Layer Readout' },
];

export function StudyStepRail({ study, activeStep, onSelectStep }: StudyStepRailProps) {
  const isCardLocked = study.status !== 'draft' && Boolean(study.value_card_digest);
  const isStudyLocked = isStudyStatusSealed(study.status) && Boolean(study.study_lock_digest);

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="study-step-rail">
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
          Rev {study.revision_num} &middot; status: <span className="font-mono text-foreground">{study.status}</span>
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
              onClick={() => onSelectStep(item.step)}
              className="h-8 gap-1.5 text-xs"
            >
              {isLockedStep ? (
                <Lock className="size-3 shrink-0" aria-hidden="true" />
              ) : isComplete ? (
                <Check className="size-3 shrink-0" aria-hidden="true" />
              ) : null}
              <span>{item.label}</span>
            </Button>
          );
        })}
      </nav>
    </div>
  );
}
