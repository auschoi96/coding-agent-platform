import { type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Label,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { useInRouterContext, useSearchParams } from 'react-router';
import { Lock, Plus, RefreshCw, ShieldCheck } from 'lucide-react';
import { BenchmarkTaskUploadPanel } from '@/components/BenchmarkTaskUploadPanel';
import { AUTH_FAILURE_EVENT, KitContext, useJson } from '@/lib/kit';
import { changesReusedWork, reusedSuite, reviewedTaskDigest } from '../../../../shared/installed-study';
import type { BenchmarkSuitesResponse } from '../../../../shared/benchmark-types';
import { ChatSetup, setupSuiteUrl } from '@/lib/studio-setup';
import { resolveEvalsHubView } from '@/lib/navigation';
import {
  StudyApiError,
  createStudy,
  getStudy,
  isStudyStatusSealed,
  listStudies,
  lockStudyCard,
  sanitizeArmsPlanForServer,
  saveStudyRevision,
  sealStudyLock,
  stageByoStudyConfig,
  validateStep1Client,
  validateStep2Client,
  validateStep3ValueCardClient,
  validateStep4MetricsClient,
  validateStep5ClaimsMatrixClient,
  validateStep6EnvironmentClient,
  validateStep7ArmsPlanClient,
  type StudyReuseFrom,
  type StudyServerError,
} from '@/lib/studies';
import {
  STUDY_BYO_PIN_STRATEGIES,
  STUDY_BYO_RUNTIME_KINDS,
  STUDY_SUBJECT_KINDS,
  buildCanonicalByoStudyArmsPlan,
  canonicalJsonStringify,
  isBaselineCard,
  type StudyArmsPlan,
  type StudyByoConfigStageResult,
  type StudyByoPinStrategy,
  type StudyByoRuntimeIntake,
  type StudyByoRuntimeKind,
  type StudyByoRuntimePin,
  type StudyCalibrationReceipt,
  type StudyClaimsMatrix,
  type StudyIntakeProposal,
  type StudyEnvironmentSpec,
  type StudyMetricTemplateSpec,
  type StudyPurposeBrief,
  type StudySpecRevision,
  type StudyStepProposal,
  type StudySubjectInput,
  type StudySubjectKind,
  type StudyValueCard,
} from '../../../../shared/study-types';
import { useStudyProposalReview } from '@/lib/use-study-proposal-review';
import {
  getNextUnansweredInterviewQuestion,
  isStepDraftDirty,
  validateProposalAgainstOpenDraft,
  type StudyEditorDrafts,
} from '@/lib/study-step-proposal';
import { StudyGuide, type ReusedStudyNotice } from './StudyGuide';
import { StudyProposalReviewBanner } from './StudyProposalReviewBanner';
import { ClaimsMatrixView } from './ClaimsMatrixView';
import { MetricCatalogBuilder } from './MetricCatalogBuilder';
import { Step7ArmsEditor } from './Step7ArmsEditor';
import { Step9LaunchPanel } from './Step9LaunchPanel';
import { FirstReadout } from './FirstReadout';
import { StudyReadoutPanel } from './StudyReadoutPanel';
import type { StudyReadoutLoadState } from './StudyReadoutView';
import { incompleteLaunch, useStudySubmission } from '@/lib/study-submission';
import { GuidedSetup } from './GuidedSetup';
import { SavedDraftActions, SavedReadiness } from './SavedReadiness';
import { ReaderAccess } from './ReaderAccess';
import { protectedQuestions } from '../../../../shared/study-types';
import { assessStudioReadiness, studioExecution, type StudioReadiness } from '../../../../shared/studio-readiness';
import { codexDefaults } from '../../../../shared/studio-provision';
import { criteriaRevision } from '@/lib/studio-criteria';
import { AgentSetup } from './AgentSetup';
import { SuiteLibrary, SelectedSuite } from './SuiteLibrary';
import type { ReviewedSuite } from '../../../../shared/studio-suites';
import { StudioActivity } from './StudioActivity';
import { studioText } from '@/lib/studio-language';
import { prepareMissingTests, StudioDestinationConflictError, type AcceptedOperation } from '@/lib/studio-operations';
import { StudioInterview } from './StudioInterview';
import { CriteriaSummary } from './StudioProposalSummary';
import { BusinessOutcome } from './BusinessOutcome';
import { useStudyProposalHandoff } from '@/lib/study-proposal-handoff';
import { StudioExamples, StudioTasks } from './StudioBenchmarks';
import { StudyStepRail } from './StudyStepRail';
import { TrustCheckController } from './TrustCheckController';
import type { TrustCheckLoadState } from './TrustCheckPanel';
import { ValueCardEditor } from './ValueCardEditor';

export type StudyStudioInitialState =
  | { kind: 'loading' }
  | { kind: 'error'; error: string; nextAction?: string }
  | {
      kind: 'ready';
      studies: StudySpecRevision[];
      canEdit: boolean;
      activeStudyId: string | null;
      activeStep?: number;
      calibrations?: StudyCalibrationReceipt[];
      serverError?: StudyServerError | null;
    };

export interface StudyStudioProps {
  startInterview?: boolean;
  startPrompt?: string;
  openStudy?: { id: string; revision?: number; results: boolean };
  onNavigationRiskChange?: (risk: boolean) => void;
  initialState?: StudyStudioInitialState;
  readoutLoadState?: StudyReadoutLoadState;
}

const SUBJECT_LABELS: Record<StudySubjectKind, string> = {
  workflow: 'Workflow or multiple changes',
  skill: 'Skill',
  workspace_git_folder: 'Workspace Git folder',
  uc_volume_artifact: 'File in a volume',
  mcp_server: 'MCP server',
  pr_bundle: 'Pull request',
  sessions_only: 'Session examples only',
  byo_agent_runtime: 'Custom agent or SDK',
};

const DEFAULT_VALUE_CARD: StudyValueCard = {
  claims: [
    {
      claim_id: 'C1',
      claim_text: '',
      estimand: 'fixed_suite',
      pre_registered_claim: 'baseline',
      ground_truth_source: 'independent_test_suite',
      ground_truth_ref: '',
      falsifier_rule: '',
      sequence_order: 1,
    },
  ],
  non_productivity_caveat: 'Results cover the tested work and recorded checks only.',
  planned_attempts: 2,
};

function initialCard(study: StudySpecRevision | null): StudyValueCard {
  if (study?.value_card) return study.value_card;
  if (!study?.subject.byo_runtime) return DEFAULT_VALUE_CARD;
  return {
    ...DEFAULT_VALUE_CARD,
    claims: DEFAULT_VALUE_CARD.claims.map((c) => ({ ...c, pre_registered_claim: 'better' })),
  };
}

function initialBrief(study: StudySpecRevision | null): StudyPurposeBrief {
  if (study?.purpose_brief) return study.purpose_brief;
  const subject = study?.subject;
  const example = subject?.example_ids[0];
  return {
    summary: '',
    citations: [
      example
        ? { source: 'benchmark_examples', ref: example }
        : subject?.subject_kind === 'workflow'
          ? { source: 'benchmark_examples', ref: '' }
          : { source: subject?.subject_kind ?? 'artifact', ref: subject?.subject_ref ?? '' },
    ],
    pillars: [{ id: 'P1', title: '', description: '' }],
    out_of_scope: [],
  };
}

const DEFAULT_MATRIX: StudyClaimsMatrix = {
  suite_name: '',
  rows: [],
};

const DEFAULT_ARMS_PLAN: StudyArmsPlan = {
  job_key: 'cap_harbor_regression',
  attempts: 2,
  n_concurrent: 2,
  arms: [],
};

type Published = StudioReadiness['inventory']['published'];

function initialPlan(study: StudySpecRevision | null, published?: Published): StudyArmsPlan {
  const saved = study?.arms_plan;
  const baseline = isBaselineCard(study?.value_card);
  if (saved && (isStudyStatusSealed(study.status) || Boolean(saved.baseline_only) === baseline)) return saved;
  // A reused setup may be relocked for a different purpose. Never copy a
  // comparison into a baseline run or turn an empty plan into a comparison.
  const job =
    saved?.job_key ??
    (study && studioExecution(study).harness === 'codex' ? 'cap_harbor_codex' : DEFAULT_ARMS_PLAN.job_key);
  return {
    ...DEFAULT_ARMS_PLAN,
    job_key: job,
    ...(baseline && { baseline_only: true, n_concurrent: saved?.n_concurrent ?? DEFAULT_ARMS_PLAN.n_concurrent }),
    attempts: study?.value_card?.planned_attempts ?? DEFAULT_ARMS_PLAN.attempts,
    ...(!saved && job === 'cap_harbor_codex' && codexDefaults(published)),
    ...(saved?.shipped_components === 'none' && { shipped_components: 'none' }),
    ...(saved?.current_model && { current_model: saved.current_model }),
    ...(saved?.reasoning_effort ? { reasoning_effort: saved.reasoning_effort } : {}),
  };
}

// The revision-keyed readiness panel already checks the published settings. Keep its
// current snapshot available for the task review without remounting the conversation.
function TaskDefaults({ published, onChange }: { published?: Published; onChange: (p?: Published) => void }) {
  useLayoutEffect(() => {
    onChange(published);
    return () => onChange(undefined);
  }, [published, onChange]);
  return null;
}

const DEFAULT_ENVIRONMENT: StudyEnvironmentSpec = {
  mode: 'default_ubuntu',
  allowed_cli_executables: [],
};

const DEFAULT_BYO_INTAKE: StudyByoRuntimeIntake = {
  runtime_kind: 'python_sdk',
  sdk_package: '',
  sdk_wheel_sha256: '',
  agent_dir_ref: '',
  driver_argv_json: '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
  env_allowlist: [],
};

function toServerError(e: unknown): StudyServerError {
  if (e instanceof StudyApiError) {
    return { error: e.message, nextAction: e.nextAction };
  }
  return {
    error: e instanceof Error ? e.message : String(e),
    nextAction: 'Verify Phase 0 Study Studio tables are deployed and retry.',
  };
}

function ManualStudyLock({
  study,
  valid,
  busy,
  onSeal,
}: {
  study: StudySpecRevision;
  valid: boolean;
  busy: boolean;
  onSeal: (digest: string, mode?: 'pilot') => void;
}) {
  const kit = useContext(KitContext);
  const listing = useJson<BenchmarkSuitesResponse>(valid ? setupSuiteUrl(study, kit?.target) : null, 120_000);
  const digest = !listing.error && !listing.loading && reviewedTaskDigest(study.claims_matrix, listing.data);
  return (
    <>
      {valid &&
        (listing.loading ? (
          <span role="status">Checking the installed benchmark…</span>
        ) : digest ? (
          <span className="text-xs text-muted-foreground">Verified test version · {digest.slice(0, 12)}</span>
        ) : (
          <span role="status" className="text-sm">
            Check that every listed case is installed with matching proof.{' '}
            <Button size="sm" variant="outline" disabled={busy} onClick={listing.reload}>
              Check again
            </Button>
          </span>
        ))}
      {valid && digest && study.arms_plan && (
        <FirstReadout study={study} plan={study.arms_plan} disabled={busy} onSelect={() => onSeal(digest, 'pilot')} />
      )}
      <Button
        type="button"
        size="sm"
        data-testid="seal-study-lock-btn"
        disabled={!valid || busy || !digest}
        onClick={() => digest && onSeal(digest)}
      >
        <Lock className="mr-1.5 size-3.5" aria-hidden="true" />
        Seal Study Lock (Step 7)
      </Button>
    </>
  );
}

export function StudyStudio(props: StudyStudioProps) {
  return useInRouterContext() ? <RoutedStudio {...props} /> : <StudioContent {...props} />;
}

function RoutedStudio(props: StudyStudioProps) {
  const [params, setParams] = useSearchParams();
  // A first visit via Evals starts a conversation. Tab switches keep its state.
  const [openBlank] = useState(() => !params.has('view') && !params.has('study') && !params.has('studioStudy'));
  const [initialStudyId] = useState(() => params.get('studioStudy') ?? params.get('study'));
  const rememberStudy = useCallback(
    (id: string | null) => {
      if (resolveEvalsHubView(params) !== 'studio' || params.get('studioStudy') === id) return;
      const next = new URLSearchParams(params);
      if (id) next.set('studioStudy', id);
      else next.delete('studioStudy');
      setParams(next, { replace: true, preventScrollReset: true });
    },
    [params, setParams]
  );
  return (
    <StudioContent
      {...props}
      inStudio={resolveEvalsHubView(params) === 'studio'}
      openBlank={openBlank}
      initialStudyId={initialStudyId}
      rememberStudy={rememberStudy}
    />
  );
}

function resumeStep(study: StudySpecRevision) {
  if (study.current_step === 1 && study.subject.redaction_checked && !study.purpose_brief)
    return getNextUnansweredInterviewQuestion(study).step;
  // Locking a copied card can leave the cursor on checks that were already saved.
  if (study.current_step >= 2 && study.current_step <= 5 && !study.claims_matrix?.rows.length) {
    if (study.status === 'card_locked' && study.value_card_digest) return study.metrics?.length ? 5 : 4;
    if (study.status === 'draft' && study.purpose_brief && study.value_card && !study.value_card_digest) return 3;
  }
  return Math.min(10, Math.max(1, study.current_step));
}

// Only the configuration editor registers with the conversation. Keep its
// unsaved answers, but unmount preparation (including any accepted batch)
// when the chat is hidden by Manual setup or another Evals tab.
function SetupView({ visible, children }: { visible: boolean; children: ReactNode }) {
  const chat = useContext(ChatSetup);
  const [editing, setEditing] = useState(false);
  const register = chat?.register;
  const registerEditor = useCallback(
    (scope: string | null) => {
      setEditing(scope !== null);
      register?.(scope);
    },
    [register]
  );
  if (!visible && !editing) return null;
  return <ChatSetup.Provider value={chat && { ...chat, register: registerEditor }}>{children}</ChatSetup.Provider>;
}

function StudioContent({
  inStudio = true,
  initialState,
  readoutLoadState,
  startInterview,
  startPrompt,
  openStudy,
  initialStudyId,
  openBlank,
  rememberStudy,
  onNavigationRiskChange,
}: StudyStudioProps & {
  inStudio?: boolean;
  initialStudyId?: string | null;
  openBlank?: boolean;
  rememberStudy?: (id: string | null) => void;
}) {
  const [loadKind, setLoadKind] = useState<'loading' | 'error' | 'ready'>(initialState?.kind ?? 'loading');
  const [loadError, setLoadError] = useState<StudyServerError | null>(
    initialState?.kind === 'error' ? { error: initialState.error, nextAction: initialState.nextAction } : null
  );
  const [studies, setStudies] = useState<StudySpecRevision[]>(
    initialState?.kind === 'ready' ? initialState.studies : []
  );
  const [canEdit, setCanEdit] = useState<boolean>(initialState?.kind === 'ready' ? initialState.canEdit : false);
  const [activeStudyId, setActiveStudyId] = useState<string | null>(
    initialState?.kind === 'ready' ? initialState.activeStudyId : null
  );
  const [activeStep, setActiveStep] = useState<number>(
    initialState?.kind === 'ready' ? (initialState.activeStep ?? 1) : 1
  );
  const [serverError, setServerError] = useState<StudyServerError | null>(
    initialState?.kind === 'ready' ? (initialState.serverError ?? null) : null
  );
  const [saving, setBusy] = useState(false);
  const [lockingCreatedDraft, setLockingCreatedDraft] = useState<string | null>(null);
  const [trustLoadEntry, setTrustLoadEntry] = useState<{ key: string; state: TrustCheckLoadState }>({
    key: '',
    state: {
      kind: 'ready',
      calibrations: initialState?.kind === 'ready' ? (initialState.calibrations ?? []) : [],
    },
  });
  const calReqIdRef = useRef(0);
  const activeCalKeyRef = useRef('');

  // Create-study draft form state
  const kit = useContext(KitContext);
  const realCatalog = kit?.catalog?.trim() || '';
  const [creatingNew, setCreatingNew] = useState(false);
  const [mode, setMode] = useState<'chat' | 'manual' | 'review' | null>(null);
  const [measurement, setMeasurement] = useState<{ scope: string; runId: string } | null>(null);
  const [waitingForMeasurement, setWaitingForMeasurement] = useState(false);
  const [conversationKey, setConversationKey] = useState(0);
  const conversational = kit?.studioConversation === true;
  const [sidebar, setSidebar] = useState<'saved' | 'suites' | 'activity' | null>(null);
  const [chatDirty, setChatDirty] = useState(false);
  const [prefill, setPrefill] = useState('');
  const [selectedSuite, setSelectedSuite] = useState<ReviewedSuite>();
  function clearPrefill() {
    setPrefill('');
    setSelectedSuite(undefined);
  }
  const [published, setPublished] = useState<Published>();
  const approval = useRef<AbortController | null>(null);
  const [preparation, setPreparation] = useState<{
    key: string;
    starting?: boolean;
    operation?: AcceptedOperation;
    issue?: 'unconfirmed' | 'destinationConflict';
  }>();
  const handoff = useStudyProposalHandoff();
  const [handledStart, setHandledStart] = useState('');
  const [reusedNotice, setReusedNotice] = useState<ReusedStudyNotice | null>(null);
  const [newStudyId, setNewStudyId] = useState('');
  const [newSubjectKind, setNewSubjectKind] = useState<StudySubjectKind>('workflow');
  const [newSubjectRef, setNewSubjectRef] = useState('');
  const [newExampleIds, setNewExampleIds] = useState('');
  const [newByoRuntime, setNewByoRuntime] = useState<StudyByoRuntimeIntake>({ ...DEFAULT_BYO_INTAKE });
  const nextCitationKeyRef = useRef(1);
  const [citationRowKeys, setCitationRowKeys] = useState<string[]>(['cit-0']);

  const activeStudy = studies.find((s) => s.study_id === activeStudyId) ?? studies[0] ?? null;
  const trustSubmission = useStudySubmission(creatingNew ? null : activeStudy, 'trust').submission;
  const { submission: measurementSubmission, key: measurementScope } = useStudySubmission(
    creatingNew ? null : activeStudy,
    'measurement'
  );
  // Scope reader discovery to this caller and seal. Keep the readout and
  // activity trackers mounted even when new launches are unavailable.
  const [readerReview, setReaderReview] = useState<{ scope: string; hold: boolean }>();
  const onLaunchHold = useCallback(
    (hold: boolean) => setReaderReview({ scope: measurementScope, hold }),
    [measurementScope]
  );
  const busy = saving || trustSubmission?.state === 'pending' || measurementSubmission?.state === 'pending';

  useEffect(() => {
    if (loadKind === 'ready') rememberStudy?.(creatingNew ? null : activeStudyId);
  }, [activeStudyId, creatingNew, loadKind, rememberStudy]);

  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!heading.current || heading.current.closest?.('[hidden]')) return;
    heading.current.focus?.({ preventScroll: true });
    heading.current.scrollIntoView?.({ block: 'nearest' });
  }, [activeStudyId, activeStep, creatingNew]);

  // Editable draft buffers synchronized to active study
  const [draftSubject, setDraftSubject] = useState<StudySubjectInput>(
    activeStudy?.subject ?? { example_ids: [], subject_kind: 'skill', subject_ref: '' }
  );
  const [draftBrief, setDraftBrief] = useState<StudyPurposeBrief>(initialBrief(activeStudy));
  const [draftCard, setDraftCard] = useState<StudyValueCard>(initialCard(activeStudy));
  const [draftMetrics, setDraftMetrics] = useState<StudyMetricTemplateSpec[]>(activeStudy?.metrics ?? []);
  const [draftMatrix, setDraftMatrix] = useState<StudyClaimsMatrix>(activeStudy?.claims_matrix ?? DEFAULT_MATRIX);
  const [draftEnvironment, setDraftEnvironment] = useState<StudyEnvironmentSpec>(
    activeStudy?.environment ?? DEFAULT_ENVIRONMENT
  );
  const [draftArmsPlan, setDraftArmsPlan] = useState<StudyArmsPlan>(initialPlan(activeStudy));
  const [prepareKey, setPrepareKey] = useState('');
  const [stageBundleSlug, setStageBundleSlug] = useState('factory-v1');
  const [stageDriverContent, setStageDriverContent] = useState('');
  const [stagedReceipt, setStagedReceipt] = useState<StudyByoConfigStageResult | null>(null);

  const syncDraftsFromStudy = useCallback((study: StudySpecRevision | null) => {
    if (!study) return;
    setDraftSubject(study.subject);
    setDraftBrief(initialBrief(study));
    setDraftCard(initialCard(study));
    setDraftMetrics(study.metrics ?? []);
    setDraftMatrix(study.claims_matrix ?? DEFAULT_MATRIX);
    setDraftEnvironment(study.environment ?? DEFAULT_ENVIRONMENT);
    setDraftArmsPlan(initialPlan(study));
    setStagedReceipt(null);
    setStageDriverContent('');
    setStageBundleSlug('factory-v1');
  }, []);

  // Only initial load and an explicit retry should replace the editor buffers.
  const listRequest = useRef<ReturnType<typeof listStudies> | null>(null);
  const refresh = useCallback(async () => {
    setLoadKind('loading');
    setLoadError(null);
    try {
      const resp = await (listRequest.current ??= listStudies());
      setStudies(resp.studies);
      setCanEdit(resp.canEdit);
      if (openBlank && resp.canEdit) {
        setCreatingNew(true);
        setMode('chat');
      }
      setLoadKind('ready');
      if (resp.studies.length > 0) {
        const requested = resp.studies.find((study) => study.study_id === initialStudyId);
        const chosen = requested ?? resp.studies[0];
        if (initialStudyId && !requested) {
          setServerError({ error: 'That study is unavailable. Check the selected study before editing.' });
        }
        // Resume linked history read-only. Opening a study never submits a turn.
        if (requested?.assistant_session_id && resp.canEdit) setMode('chat');
        setActiveStudyId(chosen.study_id);
        setActiveStep(resumeStep(chosen));
        syncDraftsFromStudy(chosen);
      } else {
        setActiveStudyId(null);
      }
    } catch (e) {
      setLoadError(toServerError(e));
      setLoadKind('error');
    } finally {
      listRequest.current = null;
    }
  }, [initialStudyId, openBlank, syncDraftsFromStudy]);

  useEffect(() => {
    if (initialState) return;
    void refresh();
  }, [initialState, refresh]);

  const activeCalKey = activeStudy ? `${activeStudy.study_id}@r${activeStudy.revision_num}` : '';
  const current = creatingNew ? null : activeStudy;
  const inChat = canEdit && (mode === 'chat' || (mode === null && (conversational || !current)));
  const visibleChat = inStudio && inChat && conversational;
  const pendingCardEdit = chatDirty && current?.status === 'draft' && !!current.value_card;
  // The manual cursor can point to any section. Chat still reviews the same
  // unlocked criteria, including after a reload or a trip through Manual setup.
  const interviewStep =
    conversational &&
    current?.status === 'draft' &&
    current.value_card &&
    current.claims_matrix?.rows.length &&
    !current.value_card_digest
      ? 3
      : activeStep;

  // Creation and criteria lock advance the revision within one conversation.
  // Capture the visit before either write, then bind preparation to the locked revision.
  const invalidateApproval = useCallback(() => {
    approval.current?.abort();
    approval.current = null;
    setPreparation(undefined);
  }, []);
  useLayoutEffect(() => {
    if (!visibleChat) return;
    // These can happen while the design is saving, before AgentSetup mounts.
    const events = [AUTH_FAILURE_EVENT, 'pagehide', 'offline'];
    for (const event of events) window.addEventListener(event, invalidateApproval);
    return () => {
      for (const event of events) window.removeEventListener(event, invalidateApproval);
      invalidateApproval();
    };
  }, [visibleChat, conversationKey, kit?.user, invalidateApproval]);
  useLayoutEffect(() => {
    if (preparation && preparation.key !== activeCalKey) invalidateApproval();
  }, [activeCalKey, preparation, invalidateApproval]);

  function approvePreparation() {
    approval.current?.abort();
    approval.current = new AbortController();
    return approval.current.signal;
  }

  useEffect(() => {
    activeCalKeyRef.current = activeCalKey;
  }, [activeCalKey]);

  const refreshCalibrations = useCallback(async (studyId: string, revisionNum: number) => {
    const requestKey = `${studyId}@r${revisionNum}`;
    const reqId = calReqIdRef.current + 1;
    calReqIdRef.current = reqId;
    activeCalKeyRef.current = requestKey;
    setTrustLoadEntry({ key: requestKey, state: { kind: 'loading' } });
    try {
      const detail = await getStudy(studyId);
      if (calReqIdRef.current !== reqId || activeCalKeyRef.current !== requestKey) return;
      if (detail.study.study_id !== studyId) return;
      const matchingStudyCalibrations = detail.calibrations.filter((r) => r.study_id === studyId);
      setTrustLoadEntry({ key: requestKey, state: { kind: 'ready', calibrations: matchingStudyCalibrations } });
    } catch (e) {
      if (calReqIdRef.current !== reqId || activeCalKeyRef.current !== requestKey) return;
      const err = toServerError(e);
      setTrustLoadEntry({
        key: requestKey,
        state: { kind: 'error', error: err.error, nextAction: err.nextAction },
      });
    }
  }, []);

  const prevCalFetchScopeRef = useRef('');
  useEffect(() => {
    if (initialState || !activeStudy || creatingNew) return;
    const onTrustStep = activeStep === 8 || activeStep === 9;
    if (!onTrustStep && !isStudyStatusSealed(activeStudy.status)) return;
    const scope = onTrustStep
      ? `${activeStudy.study_id}@r${activeStudy.revision_num}:step${activeStep}`
      : `${activeStudy.study_id}@r${activeStudy.revision_num}:sealed`;
    if (prevCalFetchScopeRef.current === scope) return;
    prevCalFetchScopeRef.current = scope;
    void refreshCalibrations(activeStudy.study_id, activeStudy.revision_num);
  }, [initialState, activeStep, activeStudy, creatingNew, refreshCalibrations]);

  const trustLoadState: TrustCheckLoadState =
    initialState || trustLoadEntry.key === activeCalKey ? trustLoadEntry.state : { kind: 'loading' };

  const syncSingleStepDraftFromStudy = useCallback(
    (study: StudySpecRevision | null, step: StudyStepProposal['step']) => {
      if (!study) return;
      if (step === 2) setDraftBrief(initialBrief(study));
      else if (step === 3) setDraftCard(initialCard(study));
      else if (step === 4) setDraftMetrics(study.metrics ?? []);
      else if (step === 5) setDraftMatrix(study.claims_matrix ?? DEFAULT_MATRIX);
      else if (step === 6) setDraftEnvironment(study.environment ?? DEFAULT_ENVIRONMENT);
      else setDraftArmsPlan(initialPlan(study));
    },
    []
  );

  const replaceStudyInList = (updated: StudySpecRevision) => {
    setStudies((prev) => {
      const exists = prev.some((s) => s.study_id === updated.study_id);
      return exists ? prev.map((s) => (s.study_id === updated.study_id ? updated : s)) : [updated, ...prev];
    });
    setActiveStudyId(updated.study_id);
    syncDraftsFromStudy(updated);
  };

  const replaceStudyPreservingOtherDrafts = (
    updated: StudySpecRevision,
    savedPatch: Parameters<typeof saveStudyRevision>[1]
  ) => {
    setStudies((prev) => {
      const exists = prev.some((s) => s.study_id === updated.study_id);
      return exists ? prev.map((s) => (s.study_id === updated.study_id ? updated : s)) : [updated, ...prev];
    });
    setActiveStudyId(updated.study_id);
    if (Object.prototype.hasOwnProperty.call(savedPatch, 'subject')) {
      setDraftSubject(updated.subject);
      if (!activeStudy?.purpose_brief && !isStepDraftDirty(2, activeStudy, currentDrafts, baselineDrafts)) {
        setDraftBrief(initialBrief(updated));
      }
    }
    if (Object.prototype.hasOwnProperty.call(savedPatch, 'purpose_brief')) {
      setDraftBrief(initialBrief(updated));
    }
    if (Object.prototype.hasOwnProperty.call(savedPatch, 'value_card')) {
      setDraftCard(initialCard(updated));
    }
    if (Object.prototype.hasOwnProperty.call(savedPatch, 'metrics')) setDraftMetrics(updated.metrics ?? []);
    if (Object.prototype.hasOwnProperty.call(savedPatch, 'claims_matrix')) {
      setDraftMatrix(updated.claims_matrix ?? DEFAULT_MATRIX);
    }
    if (Object.prototype.hasOwnProperty.call(savedPatch, 'environment')) {
      setDraftEnvironment(updated.environment ?? DEFAULT_ENVIRONMENT);
    }
    if (
      Object.prototype.hasOwnProperty.call(savedPatch, 'arms_plan') ||
      (('purpose_brief' in savedPatch || 'subject' in savedPatch || 'value_card' in savedPatch) &&
        !isStepDraftDirty(7, activeStudy, currentDrafts, baselineDrafts))
    ) {
      setDraftArmsPlan(initialPlan(updated));
    }
  };

  const handleCreateStudy = async (proposal?: StudyIntakeProposal, sessionId?: string, lockCriteria = false) => {
    if (busy || !canEdit) return;
    if (
      proposal &&
      (newStudyId || newSubjectRef || newExampleIds || newSubjectKind !== 'workflow') &&
      !window.confirm('Use the proposed draft instead of your unsaved manual setup?')
    )
      return;
    const signal = conversational && proposal?.design && lockCriteria ? approvePreparation() : undefined;
    const subject: StudySubjectInput = {
      example_ids: newExampleIds
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      subject_kind: newSubjectKind,
      subject_ref: newSubjectKind === 'sessions_only' ? null : newSubjectRef.trim() || null,
      redaction_checked: true,
      ...(newSubjectKind === 'byo_agent_runtime' ? { byo_runtime: newByoRuntime } : {}),
    };
    setBusy(true);
    setServerError(null);
    try {
      const res = await createStudy(
        proposal
          ? {
              study_id: proposal.studyId,
              subject: { ...proposal.subject, redaction_checked: true },
              assistant_session_id: sessionId,
              ...(proposal.design ? { design: proposal.design } : {}),
            }
          : { study_id: newStudyId.trim(), subject }
      );
      const next = proposalReview.handleSaveSuccess(res.study);
      setMode(proposal ? 'chat' : 'manual');
      clearPrefill();
      replaceStudyInList(res.study);
      setReusedNotice(null);
      setCreatingNew(false);
      setActiveStep(next.step);
      setNewStudyId('');
      setNewSubjectKind('workflow');
      setNewSubjectRef('');
      setNewExampleIds('');
      setNewByoRuntime({ ...DEFAULT_BYO_INTAKE });
      if (
        proposal?.design &&
        lockCriteria &&
        !signal?.aborted &&
        proposal.readiness?.canPrepare !== false &&
        assessStudioReadiness(res.study).canPrepare
      ) {
        // Creating the draft and locking it are separate governed writes. A lock
        // refusal must leave the saved draft available without a second create.
        const saved = res.study;
        if (
          !saved.value_card ||
          canonicalJsonStringify(saved.value_card) !== canonicalJsonStringify(proposal.design.value_card)
        ) {
          setServerError({ error: 'The draft was saved. Review the saved criteria before locking.' });
          return;
        }
        setLockingCreatedDraft(`${saved.study_id}@r${saved.revision_num}`);
        try {
          const locked = await lockStudyCard(saved.study_id, saved.value_card, saved.revision_num);
          replaceStudyInList(locked.study);
          setActiveStep(proposalReview.handleSaveSuccess(locked.study).step);
          if (!locked.study.subject.byo_runtime) {
            if (signal) beginTests(locked.study, signal);
            else setPrepareKey(`${locked.study.study_id}@r${locked.study.revision_num}`);
          }
          return locked.study;
        } catch (err) {
          setServerError({ error: 'Draft saved. Could not confirm the criteria lock. ' + toServerError(err).error });
          return;
        } finally {
          setLockingCreatedDraft(null);
        }
      }
      if (proposal?.design && !conversational) setMode('manual');
      return res.study;
    } catch (e) {
      setServerError(toServerError(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  function beginTests(study: StudySpecRevision, signal: AbortSignal) {
    if (
      signal.aborted ||
      !assessStudioReadiness(study).canPrepare ||
      study.status !== 'card_locked' ||
      !study.value_card_digest ||
      study.environment?.mode !== 'default_ubuntu' ||
      !study.claims_matrix?.rows.length ||
      study.subject.byo_runtime
    )
      return;
    const key = study.study_id + '@r' + study.revision_num;
    setPreparation({ key, starting: true });
    // Bound to the explicit approve-and-prepare click. Navigation and retries only read history.
    void prepareMissingTests(study, signal)
      .then((operation) => {
        if (!signal.aborted) setPreparation(operation ? { key, operation } : undefined);
      })
      .catch((error: unknown) => {
        if (!signal.aborted)
          setPreparation({
            key,
            issue: error instanceof StudioDestinationConflictError ? 'destinationConflict' : 'unconfirmed',
          });
      });
  }

  const handleResumeStudy = (target: StudySpecRevision) => {
    setServerError(null);
    const sameActiveStudy = Boolean(activeStudy && !creatingNew && target.study_id === activeStudy.study_id);
    setCreatingNew(false);
    setActiveStudyId(target.study_id);
    setActiveStep(resumeStep(target));
    // Preserve unsaved editor buffers when resuming the already-open study.
    if (!sameActiveStudy) {
      clearPrefill();
      setChatDirty(false);
      proposalReview.dismissReview();
      proposalReview.dismissConflict();
      setMode(null);
      setConversationKey((k) => k + 1);
      syncDraftsFromStudy(target);
    }
  };

  const handleReuseStudy = async (reuseStudyId: string, source: StudyReuseFrom, attempts?: 1 | 2): Promise<boolean> => {
    if ((hasUnsavedEdits || chatDirty) && !window.confirm('Discard unsaved changes and reuse the saved revision?'))
      return false;
    setBusy(true);
    setServerError(null);
    try {
      const res = await createStudy({
        study_id: reuseStudyId.trim(),
        ...(attempts !== undefined && { attempts }),
        reuse_from: {
          study_id: source.study_id,
          revision_num: source.revision_num,
        },
      });
      proposalReview.dismissReview();
      proposalReview.dismissConflict();
      replaceStudyInList(res.study);
      setCreatingNew(false);
      setActiveStep(resumeStep(res.study));
      setMode('manual');
      setConversationKey((k) => k + 1);
      setReusedNotice({
        studyId: res.study.study_id,
        sourceStudyId: source.study_id,
        sourceRevision: source.revision_num,
      });
      return true;
    } catch (e) {
      setServerError(toServerError(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const baselineDrafts = useMemo<StudyEditorDrafts>(
    () => ({
      purposeBrief: initialBrief(activeStudy),
      valueCard: initialCard(activeStudy),
      metrics: activeStudy?.metrics ?? [],
      claimsMatrix: activeStudy?.claims_matrix ?? DEFAULT_MATRIX,
      environment: activeStudy?.environment ?? DEFAULT_ENVIRONMENT,
      armsPlan: initialPlan(activeStudy),
    }),
    [activeStudy]
  );

  const currentDrafts = useMemo<StudyEditorDrafts>(
    () => ({
      purposeBrief: draftBrief,
      valueCard: draftCard,
      metrics: draftMetrics,
      claimsMatrix: draftMatrix,
      environment: draftEnvironment,
      armsPlan: draftArmsPlan,
    }),
    [draftArmsPlan, draftBrief, draftCard, draftEnvironment, draftMatrix, draftMetrics]
  );

  const hasUnsavedEdits = useMemo(() => {
    if (!activeStudy) return false;
    if (stageDriverContent || stageBundleSlug !== 'factory-v1') return true;
    if (canonicalJsonStringify(draftSubject) !== canonicalJsonStringify(activeStudy.subject)) {
      return true;
    }
    const steps: ReadonlyArray<StudyStepProposal['step']> = [2, 3, 4, 5, 6, 7];
    return steps.some((step) => isStepDraftDirty(step, activeStudy, currentDrafts, baselineDrafts));
  }, [activeStudy, baselineDrafts, currentDrafts, draftSubject, stageDriverContent, stageBundleSlug]);

  const hasNewInput = Boolean(
    newStudyId ||
      newSubjectRef ||
      newExampleIds ||
      newSubjectKind !== 'workflow' ||
      canonicalJsonStringify(newByoRuntime) !== canonicalJsonStringify(DEFAULT_BYO_INTAKE)
  );
  const warnOnReload = canEdit && (busy || hasUnsavedEdits || hasNewInput || chatDirty);
  useEffect(() => {
    onNavigationRiskChange?.(warnOnReload);
  }, [onNavigationRiskChange, warnOnReload]);
  useEffect(() => {
    if (!warnOnReload) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [warnOnReload]);

  const handleStageLosslessProposal = useCallback((proposal: StudyStepProposal) => {
    if (proposal.step === 2) {
      setDraftBrief(proposal.payload);
    } else if (proposal.step === 3) {
      setDraftCard(proposal.payload);
    } else if (proposal.step === 4) {
      setDraftMetrics(proposal.payload);
    } else if (proposal.step === 5) {
      setDraftMatrix(proposal.payload);
    } else if (proposal.step === 6) {
      setDraftEnvironment(proposal.payload);
    } else if (proposal.step === 7) {
      setDraftArmsPlan(proposal.payload);
    }
  }, []);

  const proposalReview = useStudyProposalReview({
    activeStudy: creatingNew ? null : activeStudy,
    canEdit,
    drafts: currentDrafts,
    baselineDrafts,
    onStageLosslessProposal: handleStageLosslessProposal,
    onNavigateStep: (step) => {
      setActiveStep(step);
      setMode('review');
    },
    onDiscardToCanonical: (step) => syncSingleStepDraftFromStudy(activeStudy, step),
  });

  // The Evals landing page can request a new interview even after the hub
  // mounted Studio. Keep existing local work until the editor chooses to leave.
  const startRequest = JSON.stringify([Boolean(startInterview), startPrompt, openStudy]);
  if (handledStart && !startInterview && !openStudy) setHandledStart('');
  if ((startInterview || openStudy) && handledStart !== startRequest && loadKind === 'ready') {
    setHandledStart(startRequest);
    const target = openStudy && studies.find((s) => s.study_id === openStudy.id);
    if (openStudy && (!target || (openStudy.revision !== undefined && target.revision_num !== openStudy.revision))) {
      setServerError({ error: 'This study changed or is unavailable. Reload Studio to check the latest revision.' });
    } else if (target && activeStudy === target && !creatingNew && !openStudy?.results) {
      // Returning to the same study keeps its editor and unsent messages intact.
    } else if (warnOnReload) {
      setServerError({ error: 'I kept your open work. Finish or save it before switching studies.' });
    } else if (target) {
      handleResumeStudy(target);
      setSidebar(null);
      if (openStudy?.results && target.study_lock_digest && isStudyStatusSealed(target.status)) {
        setActiveStep(10);
        setMode('chat');
      }
    } else if (canEdit && startInterview) {
      setCreatingNew(true);
      setServerError(null);
      setPrefill(startPrompt ?? '');
      setSelectedSuite(undefined);
      setSidebar(null);
      setMode('chat');
      setConversationKey((key) => key + 1);
    }
  }

  const handleSaveStep = async (
    patch: Parameters<typeof saveStudyRevision>[1],
    source: 'editor' | 'proposal' = 'editor'
  ) => {
    if (!activeStudy || proposalReview.conflict || (pendingCardEdit && source === 'editor')) return;
    const inherited = reusedSuite(activeStudy);
    if (inherited && changesReusedWork(activeStudy, patch)) {
      const matrix = patch.claims_matrix ?? activeStudy.claims_matrix;
      if (
        !kit?.target ||
        !matrix ||
        !window.confirm(
          'These cases or checks changed. Save them for a new suite under this study ID? The original suite stays installed. New cases need separate verification.'
        )
      )
        return;
      patch = {
        ...patch,
        claims_matrix: {
          rows: matrix.rows.map((row) => {
            const copy = { ...row };
            delete copy.proof_status;
            return copy;
          }),
          reused_suite: inherited,
          suite_name: `envs/${kit.target}/suites/${activeStudy.study_id}.yaml`,
        },
      };
    }
    const expectedRevision = proposalReview.stagedExpectedRevision ?? activeStudy.revision_num;
    setBusy(true);
    setServerError(null);
    try {
      const res = await saveStudyRevision(activeStudy.study_id, patch, expectedRevision);
      // The append returns this save's revision. A subsequent latest read can already belong to another editor.
      const canonical = res?.study;
      if (
        canonical?.study_id !== activeStudy.study_id ||
        !Number.isSafeInteger(canonical.revision_num) ||
        canonical.revision_num !== expectedRevision + 1 ||
        // A correction is one draft revision. Never offer approval for a
        // response that kept the old checks or returned only the new card.
        (patch.value_card &&
          patch.metrics &&
          patch.purpose_brief &&
          (canonical.status !== 'draft' ||
            canonical.value_card_digest ||
            canonical.study_lock_digest ||
            canonicalJsonStringify(canonical.claims_matrix) !==
              canonicalJsonStringify(patch.claims_matrix ?? activeStudy.claims_matrix) ||
            canonicalJsonStringify(canonical.arms_plan) !== canonicalJsonStringify(activeStudy.arms_plan) ||
            canonicalJsonStringify(canonical.environment) !== canonicalJsonStringify(activeStudy.environment) ||
            canonicalJsonStringify(canonical.value_card) !== canonicalJsonStringify(patch.value_card) ||
            canonicalJsonStringify(canonical.metrics) !== canonicalJsonStringify(patch.metrics) ||
            canonicalJsonStringify(canonical.purpose_brief) !== canonicalJsonStringify(patch.purpose_brief)))
      ) {
        setServerError({
          error:
            'Could not verify the saved revision. Your edits are still here. Check the latest study before saving again.',
        });
        return undefined;
      }
      replaceStudyPreservingOtherDrafts(canonical, patch);
      const next = proposalReview.handleSaveSuccess(canonical);
      setActiveStep(next.step);
      // Keep the editor open for manual proof, review and lock actions.
      if (mode === 'review' && next.step !== activeStep && next.step !== 6) setMode('chat');
      return canonical;
    } catch (e) {
      if (e instanceof StudyApiError && e.status === 409) {
        await proposalReview.handleSaveConflict(e, expectedRevision);
        setMode('review');
      } else {
        setServerError(toServerError(e));
      }
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  const handleLockCard = async (card = draftCard) => {
    if (!activeStudy || (activeStudy.value_card && chatDirty)) return;
    setBusy(true);
    setServerError(null);
    try {
      const res = await lockStudyCard(activeStudy.study_id, card, activeStudy.revision_num);
      replaceStudyPreservingOtherDrafts(res.study, { value_card: res.study.value_card });
      setActiveStep(proposalReview.handleSaveSuccess(res.study).step);
      if (mode === 'review') setMode('chat');
      return res.study;
    } catch (e) {
      if (e instanceof StudyApiError && e.status === 409) {
        await proposalReview.handleSaveConflict(e, activeStudy.revision_num);
        setMode('review');
      } else setServerError(toServerError(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  const firstPlan =
    current?.status === 'card_locked' &&
    !current.arms_plan &&
    !current.subject.byo_runtime &&
    !current.claims_matrix?.rows.length &&
    isBaselineCard(current.value_card)
      ? initialPlan(current, published)
      : undefined;

  // A correction to saved criteria can only update the same unlocked draft.
  function canAcceptProposal(proposal: StudyStepProposal) {
    if (
      !activeStudy ||
      busy ||
      interviewStep !== proposal.step ||
      hasUnsavedEdits ||
      proposalReview.conflict ||
      proposalReview.reviewState.kind !== 'idle' ||
      isStudyStatusSealed(activeStudy.status)
    )
      return false;
    const verdict = validateProposalAgainstOpenDraft({ proposal, activeStudy, canEdit, isDirty: hasUnsavedEdits });
    if (!verdict.ok || verdict.mode !== 'editable') return false;
    switch (proposal.step) {
      case 2:
        return (
          activeStudy.status === 'draft' &&
          !activeStudy.purpose_brief &&
          !proposal.payload.byo_execution_brief &&
          validateStep2Client(proposal.payload).ok
        );
      case 3: {
        const before = activeStudy.value_card;
        const next = before && criteriaRevision(activeStudy, proposal.payload).patch;
        return (
          !activeStudy.value_card_digest &&
          (!before ||
            (canonicalJsonStringify(proposal.before) === canonicalJsonStringify(before) &&
              !!next &&
              canonicalJsonStringify(next.value_card) !== canonicalJsonStringify(before))) &&
          Boolean(activeStudy.purpose_brief) &&
          !(activeStudy.subject.byo_runtime && isBaselineCard(proposal.payload)) &&
          validateStep3ValueCardClient(proposal.payload).ok
        );
      }
      case 4:
        return (
          activeStudy.status === 'card_locked' &&
          !activeStudy.metrics?.length &&
          (!proposal.proposedTasks ||
            (!activeStudy.claims_matrix?.rows.length &&
              validateStep5ClaimsMatrixClient(proposal.proposedTasks, activeStudy.value_card, proposal.payload).ok)) &&
          proposal.payload.every((m) => m.source === 'tests') &&
          validateStep4MetricsClient(proposal.payload).ok
        );
      case 5:
        return (
          activeStudy.status === 'card_locked' &&
          !activeStudy.claims_matrix?.rows.length &&
          validateStep5ClaimsMatrixClient(proposal.payload, activeStudy.value_card, activeStudy.metrics ?? []).ok
        );
      default:
        return false;
    }
  }

  async function acceptProposal(proposal: StudyStepProposal) {
    if (!canAcceptProposal(proposal)) return;
    const saveReviewed = (patch: Parameters<typeof saveStudyRevision>[1]) => handleSaveStep(patch, 'proposal');
    switch (proposal.step) {
      case 2:
        return saveReviewed({ current_step: 3, purpose_brief: proposal.payload });
      case 3: {
        if (!activeStudy?.value_card) return handleLockCard(proposal.payload);
        const revision = criteriaRevision(activeStudy, proposal.payload).patch;
        if (revision) return saveReviewed({ current_step: 3, ...revision });
        return;
      }
      case 4:
      case 5: {
        const metrics = proposal.step === 4 ? proposal.payload : undefined;
        const tasks = proposal.step === 5 ? proposal.payload : proposal.proposedTasks;
        if (!tasks) return saveReviewed({ current_step: 5, metrics });
        return saveReviewed({
          current_step: 6,
          ...(metrics ? { metrics } : {}),
          claims_matrix: tasks,
          ...(!activeStudy?.environment && !activeStudy?.subject.byo_runtime
            ? { environment: DEFAULT_ENVIRONMENT }
            : {}),
          ...(firstPlan && { arms_plan: firstPlan }),
        });
      }
      default:
        return undefined;
    }
  }

  const handleSealStudy = async (reviewedPlan: StudyArmsPlan | undefined, suiteDigest: string, mode?: 'pilot') => {
    if (!activeStudy || (chatDirty && !reviewedPlan)) return;
    setBusy(true);
    setServerError(null);
    try {
      const res = await sealStudyLock(activeStudy.study_id, {
        expected_revision: activeStudy.revision_num,
        expected_suite_digest: suiteDigest,
        ...(mode && { measurement_mode: mode }),
        metrics: draftMetrics,
        claims_matrix: draftMatrix,
        environment: draftEnvironment,
        arms_plan: sanitizeArmsPlanForServer(reviewedPlan ?? draftArmsPlan),
      });
      if (
        res.study.study_id !== activeStudy.study_id ||
        res.study.revision_num !== activeStudy.revision_num + 1 ||
        res.study.status !== 'study_locked' ||
        res.study.claims_matrix?.sealed_suite_digest !== suiteDigest ||
        res.study.claims_matrix?.measurement_mode !== mode
      ) {
        setServerError({ error: 'Could not confirm the locked test version. Reopen the study before continuing.' });
        return;
      }
      replaceStudyInList(res.study);
      setActiveStep(proposalReview.handleSaveSuccess(res.study).step);
    } catch (e) {
      setServerError(toServerError(e));
    } finally {
      setBusy(false);
    }
  };

  const handleStageByoConfig = async () => {
    if (!activeStudy) return;
    const files: Array<{ relPath: string; content: string }> = [];
    if (stageDriverContent.trim()) {
      files.push({ relPath: 'config/driver.py', content: stageDriverContent });
    }
    const lockContent = draftEnvironment.byo_runtime_pin?.setup_requirements_lock?.trim();
    if (lockContent) {
      files.push({ relPath: 'requirements.lock', content: lockContent });
    }
    if (files.length === 0) return;
    setBusy(true);
    setServerError(null);
    try {
      const res = await stageByoStudyConfig(activeStudy.study_id, {
        bundle_slug: stageBundleSlug.trim() || 'factory-v1',
        files,
      });
      setStagedReceipt(res.staged);
      const prevPin: StudyByoRuntimePin = draftEnvironment.byo_runtime_pin ?? {
        strategy: 'hash_pinned_requirements',
      };
      setDraftEnvironment({
        ...draftEnvironment,
        byo_runtime_pin: {
          ...prevPin,
          ...(res.staged.command_config_dir ? { config_dir: res.staged.command_config_dir } : {}),
          ...(res.staged.command_setup_requirements
            ? { setup_requirements_path: res.staged.command_setup_requirements }
            : {}),
          ...(res.staged.claude_dropins_dir ? { claude_dropins_dir: res.staged.claude_dropins_dir } : {}),
          ...(res.staged.subagents_dir ? { subagents_dir: res.staged.subagents_dir } : {}),
          ...(res.staged.instructions_file ? { instructions_file: res.staged.instructions_file } : {}),
        },
      });
    } catch (e) {
      setServerError(toServerError(e));
    } finally {
      setBusy(false);
    }
  };

  const byoIntake = draftSubject.byo_runtime;
  const pin = draftEnvironment.byo_runtime_pin;
  const subagentsDir = pin?.subagents_dir?.trim() || byoIntake?.subagents_dir?.trim() || '';
  const handleProposeCanonicalByoArms = () => {
    if (!subagentsDir) return;
    const driverArgv =
      byoIntake?.driver_argv_json?.trim() ||
      '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]';
    const nextPlan = buildCanonicalByoStudyArmsPlan({
      attempts: draftArmsPlan.attempts || DEFAULT_ARMS_PLAN.attempts,
      n_concurrent: draftArmsPlan.n_concurrent ?? 2,
      current_model: draftArmsPlan.current_model ?? null,
      instructions_file: pin?.instructions_file ?? byoIntake?.instructions_file,
      subagents_dir: subagentsDir,
      command_argv_json: driverArgv,
      command_config_dir: pin?.config_dir,
      command_setup_requirements: pin?.setup_requirements_path,
      command_pip_find_links: pin?.pip_find_links_dir,
      claude_dropins_dir: pin?.claude_dropins_dir ?? byoIntake?.claude_dropins_dir,
      command_env_allowlist: byoIntake?.env_allowlist,
    });
    if (draftArmsPlan.shipped_components === 'none') nextPlan.shipped_components = 'none';
    setDraftArmsPlan(nextPlan);
  };

  if (loadKind === 'loading') {
    return (
      <div className="space-y-4 p-4" data-testid="study-studio-loading">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">Study Studio</h1>
          <p className="text-sm text-muted-foreground">Loading your studies…</p>
        </div>
        <Skeleton className="h-16 w-full rounded-lg" />
        <Skeleton className="h-48 w-full rounded-lg" />
      </div>
    );
  }

  if (loadKind === 'error' && loadError) {
    return (
      <div className="space-y-4 p-4" data-testid="study-studio-error">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">Study Studio</h1>
        <Alert variant="destructive">
          <AlertTitle>Could not load Study Studio</AlertTitle>
          <AlertDescription className="space-y-2 text-xs">
            <div>{loadError.error}</div>
            {loadError.nextAction && <div className="text-muted-foreground">{loadError.nextAction}</div>}
          </AlertDescription>
        </Alert>
        <Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>
          <RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
          Retry
        </Button>
      </div>
    );
  }

  const createValidation = validateStep1Client(newStudyId, {
    example_ids: newExampleIds
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    subject_kind: newSubjectKind,
    subject_ref: newSubjectKind === 'sessions_only' ? null : newSubjectRef.trim() || null,
    ...(newSubjectKind === 'byo_agent_runtime' ? { byo_runtime: newByoRuntime } : {}),
  });

  if (!activeStudy && !canEdit) {
    return (
      <Empty className="mx-auto max-w-2xl rounded-xl border bg-card py-14" data-testid="study-studio-empty">
        <EmptyHeader>
          <EmptyTitle>Create your first study</EmptyTitle>
          <EmptyDescription>
            Measure how well your coding agent does your work today. You can compare changes when you’re ready.
          </EmptyDescription>
        </EmptyHeader>
        <p className="text-sm text-muted-foreground">You have read-only access. Ask an editor to create a study.</p>
      </Empty>
    );
  }

  const savedQuestion = proposalReview.nextQuestion?.step === activeStep ? proposalReview.nextQuestion : null;
  const runStep = !current
    ? 1
    : isStudyStatusSealed(current.status) && inChat && conversational && activeStep < 8
      ? current.status === 'completed'
        ? 10
        : 8
      : inChat
        ? interviewStep
        : activeStep;
  const guidedRun = !!current && inChat && runStep >= 8 && isStudyStatusSealed(current.status);
  const guidedSetup =
    current &&
    (inChat || conversational) &&
    current.status === 'card_locked' &&
    (conversational || (activeStep >= 4 && activeStep <= 7)) &&
    current.claims_matrix?.rows.length &&
    current.metrics?.length
      ? current
      : null;
  const dataStudy = current?.purpose_brief?.execution?.kind === 'data';
  const publicQuestions = dataStudy && protectedQuestions(current?.claims_matrix);
  const waitingForRun = measurement?.scope === measurementScope ? measurement.runId : undefined;
  // Pass the exact confirmed run so that later cancellation can supersede
  // its receipt even when the reader controller never starts.
  const receipt =
    measurementSubmission?.kind === 'measurement' && measurementSubmission.state === 'received'
      ? measurementSubmission.result
      : undefined;
  const submittedRun =
    receipt?.action_name === 'launch_eval_run' &&
    receipt.job_key === current?.arms_plan?.job_key &&
    !incompleteLaunch(receipt) &&
    /^[1-9]\d*$/.test(receipt.run_id)
      ? receipt.run_id
      : undefined;
  const readerAccess = dataStudy && current && canEdit && (
    <ReaderAccess
      key={JSON.stringify([measurementScope, waitingForRun ?? submittedRun])}
      onLaunchHold={onLaunchHold}
      submittedRun={!waitingForRun || waitingForRun === submittedRun ? submittedRun : undefined}
      resume={
        current.study_lock_digest && !receipt && measurementSubmission?.state !== 'pending'
          ? { runId: waitingForRun }
          : undefined
      }
      study={current}
      disabled={busy || chatDirty || hasUnsavedEdits || !!proposalReview.conflict}
      onLock={
        current.status === 'draft' && current.value_card ? () => void handleLockCard(current.value_card!) : undefined
      }
      onReviewCases={() => {
        setActiveStep(5);
        setMode('manual');
      }}
      onSeal={
        current.status === 'card_locked'
          ? (plan, digest) =>
              void handleSealStudy(
                plan,
                digest,
                current.claims_matrix?.rows.some((row) => row.protected_answer) ? 'pilot' : undefined
              )
          : undefined
      }
    />
  );
  const readerHold =
    !!readerAccess && (readerReview?.scope === measurementScope ? readerReview.hold : !!current?.study_lock_digest);
  const runPanels = current && (
    <>
      {runStep >= 8 && readerAccess}
      {runStep === 8 && (
        <TrustCheckController
          readerHold={readerHold}
          guided={guidedRun}
          visible={inStudio}
          study={current}
          loadState={trustLoadState}
          canEdit={canEdit}
          busy={busy}
          onRefresh={() => void refreshCalibrations(current.study_id, current.revision_num)}
          onProceedStep9={() => setActiveStep(9)}
          onMeasurementStarted={(runId) => {
            setMeasurement({ scope: measurementScope, runId });
            setActiveStep(10);
          }}
        />
      )}
      {runStep === 9 && (
        <Step9LaunchPanel
          readerHold={readerHold}
          guided={guidedRun}
          visible={inStudio}
          study={current}
          trustLoadState={trustLoadState}
          canEdit={canEdit}
          busy={busy}
          onRefreshCalibrations={() => void refreshCalibrations(current.study_id, current.revision_num)}
          onGoStep8={() => setActiveStep(8)}
          onMeasurementStarted={(runId) => {
            setMeasurement({ scope: measurementScope, runId });
            setActiveStep(10);
          }}
        />
      )}
      {runStep === 10 && (
        <StudyReadoutPanel
          guided={guidedRun}
          study={current}
          overrideLoadState={readoutLoadState}
          busy={busy}
          waitingForRun={waitingForRun}
          watchLatest={canEdit && conversational && current.status !== 'archived'}
          visible={inStudio}
          onWaitingChange={setWaitingForMeasurement}
        />
      )}
    </>
  );
  // The interview stays mounted through creation and review. A different study
  // starts a fresh conversation and aborts any previous in-flight turn.
  function workspace(editor: ReactNode) {
    // Keep the editor at its original reading width while tables in chat can use the whole Studio page.
    const manualSetup = (
      <div hidden={inChat} className="mx-auto max-w-[1096px]">
        {editor}
      </div>
    );
    if (!canEdit)
      return (
        <>
          {manualSetup}
          {runPanels}
        </>
      );
    if (conversational) {
      const dirty = hasUnsavedEdits || hasNewInput || chatDirty;
      const canLeave = () => !busy && (!dirty || window.confirm('Discard unsaved edits and change studies?'));
      const manualChanges =
        hasUnsavedEdits &&
        current?.status === 'draft' &&
        current.value_card &&
        !proposalReview.conflict &&
        proposalReview.reviewState.kind === 'idle';
      function newChat(message = '', suite?: ReviewedSuite) {
        if (!canLeave()) return;
        if (activeStudy) syncDraftsFromStudy(activeStudy);
        setNewStudyId('');
        setNewSubjectRef('');
        setNewExampleIds('');
        setNewSubjectKind('workflow');
        setNewByoRuntime({ ...DEFAULT_BYO_INTAKE });
        setServerError(null);
        setCreatingNew(true);
        setChatDirty(false);
        setPrefill(message);
        setSelectedSuite(suite);
        setSidebar(null);
        setConversationKey((k) => k + 1);
        setMode('chat');
      }
      function show(panel: NonNullable<typeof sidebar>) {
        setSidebar((s) => (s === panel ? null : panel));
      }
      const checkScope =
        current &&
        (current.subject.subject_kind === 'workflow' || current.purpose_brief?.execution?.kind === 'data') &&
        current.value_card?.claims.length &&
        (current.status === 'draft' || current.status === 'card_locked')
          ? current
          : null;
      const readinessKey = JSON.stringify([kit?.user, activeCalKey]);
      const draft =
        current?.status === 'draft' &&
        current.value_card &&
        (current.claims_matrix?.rows.length || (activeStep === 3 && current.purpose_brief)) &&
        !current.value_card_digest
          ? current
          : null;
      const criteriaOnly = draft && !draft.claims_matrix?.rows.length;
      function savedActions(eligible: boolean, readiness?: StudioReadiness) {
        const canPrepare = eligible && (!dataStudy || publicQuestions);
        const pending = visibleChat && preparation?.key === activeCalKey ? preparation : undefined;
        if (guidedSetup && dataStudy && !publicQuestions) return readerAccess;
        if (guidedSetup)
          return (
            <SetupView key={readinessKey} visible={visibleChat}>
              <AgentSetup
                study={guidedSetup}
                readerReview={publicQuestions ? readerAccess : undefined}
                suggestedPlan={readiness?.suggestedPlan}
                inventory={readiness?.inventory}
                canPrepare={canPrepare}
                onReviewCases={() => {
                  setSidebar(null);
                  setActiveStep(5);
                  setMode('manual');
                }}
                starting={pending?.starting}
                initialPreparation={pending?.operation}
                onReceivedPreparation={() => setPreparation(undefined)}
                destinationConflict={pending?.issue === 'destinationConflict'}
                unconfirmed={pending?.issue === 'unconfirmed'}
                disabled={!visibleChat || busy || hasUnsavedEdits || !!proposalReview.conflict}
                onSeal={(plan, digest, mode) => void handleSealStudy(plan, digest, mode)}
              />
            </SetupView>
          );
        if (!draft?.value_card) return null;
        const card = draft.value_card;
        if (criteriaOnly) {
          const valid = validateStep3ValueCardClient(card).ok && !(draft.subject.byo_runtime && isBaselineCard(card));
          return (
            <section className="space-y-2 text-sm [overflow-wrap:anywhere]">
              <h3 className="font-semibold">Review saved success criteria</h3>
              <CriteriaSummary card={card} />
              <p>Locking fixes these criteria for this study. You’ll review the cases before any tests start.</p>
              {!valid && <p role="alert">Review and correct the saved criteria before locking.</p>}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  data-testid="studio-lock-saved-criteria"
                  disabled={!visibleChat || busy || chatDirty || hasUnsavedEdits || !!proposalReview.conflict || !valid}
                  onClick={() => void handleLockCard(card)}
                >
                  Lock saved criteria
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setMode('manual')}>
                  Edit criteria
                </Button>
              </div>
            </section>
          );
        }
        return (
          <div className="space-y-2 text-sm">
            <h3 className="font-semibold">Review the saved design</h3>
            <p>
              {draft.claims_matrix?.rows.length} cases · {draft.metrics?.length ?? 0} checks.
            </p>
            <SavedDraftActions
              study={draft}
              disabled={!visibleChat || busy || chatDirty || hasUnsavedEdits || !!proposalReview.conflict}
            />
            <CriteriaSummary card={card} />
            {readerAccess}
            {!canPrepare &&
              draft.purpose_brief?.execution?.kind !== 'data' &&
              assessStudioReadiness(draft).execution.verification !== 'offline' && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    newChat(
                      'Help me design a separate offline pilot for output correctness. Keep the original goal untested. Use new synthetic examples, no past runs. The full goal was: ' +
                        (draft.purpose_brief?.summary ?? draft.subject.subject_ref ?? '')
                    )
                  }
                >
                  Start a separate offline draft
                </Button>
              )}
            {canPrepare && (
              <>
                <p>
                  Approval locks the criteria. I’ll check for saved tests before drafting new ones. Keep this tab open
                  while I prepare the cases. Model calls may cost money.
                </p>
                <Button
                  className="h-auto min-h-9 max-w-full whitespace-normal py-2"
                  disabled={!visibleChat || busy || chatDirty || hasUnsavedEdits || !!proposalReview.conflict}
                  onClick={() => {
                    if (chatDirty) return;
                    const signal = approvePreparation();
                    void handleLockCard(card).then((s) => {
                      if (s) beginTests(s, signal);
                    });
                  }}
                >
                  Approve design and prepare tests
                </Button>
              </>
            )}
          </div>
        );
      }
      const activity =
        !current && selectedSuite ? (
          <SelectedSuite selected={selectedSuite} onClear={clearPrefill} />
        ) : guidedRun ? (
          runPanels
        ) : checkScope && lockingCreatedDraft === activeCalKey ? (
          <p role="status">Draft saved. Confirming the criteria lock…</p>
        ) : checkScope && (guidedSetup || (draft && !criteriaOnly)) ? (
          <SavedReadiness key={readinessKey} study={checkScope}>
            {savedActions}
          </SavedReadiness>
        ) : (
          savedActions(true)
        );
      return (
        <div className="mx-auto min-w-0 max-w-[1200px] space-y-4">
          <header className="flex flex-wrap items-center justify-between gap-2">
            <div className={!current && !dirty && !saving ? 'max-sm:sr-only' : 'min-w-0'}>
              <h1 className="break-words text-lg font-semibold first-letter:uppercase">
                {current?.study_id.replace(/[-_]/g, ' ') || 'Study Studio'}
              </h1>
              <p role="status" className="text-xs text-muted-foreground">
                {saving
                  ? 'Saving…'
                  : dirty
                    ? 'Unsaved edits'
                    : current
                      ? 'Saved revision ' + current.revision_num
                      : 'New conversation'}
              </p>
            </div>
            <div role="group" aria-label="Study controls" className="flex flex-wrap gap-1">
              {inChat && (
                <>
                  {current && (
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => newChat()}>
                      New study
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid="studio-saved"
                    aria-expanded={sidebar === 'saved'}
                    onClick={() => show('saved')}
                  >
                    Saved studies
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid="studio-suites"
                    aria-expanded={sidebar === 'suites'}
                    onClick={() => show('suites')}
                  >
                    {current ? 'Suites' : 'Use a saved suite'}
                  </Button>
                  {current && (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-expanded={sidebar === 'activity'}
                      onClick={() => show('activity')}
                    >
                      Activity
                    </Button>
                  )}
                </>
              )}
              <Button
                size="sm"
                variant="outline"
                data-testid={inChat ? 'studio-manual-mode' : 'studio-chat-mode'}
                disabled={busy}
                onClick={() => {
                  setSidebar(null);
                  setMode(inChat ? 'manual' : 'chat');
                }}
              >
                {inChat ? 'Manual setup' : 'Chat with agent'}
              </Button>
            </div>
          </header>
          {manualChanges && (
            <div
              role="status"
              className="flex flex-wrap items-center gap-2 rounded-lg border border-border p-3 text-sm"
            >
              <p>
                {chatDirty
                  ? 'You have changes in both places. Undo your manual edits to keep the proposal, or dismiss the proposal in chat to keep editing manually.'
                  : 'Save or undo your manual edits before revising the criteria in chat.'}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                data-testid="studio-undo-manual"
                onClick={() => {
                  if (
                    window.confirm(
                      'Discard all unsaved manual changes to this revision? Your chat and saved design will stay intact.'
                    )
                  )
                    syncDraftsFromStudy(current);
                }}
              >
                Undo manual edits
              </Button>
            </div>
          )}
          <div
            className={
              inChat && sidebar ? 'grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,34%)]' : 'min-w-0'
            }
          >
            {inChat && sidebar && (
              <aside
                className="min-w-0 space-y-3 rounded-xl border bg-card p-4 lg:col-start-2 lg:row-start-1 lg:max-h-[75vh] lg:overflow-auto"
                aria-label="Study details"
              >
                {sidebar !== 'suites' && (
                  <Button size="sm" variant="ghost" onClick={() => setSidebar(null)}>
                    Close
                  </Button>
                )}
                {sidebar === 'activity' && current && <StudioActivity key={activeCalKey} study={current} />}
                {sidebar === 'saved' && (
                  <div className="space-y-2">
                    <h2 className="font-semibold">Saved studies</h2>
                    {!studies.length && (
                      <p className="text-sm">Your studies will appear here when you save a design.</p>
                    )}
                    {studies.map((s) => (
                      <button
                        type="button"
                        key={s.study_id}
                        className="block w-full rounded-lg border p-3 text-left text-sm hover:bg-muted"
                        disabled={busy}
                        onClick={() => {
                          if (current?.study_id !== s.study_id) {
                            if (!canLeave()) return;
                            handleResumeStudy(s);
                          }
                          setSidebar(null);
                        }}
                      >
                        <span className="block break-words font-medium">{s.study_id}</span>Revision {s.revision_num} ·{' '}
                        {s.status.replace(/_/g, ' ')}
                      </button>
                    ))}
                  </div>
                )}
                {sidebar === 'suites' && (
                  <SuiteLibrary
                    onClose={() => setSidebar(null)}
                    onChoose={(s) =>
                      newChat(
                        'Use the installed ' +
                          s.suiteName +
                          ' benchmark with its ' +
                          s.taskVersions.length +
                          (s.taskVersions.length === 1 ? ' existing case' : ' existing cases') +
                          ' and checks. Help me choose a setup. Don’t generate new tests.',
                        s
                      )
                    }
                  />
                )}
              </aside>
            )}
            <div key="thread" hidden={!inChat} className="min-w-0 space-y-3 lg:col-start-1 lg:row-start-1">
              {current?.value_card_digest && runStep < 10 && (
                <BusinessOutcome outcome={current.value_card?.business_outcome} />
              )}
              {inChat && serverError && (
                <p role="alert" className="text-sm text-destructive">
                  {studioText([serverError.error, serverError.nextAction].filter(Boolean).join(' '))}
                </p>
              )}
              {checkScope && !activity && inChat && (
                <SavedReadiness key={readinessKey} study={checkScope}>
                  {(_, readiness) =>
                    firstPlan?.job_key === 'cap_harbor_codex' && (
                      <TaskDefaults published={readiness?.inventory.published} onChange={setPublished} />
                    )
                  }
                </SavedReadiness>
              )}
              <StudioInterview
                key={conversationKey}
                initialMessage={prefill}
                savedSuiteRequest={Boolean(selectedSuite)}
                savedSuite={
                  selectedSuite && {
                    suiteName: selectedSuite.suiteName,
                    suiteUid: selectedSuite.suiteUid,
                    versionDigest: selectedSuite.versionDigest,
                    reviewDigest: selectedSuite.reviewDigest,
                  }
                }
                firstPlan={firstPlan}
                onDirtyChange={setChatDirty}
                study={current}
                step={runStep}
                measuring={runStep === 10 && waitingForMeasurement}
                savedQuestion={savedQuestion}
                busy={busy}
                onCreate={handleCreateStudy}
                canAccept={canAcceptProposal}
                onAccept={acceptProposal}
                activity={inChat || guidedSetup || (!current && selectedSuite) ? activity : null}
              />
            </div>
          </div>
          {inChat && !current && !sidebar && !dirty && !selectedSuite && studies.length > 0 && (
            <section aria-label="Continue a study" className="space-y-2 pt-2">
              <h2 className="text-sm font-medium">Continue a study</h2>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {[...studies]
                  .sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0))
                  .slice(0, 3)
                  .map((s) => (
                    <button
                      key={s.study_id}
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        if (canLeave()) handleResumeStudy(s);
                      }}
                      className="min-w-0 space-y-1.5 rounded-xl border bg-card p-4 text-left text-sm hover:border-link [overflow-wrap:anywhere]"
                    >
                      <span className="block text-xs text-muted-foreground">
                        Revision {s.revision_num} · {s.status.replaceAll('_', ' ')}
                      </span>
                      <span className="block font-medium text-link first-letter:uppercase">
                        {s.study_id.replace(/[-_]/g, ' ')}
                      </span>
                      {s.purpose_brief?.summary && (
                        <span className="line-clamp-2 text-muted-foreground">
                          {studioText(s.purpose_brief.summary)}
                        </span>
                      )}
                    </button>
                  ))}
              </div>
            </section>
          )}
          {!inChat && (
            <>
              {manualSetup}
              {runPanels}
            </>
          )}
        </div>
      );
    }
    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div role="group" aria-label="Study setup mode" className="inline-flex gap-1 rounded-lg bg-muted p-1">
            <Button
              type="button"
              size="sm"
              variant={inChat ? 'default' : 'ghost'}
              aria-pressed={inChat}
              data-testid="studio-chat-mode"
              disabled={busy}
              onClick={() => setMode('chat')}
            >
              Chat with agent
            </Button>
            <Button
              type="button"
              size="sm"
              variant={!inChat ? 'default' : 'ghost'}
              aria-pressed={!inChat}
              data-testid="studio-manual-mode"
              disabled={busy}
              onClick={() => setMode('manual')}
            >
              Manual setup
            </Button>
          </div>
          {inChat && creatingNew && activeStudy && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                setCreatingNew(false);
                setConversationKey((k) => k + 1);
                setMode('manual');
                setServerError(null);
              }}
            >
              Return to saved studies ({studies.length})
            </Button>
          )}
        </div>
        {warnOnReload && !busy && (
          <p role="status" className="text-sm text-muted-foreground" data-testid="studio-unsaved-warning">
            Reloading will discard unsaved edits.
          </p>
        )}
        <div hidden={!inChat} className="min-w-0 space-y-4">
          {inChat && serverError && (
            <p role="alert" className="text-sm text-destructive">
              {serverError.error} {serverError.nextAction}
            </p>
          )}
          {current?.value_card_digest && runStep < 8 && (
            <BusinessOutcome outcome={current.value_card?.business_outcome} />
          )}
          {guidedSetup &&
            dataStudy &&
            (publicQuestions ? (
              <AgentSetup
                key={activeCalKey}
                study={guidedSetup}
                disabled={!inChat || busy || hasUnsavedEdits || !!proposalReview.conflict}
                readerReview={readerAccess}
                onSeal={(plan, digest) => void handleSealStudy(plan, digest, 'pilot')}
              />
            ) : (
              readerAccess
            ))}
          {guidedSetup && !dataStudy && (
            <GuidedSetup
              key={JSON.stringify([kit?.user, activeCalKey])}
              study={guidedSetup}
              prepare={prepareKey === activeCalKey}
              onPrepared={() => setPrepareKey('')}
              busy={busy}
              hasEdits={hasUnsavedEdits || Boolean(proposalReview.conflict)}
              onEdit={(step) => {
                setActiveStep(step);
                setMode('manual');
              }}
              onAttach={(ids) => {
                if (
                  !guidedSetup.claims_matrix ||
                  busy ||
                  !ids.length ||
                  hasUnsavedEdits ||
                  guidedSetup.subject.example_ids.length
                )
                  return;
                void handleSaveStep({
                  current_step: 6,
                  subject: { ...guidedSetup.subject, example_ids: ids },
                  claims_matrix: {
                    ...guidedSetup.claims_matrix,
                    rows: guidedSetup.claims_matrix.rows.map((row) => ({ ...row, origin: 'from_session' })),
                  },
                });
              }}
              onSeal={(plan, digest, mode) => void handleSealStudy(plan, digest, mode)}
            />
          )}
          <details open={!guidedSetup && !guidedRun} className="group/interview">
            <summary hidden={!guidedSetup && !guidedRun} className="cursor-pointer text-sm text-link">
              {activeStep === 10 ? 'Talk through my results' : 'Ask the study agent'}
            </summary>
            <StudioInterview
              key={conversationKey}
              initialMessage={prefill}
              study={current}
              step={activeStep}
              firstPlan={firstPlan}
              savedQuestion={savedQuestion}
              busy={busy}
              onCreate={handleCreateStudy}
              canAccept={canAcceptProposal}
              onAccept={acceptProposal}
              onOpenEditor={() => setMode('review')}
              onReview={(proposal) => {
                handoff?.reviewProposalInStudio(proposal);
                setMode('review');
              }}
            />
          </details>
        </div>
        {manualSetup}
        {/* Keep a single controller mounted across chat/manual switches, even during a confirmation. */}
        {runPanels}
      </div>
    );
  }

  if (!activeStudy || creatingNew) {
    const isAdditionalStudy = Boolean(activeStudy);
    return workspace(
      <div className="mx-auto max-w-3xl space-y-4" data-testid="study-studio-create">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 ref={heading} tabIndex={-1} className="scroll-mt-20 text-xl font-semibold tracking-tight outline-none">
            Study Studio
          </h1>
          <div className="flex items-center gap-2">
            {!canEdit && <Badge variant="outline">Read-only (eval reader)</Badge>}
            {isAdditionalStudy && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="cancel-new-study-btn"
                disabled={busy}
                onClick={() => {
                  setServerError(null);
                  clearPrefill();
                  setCreatingNew(false);
                  setConversationKey((k) => k + 1);
                  setMode('manual');
                }}
              >
                Cancel
              </Button>
            )}
          </div>
        </div>

        {serverError && (
          <Alert variant="destructive" data-testid="study-server-error">
            <AlertTitle>Server guardrail refusal</AlertTitle>
            <AlertDescription className="space-y-1 text-xs">
              <div>{serverError.error}</div>
              {serverError.nextAction && <div className="text-muted-foreground">{serverError.nextAction}</div>}
            </AlertDescription>
          </Alert>
        )}

        {canEdit && (
          <Card>
            <CardHeader>
              <p className="text-xs font-semibold tracking-wide text-muted-foreground">Step 1 of 10</p>
              <CardTitle className="text-xl">What work should your agent do well?</CardTitle>
              <CardDescription>
                Describe the work as it is today. A first measurement needs no proposed change.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="new-subject-kind">Scope</Label>
                  <select
                    id="new-subject-kind"
                    disabled={busy}
                    className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                    value={newSubjectKind}
                    onChange={(e) => setNewSubjectKind(e.target.value as StudySubjectKind)}
                  >
                    {STUDY_SUBJECT_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {SUBJECT_LABELS[k]}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="new-study-id">Study ID</Label>
                  <input
                    id="new-study-id"
                    type="text"
                    disabled={busy}
                    maxLength={64}
                    className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                    value={newStudyId}
                    onChange={(e) => setNewStudyId(e.target.value)}
                    placeholder="sql-migration-v2"
                  />
                  <p className="text-xs text-muted-foreground">
                    Use lowercase letters, numbers, hyphens or underscores.
                  </p>
                </div>
              </div>
              {newSubjectKind !== 'sessions_only' && (
                <div className="space-y-1">
                  <Label htmlFor="new-subject-ref">
                    {newSubjectKind === 'workflow' ? 'Workflow and success criteria' : 'Path or reference'}
                  </Label>
                  {newSubjectKind === 'workflow' ? (
                    <textarea
                      id="new-subject-ref"
                      rows={3}
                      disabled={busy}
                      className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                      value={newSubjectRef}
                      onChange={(e) => setNewSubjectRef(e.target.value)}
                      placeholder="For example, migrate SQL queries while preserving every row and column type."
                    />
                  ) : (
                    <input
                      id="new-subject-ref"
                      type="text"
                      disabled={busy}
                      className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                      value={newSubjectRef}
                      onChange={(e) => setNewSubjectRef(e.target.value)}
                      placeholder={
                        newSubjectKind === 'skill' ? 'skills/sql-migration/v2' : 'Enter a path or versioned reference'
                      }
                    />
                  )}
                </div>
              )}
              <StudioExamples
                disabled={busy}
                required={newSubjectKind === 'sessions_only'}
                ids={newExampleIds}
                onChange={setNewExampleIds}
              />

              {newSubjectKind === 'byo_agent_runtime' && (
                <div
                  className="space-y-3 rounded-md border border-border bg-muted/20 p-3"
                  data-testid="new-study-byo-intake"
                >
                  <div className="text-xs font-medium text-foreground">
                    Bring Your Own Agent / Runtime — How does your agent run?
                  </div>
                  <div className="grid gap-3 md:grid-cols-3">
                    <div className="space-y-1">
                      <Label htmlFor="new-byo-runtime-kind">Runtime kind</Label>
                      <select
                        id="new-byo-runtime-kind"
                        disabled={busy}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                        value={newByoRuntime.runtime_kind}
                        onChange={(e) =>
                          setNewByoRuntime({
                            ...newByoRuntime,
                            runtime_kind: e.target.value as StudyByoRuntimeKind,
                          })
                        }
                      >
                        {STUDY_BYO_RUNTIME_KINDS.map((rk) => (
                          <option key={rk} value={rk}>
                            {rk}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="new-byo-sdk-pkg">Exact SDK pin (name==version)</Label>
                      <input
                        id="new-byo-sdk-pkg"
                        type="text"
                        disabled={busy}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={newByoRuntime.sdk_package ?? ''}
                        onChange={(e) => setNewByoRuntime({ ...newByoRuntime, sdk_package: e.target.value })}
                        placeholder="custom-agent-sdk==1.2.3"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="new-byo-sdk-sha">SDK wheel SHA-256 (64 hex)</Label>
                      <input
                        id="new-byo-sdk-sha"
                        type="text"
                        disabled={busy}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={newByoRuntime.sdk_wheel_sha256 ?? ''}
                        onChange={(e) => setNewByoRuntime({ ...newByoRuntime, sdk_wheel_sha256: e.target.value })}
                        placeholder="64-hex sha256 digest"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="new-byo-agent-dir">Agent directory reference (UC Volume / Workspace)</Label>
                      <input
                        id="new-byo-agent-dir"
                        type="text"
                        disabled={busy}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={newByoRuntime.agent_dir_ref}
                        onChange={(e) => setNewByoRuntime({ ...newByoRuntime, agent_dir_ref: e.target.value })}
                        placeholder="/Volumes/<cat>/cap_evals/study_config/byo/<study>-<bundle>/config"
                      />
                    </div>
                    <div className="space-y-1 md:col-span-2">
                      <Label htmlFor="new-byo-driver-argv">
                        Driver argv JSON (/opt/ or /usr/local/bin/ only; no shells)
                      </Label>
                      <input
                        id="new-byo-driver-argv"
                        type="text"
                        disabled={busy}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={newByoRuntime.driver_argv_json}
                        onChange={(e) => setNewByoRuntime({ ...newByoRuntime, driver_argv_json: e.target.value })}
                      />
                    </div>
                    <div className="space-y-1 md:col-span-3">
                      <Label htmlFor="new-byo-env">
                        Non-secret env allowlist (one KEY=VALUE per line; secrets &amp; token names blocked)
                      </Label>
                      <textarea
                        id="new-byo-env"
                        rows={2}
                        disabled={busy}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={(newByoRuntime.env_allowlist ?? []).join('\n')}
                        onChange={(e) =>
                          setNewByoRuntime({
                            ...newByoRuntime,
                            env_allowlist: e.target.value
                              .split(/\r?\n/)
                              .map((line) => line.trim())
                              .filter(Boolean),
                          })
                        }
                        placeholder="CAP_ARM_LABEL=factory-v1"
                      />
                    </div>
                  </div>
                </div>
              )}

              {!createValidation.ok && newStudyId.trim() && (
                <ul className="list-disc pl-4 text-xs text-muted-foreground" data-testid="create-study-refusals">
                  {createValidation.errors.map((err) => (
                    <li key={err}>{err}</li>
                  ))}
                </ul>
              )}
              <p className="text-sm text-muted-foreground">
                Next, describe what a good result looks like. Creating a draft won’t start a run.
              </p>
              <Button
                type="button"
                data-testid="create-study-btn"
                disabled={busy || !createValidation.ok}
                onClick={() => void handleCreateStudy()}
              >
                <Plus className="mr-1.5 size-3.5" aria-hidden="true" />
                {busy ? 'Creating draft…' : 'Create draft and continue'}
              </Button>
            </CardContent>
          </Card>
        )}
      </div>
    );
  }

  const isStudyLocked = isStudyStatusSealed(activeStudy.status);
  // Step 5 records proofs manually. A missing entry can still have a passing
  // run, so let the user match the staged files before requesting any proof.
  const recoverySlugs = activeStudy.claims_matrix?.rows
    .filter(({ proof_status: proof }) => !proof?.good || !proof.nop || !proof.integrity)
    .map((row) => row.task_slug);
  const step1Validation = validateStep1Client(activeStudy.study_id, draftSubject);
  const step2Validation = validateStep2Client(draftBrief);
  const step6Validation = validateStep6EnvironmentClient(draftEnvironment);
  const step7Validation = validateStep7ArmsPlanClient(
    activeStudy,
    draftArmsPlan,
    draftMetrics,
    draftMatrix,
    draftEnvironment,
    realCatalog || undefined
  );
  const isByoStudy = draftSubject.subject_kind === 'byo_agent_runtime' || Boolean(draftSubject.byo_runtime);

  const fields = (
    <>
      {activeStep === 1 && (
        <Card data-testid="study-step-1">
          <CardHeader>
            <CardTitle className="text-base">Step 1 — Subject</CardTitle>
            <CardDescription>Review your reference and the examples you want to use.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {!step1Validation.ok && (
              <Alert variant="destructive" data-testid="step1-refusals">
                <AlertTitle>Step 1 validation errors</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc pl-4 text-xs">
                    {step1Validation.errors.map((err) => (
                      <li key={err}>{err}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}
            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="step1-subject-kind">Type</Label>
                <select
                  id="step1-subject-kind"
                  disabled={!canEdit || isStudyLocked || busy}
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                  value={draftSubject.subject_kind ?? 'skill'}
                  onChange={(e) => {
                    const nextKind = e.target.value as StudySubjectKind;
                    setDraftSubject({
                      ...draftSubject,
                      subject_kind: nextKind,
                      ...(nextKind === 'byo_agent_runtime' && !draftSubject.byo_runtime
                        ? { byo_runtime: { ...DEFAULT_BYO_INTAKE } }
                        : {}),
                    });
                  }}
                >
                  {STUDY_SUBJECT_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {SUBJECT_LABELS[k]}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="step1-ref">
                  {draftSubject.subject_kind === 'workflow' ? 'Workflow and success criteria' : 'Subject reference'}
                </Label>
                <textarea
                  id="step1-ref"
                  rows={draftSubject.subject_kind === 'workflow' ? 3 : 1}
                  disabled={!canEdit || isStudyLocked || busy}
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                  value={draftSubject.subject_ref ?? ''}
                  onChange={(e) => setDraftSubject({ ...draftSubject, subject_ref: e.target.value })}
                />
              </div>
            </div>
            <StudioExamples
              key={activeStudy.study_id}
              disabled={!canEdit || isStudyLocked || busy}
              editing
              ids={draftSubject.example_ids.join(', ')}
              onChange={(value) =>
                setDraftSubject({
                  ...draftSubject,
                  example_ids: value
                    .split(',')
                    .map((id) => id.trim())
                    .filter(Boolean),
                })
              }
            />

            {isByoStudy && (
              <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3" data-testid="step1-byo-intake">
                <div className="text-xs font-medium text-foreground">
                  Bring Your Own Agent / Runtime — How does your agent run?
                </div>
                <div className="grid gap-3 md:grid-cols-3">
                  <div className="space-y-1">
                    <Label htmlFor="step1-byo-runtime-kind">Runtime kind</Label>
                    <select
                      id="step1-byo-runtime-kind"
                      disabled={!canEdit || isStudyLocked || busy}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={draftSubject.byo_runtime?.runtime_kind ?? 'python_sdk'}
                      onChange={(e) =>
                        setDraftSubject({
                          ...draftSubject,
                          byo_runtime: {
                            ...(draftSubject.byo_runtime ?? DEFAULT_BYO_INTAKE),
                            runtime_kind: e.target.value as StudyByoRuntimeKind,
                          },
                        })
                      }
                    >
                      {STUDY_BYO_RUNTIME_KINDS.map((rk) => (
                        <option key={rk} value={rk}>
                          {rk}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="step1-byo-sdk-pkg">Exact SDK pin (name==version)</Label>
                    <input
                      id="step1-byo-sdk-pkg"
                      type="text"
                      disabled={!canEdit || isStudyLocked || busy}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={draftSubject.byo_runtime?.sdk_package ?? ''}
                      onChange={(e) =>
                        setDraftSubject({
                          ...draftSubject,
                          byo_runtime: {
                            ...(draftSubject.byo_runtime ?? DEFAULT_BYO_INTAKE),
                            sdk_package: e.target.value,
                          },
                        })
                      }
                      placeholder="custom-agent-sdk==1.2.3"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="step1-byo-sdk-sha">SDK wheel SHA-256 (64 hex)</Label>
                    <input
                      id="step1-byo-sdk-sha"
                      type="text"
                      disabled={!canEdit || isStudyLocked || busy}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={draftSubject.byo_runtime?.sdk_wheel_sha256 ?? ''}
                      onChange={(e) =>
                        setDraftSubject({
                          ...draftSubject,
                          byo_runtime: {
                            ...(draftSubject.byo_runtime ?? DEFAULT_BYO_INTAKE),
                            sdk_wheel_sha256: e.target.value,
                          },
                        })
                      }
                      placeholder="64-hex sha256 digest"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="step1-byo-agent-dir">Agent directory reference (UC Volume / Workspace)</Label>
                    <input
                      id="step1-byo-agent-dir"
                      type="text"
                      disabled={!canEdit || isStudyLocked || busy}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={draftSubject.byo_runtime?.agent_dir_ref ?? ''}
                      onChange={(e) =>
                        setDraftSubject({
                          ...draftSubject,
                          byo_runtime: {
                            ...(draftSubject.byo_runtime ?? DEFAULT_BYO_INTAKE),
                            agent_dir_ref: e.target.value,
                          },
                        })
                      }
                      placeholder="/Volumes/<cat>/cap_evals/study_config/byo/<study>-<bundle>/config"
                    />
                  </div>
                  <div className="space-y-1 md:col-span-2">
                    <Label htmlFor="step1-byo-driver-argv">
                      Driver argv JSON (/opt/ or /usr/local/bin/ only; no shells)
                    </Label>
                    <input
                      id="step1-byo-driver-argv"
                      type="text"
                      disabled={!canEdit || isStudyLocked || busy}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={draftSubject.byo_runtime?.driver_argv_json ?? ''}
                      onChange={(e) =>
                        setDraftSubject({
                          ...draftSubject,
                          byo_runtime: {
                            ...(draftSubject.byo_runtime ?? DEFAULT_BYO_INTAKE),
                            driver_argv_json: e.target.value,
                          },
                        })
                      }
                    />
                  </div>
                  <div className="space-y-1 md:col-span-3">
                    <Label htmlFor="step1-byo-env">
                      Non-secret env allowlist (one KEY=VALUE per line; secrets &amp; token names blocked)
                    </Label>
                    <textarea
                      id="step1-byo-env"
                      rows={2}
                      disabled={!canEdit || isStudyLocked || busy}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={(draftSubject.byo_runtime?.env_allowlist ?? []).join('\n')}
                      onChange={(e) =>
                        setDraftSubject({
                          ...draftSubject,
                          byo_runtime: {
                            ...(draftSubject.byo_runtime ?? DEFAULT_BYO_INTAKE),
                            env_allowlist: e.target.value
                              .split(/\r?\n/)
                              .map((line) => line.trim())
                              .filter(Boolean),
                          },
                        })
                      }
                      placeholder="CAP_ARM_LABEL=factory-v1"
                    />
                  </div>
                </div>
              </div>
            )}
            <Button
              type="button"
              size="sm"
              data-testid="save-step1-btn"
              disabled={!canEdit || isStudyLocked || busy || pendingCardEdit || !step1Validation.ok}
              onClick={() => void handleSaveStep({ current_step: 2, subject: draftSubject })}
            >
              Save Intake &amp; Continue
            </Button>
          </CardContent>
        </Card>
      )}

      {activeStep === 2 && (
        <Card data-testid="study-step-2">
          <CardHeader>
            <CardTitle className="text-base">Purpose brief</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-1">
              <Label htmlFor="step2-summary">Intended outcome</Label>
              <textarea
                id="step2-summary"
                placeholder="For example, migrate more SQL queries correctly without losing any rows."
                rows={3}
                disabled={!canEdit || isStudyLocked || busy}
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                value={draftBrief.summary}
                onChange={(e) => setDraftBrief({ ...draftBrief, summary: e.target.value })}
              />
            </div>

            {draftBrief.execution && ['sdk', 'tool', 'factory', 'skill'].includes(draftBrief.execution.kind) && (
              <div className="space-y-1">
                <Label htmlFor="step2-execution-target">
                  {draftBrief.execution.kind === 'tool'
                    ? 'Full tool service name or Unity Ontology'
                    : draftBrief.execution.kind === 'skill'
                      ? 'Skill name and version'
                      : 'SDK distribution or factory name'}
                </Label>
                <input
                  id="step2-execution-target"
                  value={draftBrief.execution.target ?? ''}
                  maxLength={80}
                  disabled={!canEdit || isStudyLocked || busy}
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                  onChange={(e) => {
                    const target = e.currentTarget.value;
                    setDraftBrief((prev) =>
                      prev.execution ? { ...prev, execution: { ...prev.execution, target: target || undefined } } : prev
                    );
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  Name the component to compare. Studio checks its configuration before locking the setup.
                </p>
              </div>
            )}
            <div className="space-y-2 rounded-md border border-border bg-muted/10 p-3" data-testid="step2-citations">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-medium text-foreground">
                  What evidence should we use? Add at least one source.
                </div>
                {canEdit && !isStudyLocked && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="step2-add-citation-btn"
                    disabled={busy}
                    onClick={() => {
                      const nextKey = `cit-${nextCitationKeyRef.current++}`;
                      setCitationRowKeys((prev) => [...prev, nextKey]);
                      setDraftBrief({
                        ...draftBrief,
                        citations: [...draftBrief.citations, { source: 'benchmark_examples', ref: '' }],
                      });
                    }}
                  >
                    <Plus className="mr-1 size-3" aria-hidden="true" />
                    Add citation
                  </Button>
                )}
              </div>
              <div className="space-y-2">
                {draftBrief.citations.map((citation, idx) => (
                  <div
                    key={citationRowKeys[idx] ?? `cit-fallback-${citation.source}-${citation.ref}`}
                    className="grid gap-2 md:grid-cols-[1fr_2fr_auto] items-end"
                  >
                    <div className="space-y-1">
                      <Label htmlFor={`step2-citation-source-${idx}`}>Source</Label>
                      <input
                        id={`step2-citation-source-${idx}`}
                        type="text"
                        disabled={!canEdit || isStudyLocked || busy}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={citation.source}
                        onChange={(e) =>
                          setDraftBrief({
                            ...draftBrief,
                            citations: draftBrief.citations.map((c, i) =>
                              i === idx ? { ...c, source: e.target.value } : c
                            ),
                          })
                        }
                        placeholder="benchmark_examples"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`step2-citation-ref-${idx}`}>Reference</Label>
                      <input
                        id={`step2-citation-ref-${idx}`}
                        type="text"
                        disabled={!canEdit || isStudyLocked || busy}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={citation.ref}
                        onChange={(e) =>
                          setDraftBrief({
                            ...draftBrief,
                            citations: draftBrief.citations.map((c, i) =>
                              i === idx ? { ...c, ref: e.target.value } : c
                            ),
                          })
                        }
                        placeholder="ex-001 or workspace file path"
                      />
                    </div>
                    {canEdit && !isStudyLocked && draftBrief.citations.length > 1 && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          setCitationRowKeys((prev) => prev.filter((_, i) => i !== idx));
                          setDraftBrief({
                            ...draftBrief,
                            citations: draftBrief.citations.filter((_, i) => i !== idx),
                          });
                        }}
                      >
                        Remove
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-2 rounded-md border border-border bg-muted/10 p-3" data-testid="step2-pillars">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-medium text-foreground">
                  How will you judge success? Add at least one criterion.
                </div>
                {canEdit && !isStudyLocked && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="step2-add-pillar-btn"
                    disabled={busy}
                    onClick={() =>
                      setDraftBrief({
                        ...draftBrief,
                        pillars: [
                          ...draftBrief.pillars,
                          { id: `P${draftBrief.pillars.length + 1}`, title: '', description: '' },
                        ],
                      })
                    }
                  >
                    <Plus className="mr-1 size-3" aria-hidden="true" />
                    Add criterion
                  </Button>
                )}
              </div>
              <div className="space-y-2">
                {draftBrief.pillars.map((pillar, idx) => (
                  <div key={pillar.id || `pillar-${idx}`} className="grid gap-2 md:grid-cols-[1fr_2fr_auto] items-end">
                    <div className="space-y-1">
                      <Label htmlFor={`step2-pillar-title-${idx}`}>Criterion {idx + 1}</Label>
                      <input
                        id={`step2-pillar-title-${idx}`}
                        type="text"
                        disabled={!canEdit || isStudyLocked || busy}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                        value={pillar.title}
                        onChange={(e) =>
                          setDraftBrief({
                            ...draftBrief,
                            pillars: draftBrief.pillars.map((p, i) =>
                              i === idx ? { ...p, title: e.target.value } : p
                            ),
                          })
                        }
                        placeholder="e.g., Correctness"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`step2-pillar-description-${idx}`}>Description</Label>
                      <input
                        id={`step2-pillar-description-${idx}`}
                        type="text"
                        disabled={!canEdit || isStudyLocked || busy}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                        value={pillar.description}
                        onChange={(e) =>
                          setDraftBrief({
                            ...draftBrief,
                            pillars: draftBrief.pillars.map((p, i) =>
                              i === idx ? { ...p, description: e.target.value } : p
                            ),
                          })
                        }
                        placeholder="Deterministic verifier pass rate on the target suite"
                      />
                    </div>
                    {canEdit && !isStudyLocked && draftBrief.pillars.length > 1 && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() =>
                          setDraftBrief({
                            ...draftBrief,
                            pillars: draftBrief.pillars.filter((_, i) => i !== idx),
                          })
                        }
                      >
                        Remove
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-1" data-testid="step2-out-of-scope-section">
              <Label htmlFor="step2-out-of-scope">Out-of-scope boundaries (one per line, optional)</Label>
              <textarea
                id="step2-out-of-scope"
                rows={2}
                disabled={!canEdit || isStudyLocked || busy}
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                value={draftBrief.out_of_scope.join('\n')}
                onChange={(e) =>
                  setDraftBrief({
                    ...draftBrief,
                    out_of_scope: e.target.value
                      .split(/\r?\n/)
                      .map((line) => line.trim())
                      .filter(Boolean),
                  })
                }
                placeholder="Live production schemas or developer productivity claims"
              />
            </div>

            {(isByoStudy || draftBrief.byo_execution_brief) && (
              <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3" data-testid="step2-byo-brief">
                <div className="text-xs font-medium text-foreground">
                  BYO Runtime Execution Contract (Gateway auth via SANDBOX_TOKEN_COMMAND · ATIF /logs/agent/events.jsonl
                  · /logs/agent/usage.json)
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="step2-byo-invocation">How the BYO agent runs</Label>
                    <input
                      id="step2-byo-invocation"
                      type="text"
                      disabled={!canEdit || isStudyLocked || busy}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                      value={draftBrief.byo_execution_brief?.invocation_summary ?? ''}
                      onChange={(e) =>
                        setDraftBrief({
                          ...draftBrief,
                          byo_execution_brief: {
                            invocation_summary: e.target.value,
                            gateway_auth_mode: 'sandbox_token_command',
                            trajectory_source: '/logs/agent/events.jsonl',
                            usage_source: '/logs/agent/usage.json',
                            governed_config_volume_root:
                              draftBrief.byo_execution_brief?.governed_config_volume_root ||
                              (realCatalog
                                ? `/Volumes/${realCatalog}/cap_evals/study_config/byo/${activeStudy.study_id}`
                                : ''),
                          },
                        })
                      }
                      placeholder="Direct execve driver calling AI Gateway with SANDBOX_TOKEN_COMMAND"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="step2-byo-vol-root">Governed study_config volume root</Label>
                    <input
                      id="step2-byo-vol-root"
                      type="text"
                      disabled={!canEdit || isStudyLocked || busy}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={draftBrief.byo_execution_brief?.governed_config_volume_root ?? ''}
                      onChange={(e) =>
                        setDraftBrief({
                          ...draftBrief,
                          byo_execution_brief: {
                            invocation_summary: draftBrief.byo_execution_brief?.invocation_summary ?? '',
                            gateway_auth_mode: 'sandbox_token_command',
                            trajectory_source: '/logs/agent/events.jsonl',
                            usage_source: '/logs/agent/usage.json',
                            governed_config_volume_root: e.target.value,
                          },
                        })
                      }
                      placeholder="/Volumes/<catalog>/cap_evals/study_config/byo/<study_id>"
                    />
                  </div>
                </div>
              </div>
            )}
            {!step2Validation.ok && (
              <ul className="list-disc pl-4 text-xs text-muted-foreground" data-testid="step2-refusals">
                {step2Validation.errors.map((err) => (
                  <li key={err}>{err}</li>
                ))}
              </ul>
            )}
            <Button
              type="button"
              size="sm"
              data-testid="save-step2-btn"
              disabled={!canEdit || isStudyLocked || busy || pendingCardEdit || !step2Validation.ok}
              onClick={() => void handleSaveStep({ current_step: 3, purpose_brief: draftBrief })}
            >
              Save Purpose Brief &amp; Continue
            </Button>
          </CardContent>
        </Card>
      )}

      {activeStep === 3 && (
        <ValueCardEditor
          valueCard={draftCard}
          status={activeStudy.status}
          valueCardDigest={activeStudy.value_card_digest}
          cardLockedBy={activeStudy.card_locked_by}
          cardLockedAt={activeStudy.card_locked_at}
          canEdit={canEdit}
          busy={busy || pendingCardEdit}
          customRuntime={Boolean(activeStudy.subject.byo_runtime)}
          onChange={setDraftCard}
          onSaveDraft={() => void handleSaveStep({ current_step: 3, value_card: draftCard })}
          onLockCard={() => void handleLockCard()}
        />
      )}

      {activeStep === 4 && (
        <MetricCatalogBuilder
          metrics={draftMetrics}
          allowedCliExecutables={activeStudy.environment?.allowed_cli_executables ?? []}
          isStudyLocked={isStudyLocked}
          canEdit={canEdit}
          busy={busy}
          onChange={setDraftMetrics}
          onSave={() => void handleSaveStep({ current_step: 5, metrics: draftMetrics })}
        />
      )}

      {activeStep === 5 && (
        <ClaimsMatrixView
          matrix={draftMatrix}
          metrics={activeStudy.metrics ?? []}
          valueCard={activeStudy.value_card}
          isStudyLocked={isStudyLocked}
          canEdit={canEdit}
          busy={busy}
          onChange={setDraftMatrix}
          onSave={() => void handleSaveStep({ current_step: 6, claims_matrix: draftMatrix })}
        />
      )}

      {activeStep === 6 && canEdit && !isStudyLocked && activeStudy.claims_matrix?.rows.length ? (
        <StudioTasks
          key={activeStudy.study_id + ':' + activeStudy.revision_num}
          study={activeStudy}
          onSelectStep={setActiveStep}
        />
      ) : null}

      {activeStep === 6 && (
        <Card data-testid="study-step-6">
          <CardHeader>
            <CardTitle className="text-base">Step 6 — Test environment</CardTitle>
            <CardDescription>
              Use the default environment for built-in tools. For a custom agent, choose a pinned image or a package
              lockfile and supply the driver files.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <details className="text-xs text-muted-foreground">
              <summary className="cursor-pointer text-link">Need a custom image?</summary>
              <p className="mt-2">
                The Kit Assistant can draft <code>images/&lt;slug&gt;.yaml</code>. Build the image in your CI, then
                enter the image details here.
              </p>
            </details>
            {!step6Validation.ok && (
              <Alert variant="destructive" data-testid="step6-refusals">
                <AlertTitle>Step 6 environment / BYO pin blocked</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc space-y-1 pl-4 text-xs">
                    {step6Validation.errors.map((err) => (
                      <li key={err}>{err}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            <div className="grid gap-3 md:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor="step6-env-mode">Sandbox image mode</Label>
                <select
                  id="step6-env-mode"
                  disabled={!canEdit || isStudyLocked || busy}
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                  value={draftEnvironment.mode}
                  onChange={(e) =>
                    setDraftEnvironment({
                      ...draftEnvironment,
                      mode: e.target.value as StudyEnvironmentSpec['mode'],
                    })
                  }
                >
                  <option value="default_ubuntu">Default Ubuntu</option>
                  <option value="custom_image">Custom image</option>
                </select>
              </div>
              <div className="space-y-1">
                <Label htmlFor="step6-byo-strategy">BYO SDK pin strategy</Label>
                <select
                  id="step6-byo-strategy"
                  disabled={!canEdit || isStudyLocked || busy}
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                  value={draftEnvironment.byo_runtime_pin?.strategy ?? ''}
                  onChange={(e) => {
                    const val = e.target.value as StudyByoPinStrategy | '';
                    if (!val) {
                      const nextEnv = { ...draftEnvironment };
                      delete nextEnv.byo_runtime_pin;
                      setDraftEnvironment(nextEnv);
                      return;
                    }
                    setDraftEnvironment({
                      ...draftEnvironment,
                      ...(val === 'custom_image' ? { mode: 'custom_image' } : {}),
                      byo_runtime_pin: {
                        ...(draftEnvironment.byo_runtime_pin ?? { strategy: val }),
                        strategy: val,
                      },
                    });
                  }}
                >
                  <option value="">None (built-in harness only)</option>
                  {STUDY_BYO_PIN_STRATEGIES.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>
              {draftEnvironment.mode === 'custom_image' && (
                <div className="space-y-1">
                  <Label htmlFor="step6-image-slug">Image slug (for custom_image)</Label>
                  <input
                    id="step6-image-slug"
                    type="text"
                    disabled={!canEdit || isStudyLocked || busy}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                    value={draftEnvironment.image_slug ?? ''}
                    onChange={(e) => setDraftEnvironment({ ...draftEnvironment, image_slug: e.target.value })}
                    placeholder="byo-runtime-v1"
                  />
                </div>
              )}
            </div>

            <div className="space-y-1">
              <Label htmlFor="step6-allowed-cli-executables">
                Allowed CLI executables for Step 4 collector metrics (comma-separated, optional)
              </Label>
              <input
                id="step6-allowed-cli-executables"
                type="text"
                disabled={!canEdit || isStudyLocked || busy}
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                value={(draftEnvironment.allowed_cli_executables ?? []).join(', ')}
                onChange={(e) =>
                  setDraftEnvironment({
                    ...draftEnvironment,
                    allowed_cli_executables: e.target.value
                      .split(',')
                      .map((item) => item.trim())
                      .filter(Boolean),
                  })
                }
                placeholder="e.g., pytest, ruff, sqlfluff"
              />
            </div>

            {draftEnvironment.mode === 'custom_image' && (
              <div className="grid gap-3 md:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="step6-base-image">Digest-pinned base image (@sha256:...)</Label>
                  <input
                    id="step6-base-image"
                    type="text"
                    disabled={!canEdit || isStudyLocked || busy}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                    value={draftEnvironment.base_image ?? ''}
                    onChange={(e) => setDraftEnvironment({ ...draftEnvironment, base_image: e.target.value })}
                    placeholder="ubuntu:24.04@sha256:..."
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="step6-registry-uri">Artifact Registry URI (built by adopter CI, never Jobs)</Label>
                  <input
                    id="step6-registry-uri"
                    type="text"
                    disabled={!canEdit || isStudyLocked || busy}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                    value={draftEnvironment.artifact_registry_uri ?? ''}
                    onChange={(e) =>
                      setDraftEnvironment({ ...draftEnvironment, artifact_registry_uri: e.target.value })
                    }
                    placeholder="registry.example.com/team/byo-agent:v1"
                  />
                </div>
              </div>
            )}

            {draftEnvironment.byo_runtime_pin && (
              <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3" data-testid="step6-byo-pin">
                <div className="grid gap-3 md:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="step6-config-dir">Governed command_config_dir (study_config)</Label>
                    <input
                      id="step6-config-dir"
                      type="text"
                      disabled={!canEdit || isStudyLocked || busy}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={draftEnvironment.byo_runtime_pin.config_dir ?? ''}
                      onChange={(e) =>
                        setDraftEnvironment({
                          ...draftEnvironment,
                          byo_runtime_pin: {
                            ...draftEnvironment.byo_runtime_pin!,
                            config_dir: e.target.value,
                          },
                        })
                      }
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="step6-subagents-dir">
                      Governed Claude subagents_dir (for generic-factory cross-runtime arm)
                    </Label>
                    <input
                      id="step6-subagents-dir"
                      type="text"
                      disabled={!canEdit || isStudyLocked || busy}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                      value={draftEnvironment.byo_runtime_pin.subagents_dir ?? ''}
                      onChange={(e) =>
                        setDraftEnvironment({
                          ...draftEnvironment,
                          byo_runtime_pin: {
                            ...draftEnvironment.byo_runtime_pin!,
                            subagents_dir: e.target.value,
                          },
                        })
                      }
                    />
                  </div>
                  {draftEnvironment.byo_runtime_pin.strategy === 'hash_pinned_requirements' && (
                    <>
                      <div className="space-y-1 md:col-span-2">
                        <Label htmlFor="step6-reqs-path">Governed setup_requirements_path</Label>
                        <input
                          id="step6-reqs-path"
                          type="text"
                          disabled={!canEdit || isStudyLocked || busy}
                          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                          value={draftEnvironment.byo_runtime_pin.setup_requirements_path ?? ''}
                          onChange={(e) =>
                            setDraftEnvironment({
                              ...draftEnvironment,
                              byo_runtime_pin: {
                                ...draftEnvironment.byo_runtime_pin!,
                                setup_requirements_path: e.target.value,
                              },
                            })
                          }
                          placeholder="/Volumes/<cat>/cap_evals/study_config/byo/<study>-factory-v1/requirements.lock"
                        />
                      </div>
                      <div className="space-y-1 md:col-span-2">
                        <Label htmlFor="step6-reqs-lock">
                          Hash-pinned requirements.lock (exact pkg==version --hash=sha256:...)
                        </Label>
                        <textarea
                          id="step6-reqs-lock"
                          rows={3}
                          disabled={!canEdit || isStudyLocked || busy}
                          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                          value={draftEnvironment.byo_runtime_pin.setup_requirements_lock ?? ''}
                          onChange={(e) =>
                            setDraftEnvironment({
                              ...draftEnvironment,
                              byo_runtime_pin: {
                                ...draftEnvironment.byo_runtime_pin!,
                                setup_requirements_lock: e.target.value,
                              },
                            })
                          }
                        />
                      </div>
                    </>
                  )}
                </div>

                {canEdit && !isStudyLocked && (
                  <div className="space-y-2 border-t border-border pt-3" data-testid="step6-byo-stage-panel">
                    <div className="text-xs font-medium text-foreground">
                      Stage agent driver &amp; lockfile onto governed UC Volume (strictly OBO, approvers only)
                    </div>
                    <div className="grid gap-2 md:grid-cols-3">
                      <div className="space-y-1">
                        <Label htmlFor="step6-stage-slug">Bundle slug</Label>
                        <input
                          id="step6-stage-slug"
                          type="text"
                          disabled={busy}
                          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                          value={stageBundleSlug}
                          onChange={(e) => setStageBundleSlug(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1 md:col-span-2">
                        <Label htmlFor="step6-stage-driver">Driver file (config/driver.py)</Label>
                        <textarea
                          id="step6-stage-driver"
                          rows={2}
                          disabled={busy}
                          className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                          value={stageDriverContent}
                          onChange={(e) => setStageDriverContent(e.target.value)}
                          placeholder="# Driver entrypoint staged to study_config/byo/..."
                        />
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="stage-byo-config-btn"
                      disabled={
                        busy ||
                        (!stageDriverContent.trim() &&
                          !(draftEnvironment.byo_runtime_pin.setup_requirements_lock ?? '').trim())
                      }
                      onClick={() => void handleStageByoConfig()}
                    >
                      Stage to study_config (OBO)
                    </Button>
                    {stagedReceipt && (
                      <div
                        className="rounded border border-border bg-background p-2 font-mono text-xs"
                        data-testid="step6-staged-receipt"
                      >
                        Staged {stagedReceipt.files.length} file(s) to {stagedReceipt.root_volume_path} (
                        {stagedReceipt.files.map((f) => `${f.relPath}:${f.sha256.slice(0, 12)}`).join(', ')})
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <Button
              type="button"
              size="sm"
              data-testid="save-step6-btn"
              disabled={!canEdit || isStudyLocked || busy || pendingCardEdit || !step6Validation.ok}
              onClick={() => void handleSaveStep({ current_step: 7, environment: draftEnvironment })}
            >
              Save Environment &amp; Continue
            </Button>
          </CardContent>
        </Card>
      )}

      {activeStep === 7 && !inChat && canEdit && !isStudyLocked && kit?.target && recoverySlugs?.length ? (
        <section
          className="space-y-3 rounded-lg border border-border bg-card p-4 text-sm"
          data-testid="step7-task-editor"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold">Task editor</h2>
            {conversational && (
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setMode('chat')}>
                Review verification in chat
              </Button>
            )}
          </div>
          <p>
            {conversational &&
              'For tests prepared in chat, return there to fix a failed case and keep its passing results. '}
            For manually uploaded tests, choose “Upload or recover files”, then “Find previous uploads”. Match the
            staging ID and prove only the corrected copy.
          </p>
          <BenchmarkTaskUploadPanel
            key={JSON.stringify([kit.user, activeCalKey])}
            studio={{
              target: kit.target,
              suitePath: activeStudy.claims_matrix?.suite_name ?? '',
              plannedSlugs: recoverySlugs,
            }}
          />
        </section>
      ) : null}

      {activeStep === 7 && dataStudy && !isStudyLocked && readerAccess}
      {activeStep === 7 && (!dataStudy || isStudyLocked) && (
        <Card data-testid="study-step-7">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="text-base">Step 7 — Measurement plan</CardTitle>
                <CardDescription>
                  {draftArmsPlan.baseline_only
                    ? 'Measure the current harness on your benchmark. Keep the first valid result as a reference for later runs.'
                    : 'Compare one change or a whole configuration against the current setup on the same tasks.'}
                </CardDescription>
              </div>
              {isStudyLocked && activeStudy.study_lock_digest && (
                <Badge variant="outline" className="font-mono text-xs">
                  <ShieldCheck className="mr-1 size-3" aria-hidden="true" />
                  {activeStudy.study_lock_digest.slice(0, 12)}
                </Badge>
              )}
            </div>
          </CardHeader>

          <CardContent className="space-y-4">
            {isStudyLocked && (
              <Alert data-testid="study-lock-sealed-banner">
                <AlertTitle>Study Lock sealed (immutable Stage 2 pre-registration)</AlertTitle>
                <AlertDescription className="space-y-1 text-xs">
                  <div>
                    value_card_digest: <span className="font-mono">{activeStudy.value_card_digest ?? '—'}</span>
                  </div>
                  <div>
                    study_lock_digest: <span className="font-mono">{activeStudy.study_lock_digest ?? '—'}</span>
                  </div>
                  <div>
                    Sealed by {activeStudy.study_locked_by ?? 'approver'} at {activeStudy.study_locked_at ?? '—'}.
                  </div>
                </AlertDescription>
              </Alert>
            )}

            {!isStudyLocked &&
              !activeStudy.arms_plan &&
              !activeStudy.subject.byo_runtime &&
              !hasUnsavedEdits &&
              activeStudy.status === 'card_locked' &&
              !!activeStudy.claims_matrix?.rows.length &&
              !!activeStudy.metrics?.length && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  data-testid="step7-agent-setup"
                  onClick={() => {
                    setMode('chat');
                    setPrepareKey(activeCalKey);
                  }}
                >
                  Let the agent prepare my setup
                </Button>
              )}
            {!isStudyLocked && !step7Validation.ok && (
              <Alert variant="destructive" data-testid="step7-refusals">
                <AlertTitle>Step 7 Study Lock blocked until all prerequisites pass</AlertTitle>
                <AlertDescription>
                  <ul className="list-disc space-y-1 pl-4 text-xs">
                    {step7Validation.errors.map((err) => (
                      <li key={err}>{err}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            <Step7ArmsEditor
              armsPlan={draftArmsPlan}
              isStudyLocked={isStudyLocked}
              canEdit={canEdit}
              busy={busy}
              subagentsDir={subagentsDir}
              onChange={setDraftArmsPlan}
              onProposeCanonicalByoArms={handleProposeCanonicalByoArms}
            />

            {!isStudyLocked && (
              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="save-arms-plan-btn"
                  disabled={!canEdit || busy || chatDirty}
                  onClick={() =>
                    void handleSaveStep({ current_step: 7, arms_plan: sanitizeArmsPlanForServer(draftArmsPlan) })
                  }
                >
                  Save Arms Draft
                </Button>
                <ManualStudyLock
                  key={JSON.stringify([activeStudy.study_id, activeStudy.revision_num, draftMatrix.suite_name])}
                  study={{ ...activeStudy, claims_matrix: draftMatrix, arms_plan: draftArmsPlan }}
                  valid={canEdit && activeStudy.status === 'card_locked' && step7Validation.ok}
                  busy={busy || chatDirty}
                  onSeal={(digest, mode) => void handleSealStudy(undefined, digest, mode)}
                />
                {chatDirty && (
                  <span role="status" className="text-xs text-muted-foreground">
                    Finish the open conversation or discard the proposed change before saving a manual setup.
                  </span>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </>
  );

  return workspace(
    <div className="space-y-4" data-testid="study-studio">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 ref={heading} tabIndex={-1} className="scroll-mt-20 text-xl font-semibold tracking-tight outline-none">
            Study Studio
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!canEdit && <Badge variant="outline">Read-only (eval reader)</Badge>}
          {canEdit && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="new-study-btn"
              disabled={busy}
              onClick={() => {
                if (
                  (hasUnsavedEdits || chatDirty) &&
                  !window.confirm('Starting another study can discard unsaved changes. Continue?')
                )
                  return;
                setServerError(null);
                clearPrefill();
                setChatDirty(false);
                setCreatingNew(true);
                setConversationKey((k) => k + 1);
                setMode('chat');
              }}
            >
              <Plus className="mr-1.5 size-3.5" aria-hidden="true" />
              New Study
            </Button>
          )}
        </div>
      </div>

      {serverError && (
        <Alert variant="destructive" data-testid="study-server-error">
          <AlertTitle>Server guardrail refusal</AlertTitle>
          <AlertDescription className="space-y-1 text-xs">
            <div>{serverError.error}</div>
            {serverError.nextAction && <div className="text-muted-foreground">{serverError.nextAction}</div>}
          </AlertDescription>
        </Alert>
      )}

      <StudyProposalReviewBanner
        reviewState={proposalReview.reviewState}
        conflict={proposalReview.conflict}
        nextQuestion={savedQuestion}
        onDiscardStaged={proposalReview.discardStaged}
        onDismissReview={proposalReview.dismissReview}
        onDismissConflict={proposalReview.dismissConflict}
        onRequestFreshDiff={proposalReview.requestFreshDiff}
      />

      <StudyGuide
        key={activeStudy.study_id}
        studies={studies}
        activeStudy={activeStudy}
        activeStep={activeStep}
        calibrations={trustLoadState.kind === 'ready' ? trustLoadState.calibrations : null}
        hasUnsavedEdits={hasUnsavedEdits || chatDirty}
        canEdit={canEdit}
        busy={busy}
        reusedNotice={reusedNotice && reusedNotice.studyId === activeStudy.study_id ? reusedNotice : null}
        onDismissReusedNotice={() => setReusedNotice(null)}
        onSelectStep={setActiveStep}
        onResumeStudy={handleResumeStudy}
        onReuseStudy={handleReuseStudy}
      />

      <StudyStepRail busy={busy} study={activeStudy} activeStep={activeStep} onSelectStep={setActiveStep} />
      {activeStep > 3 && activeStep < 10 && <BusinessOutcome outcome={activeStudy.value_card?.business_outcome} />}
      {pendingCardEdit && (
        <p role="status" className="text-sm">
          Finish or dismiss the changes in chat before editing another section. Your criteria are still open there.
        </p>
      )}
      <fieldset className="min-w-0 space-y-4" disabled={pendingCardEdit}>
        {fields}
      </fieldset>
    </div>
  );
}
