import { useState } from 'react';
import { Alert, AlertDescription, AlertTitle, Badge, Button, Label } from '@databricks/appkit-ui/react';
import { ArrowRight, Copy, Play } from 'lucide-react';
import { computeStudySetupStatus, validateReuseStudyIdClient, type StudyReuseFrom } from '@/lib/studies';
import type { StudyCalibrationReceipt, StudySpecRevision } from '../../../../shared/study-types';

export interface ReusedStudyNotice {
  studyId: string;
  sourceStudyId: string;
  sourceRevision: number;
}

export interface StudyGuideProps {
  studies: StudySpecRevision[];
  activeStudy: StudySpecRevision | null;
  calibrations?: ReadonlyArray<StudyCalibrationReceipt> | null;
  hasUnsavedEdits?: boolean;
  canEdit: boolean;
  busy: boolean;
  activeStep?: number;
  reusedNotice?: ReusedStudyNotice | null;
  onDismissReusedNotice?: () => void;
  onSelectStep?: (step: number) => void;
  onResumeStudy: (study: StudySpecRevision) => void;
  onReuseStudy: (newStudyId: string, source: StudyReuseFrom, attempts?: 1 | 2) => Promise<boolean>;
}

export function StudyGuide({
  studies,
  activeStudy,
  calibrations,
  hasUnsavedEdits = false,
  activeStep,
  canEdit,
  busy,
  reusedNotice,
  onDismissReusedNotice,
  onSelectStep,
  onResumeStudy,
  onReuseStudy,
}: StudyGuideProps) {
  const studyKey = activeStudy?.study_id ?? '__new__';
  const [reuseState, setReuseState] = useState<{
    forKey: string;
    source: StudySpecRevision | null;
    newId: string;
  }>({ forKey: '', source: null, newId: '' });
  const reuseSource = reuseState.forKey === studyKey ? reuseState.source : null;
  const reuseNewId = reuseState.forKey === studyKey ? reuseState.newId : '';
  const [shortCopy, setShortCopy] = useState(false);
  const canShorten = Boolean(
    reuseSource?.claims_matrix?.suite_name?.startsWith('envs/') &&
      reuseSource?.arms_plan &&
      reuseSource.arms_plan.attempts > 2 &&
      !reuseSource.arms_plan.arms.some((arm) => arm.reader_pair) &&
      reuseSource.value_card?.claims.every((c) => c.estimand === 'fixed_suite')
  );

  const [pendingResumeConfirm, setPendingResumeConfirm] = useState<{
    forKey: string;
    target: StudySpecRevision;
  } | null>(null);
  const activeResumeConfirm =
    pendingResumeConfirm && pendingResumeConfirm.forKey === studyKey ? pendingResumeConfirm.target : null;

  const setupStatus = computeStudySetupStatus(activeStudy, calibrations);
  const reuseValidation = reuseSource
    ? validateReuseStudyIdClient(reuseNewId, reuseSource.study_id)
    : { ok: false, errors: [] };

  const handleResumeClick = (target: StudySpecRevision) => {
    const switchingStudies = Boolean(activeStudy && target.study_id !== activeStudy.study_id);
    if (switchingStudies && hasUnsavedEdits) {
      setPendingResumeConfirm({ forKey: studyKey, target });
      return;
    }
    setPendingResumeConfirm(null);
    onResumeStudy(target);
  };

  const handleConfirmReuse = async () => {
    if (!reuseSource || !reuseValidation.ok) return;
    const from = {
      study_id: reuseSource.study_id,
      revision_num: reuseSource.revision_num,
    };
    const ok =
      canShorten && shortCopy
        ? await onReuseStudy(reuseNewId.trim(), from, 2)
        : await onReuseStudy(reuseNewId.trim(), from);
    if (ok) {
      setReuseState({ forKey: studyKey, source: null, newId: '' });
    }
  };

  return (
    <div data-testid="study-guide" className="space-y-3">
      {reusedNotice && (
        <Alert data-testid="study-reuse-review-notice">
          <AlertTitle>Review pins and paths for the new release</AlertTitle>
          <AlertDescription className="space-y-2 text-xs">
            <div>
              Created fresh unsealed draft <span className="font-mono">{reusedNotice.studyId}</span> (rev 1) by reusing{' '}
              <span className="font-mono">{reusedNotice.sourceStudyId}</span> (rev {reusedNotice.sourceRevision}). No
              locks, proof, session, prior calibration receipts, or result links were inherited.
            </div>
            <div>
              Before saving or sealing, review every pin and path for the new release: Step 1 subject ref &amp; SDK
              wheel SHA-256, Step 5 suite path, Step 6 environment pins &amp; volume paths, and Step 7 arm models &amp;
              overlays.
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {onSelectStep && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="reuse-jump-step1-btn"
                    onClick={() => onSelectStep(1)}
                  >
                    Review Step 1 Pins
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="reuse-jump-step6-btn"
                    onClick={() => onSelectStep(6)}
                  >
                    Review Step 6 Paths
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="reuse-jump-step7-btn"
                    onClick={() => onSelectStep(7)}
                  >
                    Review Step 7 Arms
                  </Button>
                </>
              )}
              {onDismissReusedNotice && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="reuse-dismiss-notice-btn"
                  onClick={onDismissReusedNotice}
                >
                  Dismiss notice
                </Button>
              )}
            </div>
          </AlertDescription>
        </Alert>
      )}

      {studies.length > 0 && (
        <details className="group rounded-lg border border-border bg-card p-3" data-testid="study-guide-saved-studies">
          <summary className="cursor-pointer text-sm">
            <span className="font-medium">Saved studies ({studies.length})</span>
            {activeStudy && (
              <span className="ml-3 break-all text-xs text-muted-foreground" data-testid="study-guide-active-badge">
                {activeStudy.study_id} · rev {activeStudy.revision_num} · {activeStudy.status}
              </span>
            )}
          </summary>
          <div className="mt-3 space-y-3">
            {activeStudy && onSelectStep && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 text-sm"
                data-testid="study-guide-next-action"
              >
                <span>{setupStatus.nextActionTitle}</span>
                {activeStep !== setupStatus.nextStep && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="study-guide-jump-next-btn"
                    disabled={busy}
                    onClick={() => onSelectStep(setupStatus.nextStep)}
                  >
                    Go to Step {setupStatus.nextStep} <ArrowRight className="size-4" aria-hidden="true" />
                  </Button>
                )}
              </div>
            )}
            <div className="space-y-2">
              {studies.map((s) => {
                const isCurrent = activeStudy?.study_id === s.study_id;
                return (
                  <div
                    key={s.study_id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-xs"
                    data-testid={`guide-saved-study-${s.study_id}`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-medium text-foreground">{s.study_id}</span>
                      <Badge variant={isCurrent ? 'secondary' : 'outline'}>
                        rev {s.revision_num} · {s.status}
                      </Badge>
                      <span className="text-muted-foreground">Step {s.current_step}/10</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid={`guide-resume-study-${s.study_id}`}
                        disabled={busy}
                        onClick={() => handleResumeClick(s)}
                      >
                        <Play className="mr-1 size-3" aria-hidden="true" />
                        Resume
                      </Button>
                      {canEdit && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          data-testid={`guide-reuse-open-${s.study_id}`}
                          disabled={busy}
                          onClick={() => {
                            setReuseState({ forKey: studyKey, source: s, newId: '' });
                            setShortCopy(false);
                          }}
                        >
                          <Copy className="mr-1 size-3" aria-hidden="true" />
                          Reuse setup
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {activeResumeConfirm && (
              <Alert variant="destructive" data-testid="study-resume-discard-confirm">
                <AlertTitle>Unsaved edits on {activeStudy?.study_id}</AlertTitle>
                <AlertDescription className="space-y-2 text-xs">
                  <div>
                    Switching to <span className="font-mono">{activeResumeConfirm.study_id}</span> will discard your
                    unsaved editor drafts on <span className="font-mono">{activeStudy?.study_id}</span>.
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      data-testid="study-resume-confirm-discard-btn"
                      disabled={busy}
                      onClick={() => {
                        const target = activeResumeConfirm;
                        setPendingResumeConfirm(null);
                        onResumeStudy(target);
                      }}
                    >
                      Discard unsaved edits &amp; Resume
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="study-resume-cancel-discard-btn"
                      disabled={busy}
                      onClick={() => setPendingResumeConfirm(null)}
                    >
                      Keep editing
                    </Button>
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {reuseSource && canEdit && (
              <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3" data-testid="guide-reuse-form">
                <div className="text-xs font-medium text-foreground">
                  Reuse setup from <span className="font-mono">{reuseSource.study_id}</span> (rev{' '}
                  {reuseSource.revision_num})
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Creates a fresh, unsealed draft copying saved subject, brief, value card, metrics, matrix,
                  environment, and arms. Locks, proof, session, prior calibration, and result links are cleared. Review
                  pins and paths for the new release before saving or sealing.
                </p>
                {canShorten && (
                  <label className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={shortCopy}
                      onChange={(e) => setShortCopy(e.target.checked)}
                    />
                    Use two attempts per setup in the new draft. Keep the questions and checks. You can choose a first
                    readout when locking the plan.
                  </label>
                )}
                {!reuseValidation.ok && reuseNewId.trim() !== '' && (
                  <Alert variant="destructive" data-testid="guide-reuse-errors">
                    <AlertTitle>Invalid new study ID</AlertTitle>
                    <AlertDescription>
                      <ul className="list-disc pl-4 text-xs">
                        {reuseValidation.errors.map((err) => (
                          <li key={err}>{err}</li>
                        ))}
                      </ul>
                    </AlertDescription>
                  </Alert>
                )}
                <div className="flex flex-wrap items-end gap-2">
                  <div className="flex-1 min-w-[220px] space-y-1">
                    <Label htmlFor="guide-reuse-new-id">New Study ID</Label>
                    <input
                      id="guide-reuse-new-id"
                      data-testid="guide-reuse-new-id"
                      type="text"
                      disabled={busy}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={reuseNewId}
                      onChange={(e) => setReuseState({ forKey: studyKey, source: reuseSource, newId: e.target.value })}
                      placeholder={`${reuseSource.study_id}-next`}
                    />
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    data-testid="guide-reuse-submit-btn"
                    disabled={busy || !reuseValidation.ok}
                    onClick={() => void handleConfirmReuse()}
                  >
                    Create Reusable Draft
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="guide-reuse-cancel-btn"
                    disabled={busy}
                    onClick={() => {
                      setReuseState({ forKey: studyKey, source: null, newId: '' });
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            )}
          </div>
        </details>
      )}
    </div>
  );
}
