import { useState } from 'react';
import { Link, useInRouterContext } from 'react-router';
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
import { ArrowRight, CheckCircle2, Copy, ExternalLink, MessageSquare, Play } from 'lucide-react';
import {
  buildGuidedInterviewPrompt,
  buildStudyBenchmarkTasksHref,
  computeStudySetupStatus,
  validateReuseStudyIdClient,
  type StudyReuseFrom,
} from '@/lib/studies';
import { useStudyProposalHandoff } from '@/lib/study-proposal-handoff';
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
  pendingStudyId?: string;
  reusedNotice?: ReusedStudyNotice | null;
  onDismissReusedNotice?: () => void;
  onSelectStep?: (step: number) => void;
  onResumeStudy: (study: StudySpecRevision) => void;
  onReuseStudy: (newStudyId: string, source: StudyReuseFrom) => Promise<boolean>;
}

interface GuideDraftInputs {
  intendedOutcome: string;
  versions: string;
  artifactOrExamples: string;
}

const EMPTY_GUIDE_INPUTS: GuideDraftInputs = {
  intendedOutcome: '',
  versions: '',
  artifactOrExamples: '',
};

export function StudyGuide({
  studies,
  activeStudy,
  calibrations,
  hasUnsavedEdits = false,
  canEdit,
  busy,
  pendingStudyId,
  reusedNotice,
  onDismissReusedNotice,
  onSelectStep,
  onResumeStudy,
  onReuseStudy,
}: StudyGuideProps) {
  const handoff = useStudyProposalHandoff();
  const inRouter = useInRouterContext();

  const studyKey = activeStudy?.study_id ?? '__new__';
  const [inputsByStudy, setInputsByStudy] = useState<Record<string, GuideDraftInputs>>({});
  const currentInputs = inputsByStudy[studyKey] ?? EMPTY_GUIDE_INPUTS;
  const { intendedOutcome, versions, artifactOrExamples } = currentInputs;

  const updateCurrentInput = (patch: Partial<GuideDraftInputs>) => {
    setInputsByStudy((prev) => ({
      ...prev,
      [studyKey]: { ...(prev[studyKey] ?? EMPTY_GUIDE_INPUTS), ...patch },
    }));
  };

  const [reuseState, setReuseState] = useState<{
    forKey: string;
    source: StudySpecRevision | null;
    newId: string;
  }>({ forKey: '', source: null, newId: '' });
  const reuseSource = reuseState.forKey === studyKey ? reuseState.source : null;
  const reuseNewId = reuseState.forKey === studyKey ? reuseState.newId : '';

  const [pendingResumeConfirm, setPendingResumeConfirm] = useState<{
    forKey: string;
    target: StudySpecRevision;
  } | null>(null);
  const activeResumeConfirm =
    pendingResumeConfirm && pendingResumeConfirm.forKey === studyKey ? pendingResumeConfirm.target : null;

  const setupStatus = computeStudySetupStatus(activeStudy, calibrations);
  const benchmarkLink = buildStudyBenchmarkTasksHref(activeStudy);
  const interviewMode: 'start' | 'resume' =
    activeStudy && (activeStudy.current_step > 1 || Boolean(activeStudy.purpose_brief?.summary?.trim()))
      ? 'resume'
      : 'start';

  const reuseValidation = reuseSource
    ? validateReuseStudyIdClient(reuseNewId, reuseSource.study_id)
    : { ok: false, errors: [] };

  const handleOpenGuidedInterview = (targetStudy: StudySpecRevision | null, mode: 'start' | 'resume') => {
    if (!handoff) return;
    const prompt = buildGuidedInterviewPrompt({
      study: targetStudy,
      intendedOutcome,
      versions,
      artifactOrExamples,
      pendingStudyId,
      mode,
    });
    handoff.openInterviewPrompt(prompt);
  };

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
    const ok = await onReuseStudy(reuseNewId.trim(), {
      study_id: reuseSource.study_id,
      revision_num: reuseSource.revision_num,
    });
    if (ok) {
      setReuseState({ forKey: studyKey, source: null, newId: '' });
    }
  };

  const linkClassName =
    'inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted';

  return (
    <Card data-testid="study-guide">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">Study Setup Guide</CardTitle>
            <CardDescription>
              State your outcome, versions, and artifacts to prefill the guided interview, resume a saved study, or
              reuse a setup for a new release.
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {activeStudy && (
              <Badge variant="outline" data-testid="study-guide-active-badge">
                {activeStudy.study_id} · rev {activeStudy.revision_num} · {activeStudy.status}
              </Badge>
            )}
            <Badge variant="secondary" data-testid="study-guide-progress-badge">
              {setupStatus.completedCount}/{setupStatus.totalCount} milestones
            </Badge>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {reusedNotice && (
          <Alert data-testid="study-reuse-review-notice">
            <AlertTitle>Review pins and paths for the new release</AlertTitle>
            <AlertDescription className="space-y-2 text-xs">
              <div>
                Created fresh unsealed draft <span className="font-mono">{reusedNotice.studyId}</span> (rev 1) by
                reusing <span className="font-mono">{reusedNotice.sourceStudyId}</span> (rev{' '}
                {reusedNotice.sourceRevision}). No locks, proof, session, prior calibration receipts, or result links
                were inherited.
              </div>
              <div>
                Before saving or sealing, review every pin and path for the new release: Step 1 subject ref &amp; SDK
                wheel SHA-256, Step 5 suite path, Step 6 environment pins &amp; volume paths, and Step 7 arm models
                &amp; overlays.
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

        {/* Setup status + concise next-action help + Benchmarks task handoff link */}
        <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3" data-testid="study-guide-status">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5" data-testid="study-guide-next-action">
              <div className="text-xs font-medium text-foreground">Next action: {setupStatus.nextActionTitle}</div>
              <div className="text-xs text-muted-foreground">{setupStatus.nextActionDetail}</div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {activeStudy && onSelectStep && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="study-guide-jump-next-btn"
                  disabled={busy}
                  onClick={() => onSelectStep(setupStatus.nextStep)}
                >
                  <ArrowRight className="mr-1.5 size-3.5" aria-hidden="true" />
                  Go to Step {setupStatus.nextStep}
                </Button>
              )}
              {inRouter ? (
                <Link to={benchmarkLink.href} className={linkClassName} data-testid="study-guide-benchmarks-link">
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                  {benchmarkLink.hasSavedMatrix ? 'Build tasks from saved matrix' : 'Open benchmark task intake'}
                </Link>
              ) : (
                <a href={benchmarkLink.href} className={linkClassName} data-testid="study-guide-benchmarks-link">
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                  {benchmarkLink.hasSavedMatrix ? 'Build tasks from saved matrix' : 'Open benchmark task intake'}
                </a>
              )}
            </div>
          </div>

          <div className="flex flex-wrap gap-1.5 pt-1">
            {setupStatus.stages.map((stage) => (
              <Badge
                key={stage.id}
                variant={stage.done ? 'secondary' : 'outline'}
                className="text-[11px]"
                data-testid={`study-guide-stage-${stage.id}`}
              >
                {stage.done && <CheckCircle2 className="mr-1 size-3" aria-hidden="true" />}
                {stage.label}
              </Badge>
            ))}
          </div>
        </div>

        {/* Guided interview start / resume (prefill only, no auto-send, no URL leakage) */}
        <div className="space-y-3 rounded-md border border-border p-3" data-testid="study-guide-interview">
          <div className="text-xs font-medium text-foreground">
            Guided interview — prefill assistant without auto-sending
          </div>
          <div className="grid gap-3 md:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="guide-intended-outcome">Intended outcome</Label>
              <input
                id="guide-intended-outcome"
                data-testid="guide-intended-outcome"
                type="text"
                disabled={busy}
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                value={intendedOutcome}
                onChange={(e) => updateCurrentInput({ intendedOutcome: e.target.value })}
                placeholder="e.g., Verify v3 SDK improves SQL migrations with zero regressions"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="guide-versions">Versions to compare</Label>
              <input
                id="guide-versions"
                data-testid="guide-versions"
                type="text"
                disabled={busy}
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                value={versions}
                onChange={(e) => updateCurrentInput({ versions: e.target.value })}
                placeholder="e.g., current (sdk==2.4.0) vs candidate (sdk==3.0.0)"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="guide-artifacts">Repo, wheel, skill, or existing examples</Label>
              <input
                id="guide-artifacts"
                data-testid="guide-artifacts"
                type="text"
                disabled={busy}
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                value={artifactOrExamples}
                onChange={(e) => updateCurrentInput({ artifactOrExamples: e.target.value })}
                placeholder="e.g., skills/sql-migration/v3, wheelhouse, ex-001"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] text-muted-foreground">
              Opens the assistant drawer with your context prefilled (no auto-send). Explicit Save, Prove, and Launch
              stay human actions.
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="guide-start-interview-btn"
              disabled={busy || !handoff}
              onClick={() => handleOpenGuidedInterview(activeStudy, interviewMode)}
            >
              <MessageSquare className="mr-1.5 size-3.5" aria-hidden="true" />
              {interviewMode === 'resume' ? 'Resume guided interview' : 'Start guided interview'}
            </Button>
          </div>
        </div>

        {/* Saved studies: Resume & Reuse setup */}
        {studies.length > 0 && (
          <div className="space-y-2 rounded-md border border-border p-3" data-testid="study-guide-saved-studies">
            <div className="text-xs font-medium text-foreground">Saved studies — resume or reuse setup</div>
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
        )}
      </CardContent>
    </Card>
  );
}
