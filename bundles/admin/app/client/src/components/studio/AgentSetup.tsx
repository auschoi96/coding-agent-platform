import { useContext, useEffect, useId, useRef, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { useJson, useKit, AUTH_FAILURE_EVENT } from '@/lib/kit';
import { createVisibilityAwareScheduler } from '@/lib/poll-visibility';
import { useStudioVisibility } from '@/lib/studio-visibility';
import type { ConfigView } from '../../../../shared/cc-types';
import { proposedSdkComparison, publishedToolComparison, studioSetupError } from '../../../../shared/studio-readiness';
import { isOntologySetup, setupAlternatives, setupDescription } from '../../../../shared/studio-provision';
import type { StudioInventory } from '../../../../shared/studio-readiness';
import { ChatSetup, setupSuiteUrl, unchangedSetup } from '@/lib/studio-setup';
import { interviewQuestion } from '@/lib/interview-question';
import { studioText } from '@/lib/studio-language';
import {
  backgroundPreparationMinutes,
  cancelOperation,
  matchesStudy,
  nextApprovedCases,
  proofSelection,
  reviewTask,
  saveCaseCorrection,
  startBackgroundPreparation,
  startOperation,
  studioApi,
  StudioDestinationConflictError,
  taskReceipts,
  suiteChangeId,
  type AcceptedOperation,
  type ReviewedProofTask,
} from '@/lib/studio-operations';
import { validateStep7ArmsPlanClient } from '@/lib/studies';
import type { BenchmarkSuitesResponse } from '../../../../shared/benchmark-types';
import {
  canResumeStudioDraft,
  sameStudioProof,
  type StudioExperienceResponse,
  type StudioFailureCategory,
  type StudioOperation,
  type StudioTaskReference,
} from '../../../../shared/studio-operations';
import {
  protectedQuestions,
  studyTaskDraftMetrics,
  type StudyArmsPlan,
  type StudySpecRevision,
} from '../../../../shared/study-types';
import { installedStudyTasks } from '../../../../shared/installed-study';
import { OntologyDomainField } from './Step7ArmsEditor';
import { StudioTaskAdoption, recoverInstallation } from './StudioTaskAdoption';
import { PrepareTaskSuite, TaskFilePreview } from './PrepareTaskSuite';
import { FirstReadout } from './FirstReadout';
import { useGuidedPlan } from './useGuidedPlan';
import { RecoverDrafts } from './RecoverDrafts';

interface Props {
  study: StudySpecRevision;
  readerReview?: React.ReactNode;
  disabled: boolean;
  canPrepare?: boolean;
  suggestedPlan?: StudyArmsPlan;
  inventory?: StudioInventory;
  onReviewCases?: () => void;
  onSeal: (plan: StudyArmsPlan, suiteDigest: string, mode?: 'pilot') => void;
  starting?: boolean;
  initialPreparation?: AcceptedOperation;
  destinationConflict?: boolean;
  onReceivedPreparation?: () => void;
  unconfirmed?: boolean;
}

export function AgentSetup(props: Props) {
  const { study, disabled } = props;
  const { target } = useKit();
  const { opened } = useStudioVisibility(!!props.starting || !!props.initialPreparation?.selection);
  const listing = useJson<BenchmarkSuitesResponse>(opened ? setupSuiteUrl(study, target) : null, 120_000);
  if (!opened) return null;
  const check = installedStudyTasks(study, listing.data);
  const state = check.state;
  const matrix = study.claims_matrix!;
  if (listing.loading && !listing.data) return <p role="status">Checking the saved benchmark…</p>;
  if (!listing.error && check.state === 'ready' && props.readerReview !== undefined) return <>{props.readerReview}</>;
  if (!listing.error && listing.data && check.state === 'ready')
    return (
      <Configuration
        {...props}
        key={check.suiteDigest}
        disabled={disabled || listing.loading}
        onSeal={(plan, mode) =>
          mode ? props.onSeal(plan, check.suiteDigest, mode) : props.onSeal(plan, check.suiteDigest)
        }
      />
    );
  if (!listing.error && listing.data && (state === 'partial' || state === 'missing')) {
    const suite = listing.data.suites.find((s) => s.suitePath === matrix.suite_name);
    const installed = new Set(
      listing.data.customTasks.filter((t) => suite?.tasks.includes(t.taskRelPath)).map((t) => t.taskSlug)
    );
    const missing = matrix.rows.filter((r) => !installed.has(r.task_slug));
    if (
      study.environment?.mode === 'default_ubuntu' &&
      !study.subject.byo_runtime &&
      missing.length <= 25 &&
      missing.every((r) => r.origin === 'uploaded' && !r.proof_status && studyTaskDraftMetrics(r, study.metrics))
    )
      return <Preparation {...props} names={missing.map((r) => r.task_slug)} onApplied={listing.reload} />;
  }
  return (
    <div className="space-y-2 text-sm">
      <p role="status">
        {listing.error || state === 'unavailable'
          ? 'I couldn’t verify the installed benchmark. No tests will start until I can check it.'
          : state === 'different'
            ? 'The saved benchmark covers different cases. Choose the original version or start a new study to change its scope.'
            : state === 'unproven'
              ? 'Some installed cases are missing verification. I can’t use them for a measurement yet.'
              : study.subject.byo_runtime
                ? 'I need a verified runtime, its pinned packages and proof that the workflow can run before testing this setup.'
                : 'These cases need an existing verified benchmark or a compatible environment. I can help you review what’s missing.'}
      </p>
      <Button size="sm" variant="outline" disabled={listing.loading} onClick={listing.reload}>
        Check again
      </Button>
    </div>
  );
}

type ReviewedProps = Omit<Props, 'onSeal'> & { onSeal: (plan: StudyArmsPlan, mode?: 'pilot') => void };

function Configuration({ study, ...props }: ReviewedProps) {
  const context = useContext(ChatSetup);
  const scope = study.study_id + '@' + study.revision_num;
  const chat = context?.scope === scope ? context : null;
  const register = chat?.register;
  useEffect(() => {
    register?.(scope);
    return () => register?.(null);
  }, [scope, register]);
  if (chat?.otherEdit)
    return (
      <div className="space-y-2">
        <p role="status">This proposal changes the study outside the run setup. Dismiss it before locking a setup.</p>
        <Button variant="outline" size="sm" disabled={chat.working} onClick={chat.dismiss}>
          Dismiss proposal
        </Button>
      </div>
    );
  return (
    <>
      {chat?.plan && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 p-3">
          <strong>Proposed in this conversation</strong>
          <Button variant="outline" size="sm" disabled={chat.working || props.disabled} onClick={chat.dismiss}>
            Discard setup change
          </Button>
        </div>
      )}
      <SetupReview
        key={scope}
        {...props}
        study={study}
        disabled={props.disabled || Boolean(chat?.working)}
        chatPlan={chat?.plan}
      />
    </>
  );
}

function SetupReview({
  study,
  disabled,
  onSeal,
  suggestedPlan,
  inventory,
  chatPlan,
}: ReviewedProps & { chatPlan?: StudyArmsPlan }) {
  const { catalog } = useKit();
  const setup = useGuidedPlan(study, catalog);
  const workspace = useJson<ConfigView | null>('/api/cc/config');
  const [answer, setAnswer] = useState('');
  const [choice, setChoice] = useState('');
  const alternatives = inventory && !suggestedPlan ? setupAlternatives(study, inventory) : [];
  const choiceKey = (item: StudyArmsPlan) => JSON.stringify(item.arms[0]);
  const selected = alternatives.find((item) => choiceKey(item) === choice);
  const suggestion =
    !workspace.loading && !workspace.error
      ? publishedToolComparison(study, workspace.data?.mcpServers, inventory?.published)
      : null;
  const sdkPlan = proposedSdkComparison(study);
  const plan = chatPlan ?? setup.proposal ?? study.arms_plan ?? suggestedPlan ?? selected ?? suggestion ?? sdkPlan;
  // A workflow's tool list can arrive before its revision-specific model settings.
  if (
    plan === suggestion &&
    suggestion?.job_key === 'cap_harbor_codex' &&
    study.subject.subject_kind === 'workflow' &&
    !inventory
  )
    return <p role="status">Check the published Codex settings before locking this comparison.</p>;
  const validate = (proposed: StudyArmsPlan | null) =>
    validateStep7ArmsPlanClient(study, proposed, study.metrics, study.claims_matrix, study.environment, catalog);
  const valid = validate(plan);
  const same = plan && valid.ok && unchangedSetup(plan, workspace.data);
  const setupIssue = plan && studioSetupError(study, plan);
  if (!plan && alternatives.length && !setup.question)
    return (
      <div className="space-y-2 text-sm">
        <p>Which installed version should I use? You can also describe another version in chat.</p>
        {alternatives.map((item) => {
          const arm = item.arms[0];
          return (
            <Button
              key={choiceKey(item)}
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => setChoice(choiceKey(item))}
            >
              {arm.skills ?? arm.sdk_package?.replace('==', ' ')}
              {arm.runtime_image && ' · ' + arm.runtime_image.split('@sha256:')[1].slice(0, 12)}
            </Button>
          );
        })}
      </div>
    );
  if (chatPlan && (!valid.ok || same || setupIssue))
    return (
      <p role="alert">
        {studioText(
          setupIssue ||
            (same
              ? 'This change is identical to the current setup.'
              : valid.errors[0] || 'This setup does not match the approved study.')
        )}{' '}
        Ask for a different setup or discard the proposal.
      </p>
    );
  if (!plan || !valid.ok || same || setupIssue) {
    const question = interviewQuestion(studioText(setup.question));
    if (study.subject.byo_runtime || !study.environment)
      return <p role="status">I need a verified runtime and its dependencies before this setup can run.</p>;
    return (
      <div className="space-y-3 text-sm">
        <p role="status">
          {setup.working
            ? 'Checking the available configurations…'
            : setupIssue
              ? setupIssue
              : setup.question
                ? (question?.question ?? studioText(setup.question))
                : same
                  ? 'The setup named “' + same + '” matches the current agent. What should be different?'
                  : 'The benchmark is verified. I can suggest a run setup using your goal and available tools. This may use model credits.'}
        </p>
        {question?.choices?.map((choice, index) => (
          <Button
            key={choice}
            size="sm"
            variant={index ? 'outline' : 'default'}
            disabled={disabled || setup.working}
            onClick={() => void setup.propose(choice)}
          >
            {choice}
            {index === 0 ? ' (Recommended)' : ''}
          </Button>
        ))}
        {same && !setup.question && (
          <Button
            size="sm"
            disabled={disabled || setup.working}
            onClick={() =>
              void setup.propose(
                'Compare only the requested tool. Exclude published components from both setups and add the verified tool only to the proposed setup. If unclear, ask me which tool.'
              )
            }
          >
            Test a tool on one setup only
          </Button>
        )}
        {(setup.question || same) && (
          <input
            aria-label="Clarify the comparison"
            placeholder="Write your own answer…"
            className="w-full rounded border bg-background p-2"
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
          />
        )}
        <Button disabled={disabled || setup.working} onClick={() => void setup.propose(answer)}>
          {answer.trim() ? 'Use my answer' : 'Suggest a setup'}
        </Button>
      </div>
    );
  }
  const tasks = study.claims_matrix!.rows.length;
  const ontology = isOntologySetup(plan);
  const description = ontology ? null : setupDescription(plan);
  const source = chatPlan ? 'chat' : setup.proposal ? 'proposal' : study.arms_plan ? 'saved' : 'suggestion';
  const configurations = [
    plan.job_key === 'cap_harbor_codex' ? 'Codex' : 'Claude Code',
    ...plan.arms.map((a) => a.name),
  ];
  return (
    <div className="space-y-3 text-sm">
      {description && <p>{description}</p>}
      {plan === sdkPlan && (
        <p>
          Suggested comparison · The proposed setup uses your pinned SDK and driver. This compares the delivered work
          from both workflows. Check the model and tools before locking.
        </p>
      )}
      {plan === suggestion && (
        <p>
          Suggested comparison · Only the proposed setup includes the selected tool. Review this isolation before
          locking.
        </p>
      )}
      <h3 className="font-semibold">{configurations.join(' compared with ')}</h3>
      {plan.current_model && (
        <p className="break-all">
          Current model · {plan.current_model}
          {plan.reasoning_effort === 'high' && ' · High reasoning'}
        </p>
      )}
      <p>
        {tasks} verified {tasks === 1 ? 'case' : 'cases'} × {plan.attempts}{' '}
        {plan.attempts === 1 ? 'attempt' : 'attempts'} × {configurations.length}{' '}
        {configurations.length === 1 ? 'setup' : 'setups'} · {tasks * plan.attempts * configurations.length} planned
        measurement trials.
      </p>
      <p>
        {plan.shipped_components === 'none'
          ? 'Published tools and skills are excluded unless explicitly added.'
          : 'The control inherits published tools and skills.'}{' '}
        {plan.arms.some((a) => a.agent === 'command' || a.kind === 'command') &&
          'Command-based candidates do not inherit published tools or skills. '}
        Workspace policies still apply.
      </p>
      {plan.shipped_components !== 'none' && (
        <p>
          {workspace.loading
            ? 'Checking published tools…'
            : Array.isArray(workspace.data?.mcpServers)
              ? 'Published tools · ' + (workspace.data.mcpServers.join(', ') || 'None')
              : 'I couldn’t verify the published tools.'}
        </p>
      )}
      {plan.arms.map((a) => (
        <p key={a.name} className="break-words">
          {[a.name, a.model, a.skills, a.sdk_package, a.mcp_tools ? 'Unity Ontology (read only)' : a.mcp_servers]
            .filter(Boolean)
            .join(' · ')}
        </p>
      ))}
      {!ontology && plan.arms.some((a) => a.mcp_servers) && (
        <p>
          Configured access does not confirm that the agent can retrieve data. The results will identify observed use
          where available.
        </p>
      )}
      <SetupLock
        study={study}
        key={ontology ? JSON.stringify([source, plan]) : 'standard'}
        plan={plan}
        disabled={disabled || workspace.loading || setup.working}
        validate={(draft) => validate(draft).ok}
        onSeal={onSeal}
      />
      {selected && !chatPlan && (
        <Button variant="outline" disabled={disabled} onClick={() => setChoice('')}>
          Change version
        </Button>
      )}
    </div>
  );
}

function SetupLock({
  study,
  plan,
  disabled,
  validate,
  onSeal,
}: Pick<ReviewedProps, 'disabled' | 'onSeal' | 'study'> & {
  plan: StudyArmsPlan;
  validate: (plan: StudyArmsPlan) => boolean;
}) {
  const [edit, setEdit] = useState<StudyArmsPlan>();
  const reviewed = edit ?? plan;
  const invalid = !!edit && !validate(edit);
  return (
    <>
      {isOntologySetup(plan) && (
        <OntologyDomainField guided plan={reviewed} disabled={disabled} invalid={invalid} onChange={setEdit} />
      )}
      {!invalid && (
        <details>
          <summary className="cursor-pointer">Inspect configuration</summary>
          <pre className="max-h-64 overflow-auto text-xs">{JSON.stringify(reviewed, null, 2)}</pre>
        </details>
      )}
      <p>Locking this setup preserves the comparison. You’ll review costs before a paid run.</p>
      <FirstReadout
        study={study}
        plan={reviewed}
        disabled={disabled || invalid}
        onSelect={() => {
          if (!disabled && !invalid) onSeal(reviewed, 'pilot');
        }}
      />
      <Button
        data-testid="guided-seal"
        disabled={disabled || invalid}
        onClick={() => {
          if (!disabled && !invalid) onSeal(reviewed);
        }}
      >
        Lock this setup
      </Button>
    </>
  );
}

const destinationConflictAdvice =
  'A suite or task name is already in use. This request used no model credits. Start a new study with a different name or ask a workspace administrator to resolve the conflict before resuming.';

const failureAdvice: Record<StudioFailureCategory, string> = {
  draft_invalid:
    'The generated files did not pass validation. Nothing was uploaded for this case. Resume to draft it again from the saved brief.',
  screening: 'The generated files failed the sensitive data check. Review the case and supply only synthetic inputs.',
  draft_interrupted:
    'Drafting stopped before any files were saved for this case. Resume to draft it again. Model charges may apply.',
  generation: 'The agent couldn’t draft this test. Review the case before trying again.',
  validation: 'The test failed validation. Revise the case or supply a verified test.',
  repair_exhausted: 'The one repair attempt is used up. Revise the case or supply a verified test.',
  uncertain: 'The outcome is unknown. Check Activity before requesting more work.',
  staging: 'I couldn’t verify the saved files. Check Activity and workspace access.',
  authorization: 'Check your access and sign in again before continuing.',
  identity: 'The draft did not match this case. Reopen the saved study to review it.',
  rate_limit: 'The agent is busy. Wait a moment before resuming.',
};

function Preparation({
  study,
  disabled,
  names,
  canPrepare = true,
  onReviewCases,
  starting,
  initialPreparation,
  destinationConflict,
  onReceivedPreparation,
  unconfirmed,
  onApplied,
}: Props & { names: string[]; onApplied: () => void }) {
  const { visible, opened } = useStudioVisibility(!!starting || !!initialPreparation?.selection);
  const { data, error, loading, reload } = useJson<StudioExperienceResponse>(
    opened ? studioApi(study) + '/experience' : null,
    120_000
  );
  const [refreshPending, setRefreshPending] = useState(false);
  const [paused, setPaused] = useState(false);
  const budget = useRef({ key: '', reads: 0, failures: 0, since: 0 });
  const [posting, setPosting] = useState(false);
  const [notice, setNotice] = useState('');
  const [expired, setExpired] = useState(false);
  const [accepted, setAccepted] = useState<AcceptedOperation | null>(null);
  const [background, setBackground] = useState<{ scope: string; retry: boolean }>();
  const limitsId = useId();
  const interrupted = useRef(false);
  const [startFresh, setStartFresh] = useState(false);
  useEffect(() => {
    if (destinationConflict) setNotice(destinationConflictAdvice);
    else {
      if (!initialPreparation || !matchesStudy(study, initialPreparation)) return;
      setAccepted(interrupted.current ? { ...initialPreparation, selection: undefined } : initialPreparation);
    }
    onReceivedPreparation?.();
  }, [study, initialPreparation, destinationConflict, onReceivedPreparation]);
  let receipts;
  try {
    if (data) receipts = taskReceipts(study, data);
  } catch {
    /* Reject stale and incomplete snapshots before considering continuation. */
  }
  const operations = receipts ? data?.operations : undefined;
  const interruptedRead = !!error || (!!data && !receipts);
  // A stale journal read must not re-arm Resume after we received a receipt,
  // including a terminal replay. Wait for the journal to catch up.
  const pendingReceipt =
    accepted && !operations?.some((op) => op.operationId === accepted.operationId && op.version >= accepted.version)
      ? accepted
      : null;
  const running = pendingReceipt
    ? pendingReceipt.status === 'running'
      ? pendingReceipt
      : undefined
    : operations?.find((op) => op.status === 'running');
  const working = !!(posting || refreshPending || running || starting || pendingReceipt);
  const guard = useRef(false);
  // An interrupted read ends this page's right to continue automatically.
  // Preserve the accepted receipt so a stale GET cannot re-arm the button.
  useEffect(() => {
    function stop() {
      interrupted.current = true;
      setBackground(undefined);
      setAccepted((op) => (op?.selection ? { ...op, selection: undefined } : op));
    }
    if (interruptedRead) stop();
    window.addEventListener('offline', stop);
    window.addEventListener('pagehide', stop);
    return () => {
      window.removeEventListener('offline', stop);
      window.removeEventListener('pagehide', stop);
    };
  }, [interruptedRead]);
  useEffect(() => {
    const reset = () => setExpired(true);
    window.addEventListener(AUTH_FAILURE_EVENT, reset);
    return () => window.removeEventListener(AUTH_FAILURE_EVENT, reset);
  }, []);
  const pollKey = pendingReceipt
    ? 'missing:' + pendingReceipt.operationId
    : running
      ? running.operationId + ':' + running.version
      : 'starting';
  // Give a verified operation its full 15-minute lease, including a final
  // reconciliation read. A missing receipt or a failed read has a shorter budget.
  const limit = pendingReceipt ? 15 : 260;
  // A checkpointed batch needs this tab to continue between cases. Keep
  // only its authorized work moving at a lower cadence while out of view.
  const continuing = !!accepted?.selection && accepted.selection.names.length > 1 && matchesStudy(study, accepted);
  const wasVisible = useRef(visible);
  const wasStarting = useRef(starting);
  useEffect(() => {
    if (wasStarting.current && !starting) setRefreshPending(true);
    wasStarting.current = starting;
  }, [starting]);
  useEffect(() => {
    const resumed = visible && !wasVisible.current;
    wasVisible.current = visible;
    if ((!visible && !continuing) || expired || paused || loading) return;
    if (refreshPending) {
      setRefreshPending(false);
      reload();
      return;
    }
    if (!working) return;
    const check = () => {
      if (budget.current.key !== pollKey) budget.current = { key: pollKey, reads: 0, failures: 0, since: Date.now() };
      budget.current.failures = interruptedRead ? budget.current.failures + 1 : 0;
      const unchanged = Date.now() - budget.current.since >= limit * 3500;
      if (unchanged || ++budget.current.reads > limit || budget.current.failures > 3) {
        interrupted.current = true;
        setAccepted((op) => (op ? { ...op, selection: undefined } : op));
        setPaused(true);
        return;
      }
      reload();
    };
    if (!visible) {
      const timer = setTimeout(check, 15_000);
      return () => clearTimeout(timer);
    }
    const scheduler = createVisibilityAwareScheduler(check);
    if (resumed) scheduler.runNow();
    else scheduler.schedule(3500);
    return scheduler.stop;
  }, [visible, continuing, working, expired, loading, paused, refreshPending, reload, pollKey, limit, interruptedRead]);
  if (expired)
    return (
      <div role="alert">
        Sign in again to recover the saved tests.{' '}
        <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
          Reload saved study
        </Button>
      </div>
    );
  if (paused || !receipts || !data) {
    if (loading) return <p role="status">Checking saved work…</p>;
    return (
      <div role="alert">
        {paused
          ? 'Automatic checks paused. Refresh to check the existing request.'
          : error
            ? 'I couldn’t check saved activity.'
            : 'This study changed. Reopen it to continue.'}{' '}
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            budget.current = { key: '', reads: 0, failures: 0, since: 0 };
            setPaused(false);
            reload();
          }}
        >
          Refresh
        </Button>
      </div>
    );
  }
  const { prepared, submitted } = receipts;
  const proofRequested = data.operations.some((op) => op.command === 'prove');
  const refreshNames = data.refreshTaskNames === true && !proofRequested;
  const pending = names.filter((name) => !prepared.has(name));
  const previous = data.operations.find((op) => op.command === 'prepare');
  const failures = new Map<string, StudioFailureCategory>();
  const stoppedDrafts = new Map<string, number>();
  const replaced = new Set<string>();
  for (const op of data.operations) {
    if (op.command !== 'prepare') continue;
    for (const { taskSlug, category } of op.failures ?? []) {
      if (replaced.has(taskSlug)) continue;
      if (pending.includes(taskSlug) && (category === 'draft_interrupted' || category === 'generation'))
        stoppedDrafts.set(taskSlug, (stoppedDrafts.get(taskSlug) ?? 0) + 1);
      // An older repair checkpoint still blocks a refusal carried forward by a previous version.
      if (
        (pending.includes(taskSlug) || (refreshNames && !canResumeStudioDraft(category))) &&
        (!failures.has(taskSlug) || !canResumeStudioDraft(category))
      )
        failures.set(taskSlug, category);
    }
    if (op.replacedDraft) replaced.add(op.replacedDraft);
  }
  const replaceable = new Set(
    (data.replaceableDrafts ?? []).filter(
      (s) =>
        (failures.get(s) === 'uncertain' || failures.get(s) === 'staging') && pending.includes(s) && !proofRequested
    )
  );
  const repeatFailures = new Set(
    [...stoppedDrafts]
      .filter(([name, count]) => {
        const reason = failures.get(name);
        return count >= 2 && (reason === 'draft_interrupted' || reason === 'generation');
      })
      .map(([name]) => name)
  );
  const remaining = pending.filter((name) => {
    const reason = failures.get(name);
    return !repeatFailures.has(name) && (!reason || canResumeStudioDraft(reason));
  });
  const resume =
    previous &&
    (['failed', 'cancelled', 'reconcile', 'paused'].includes(previous.status) ||
      (previous.status === 'ready' &&
        (refreshNames || remaining.some((name) => failures.has(name) || data.unstartedDrafts?.includes(name)))))
      ? previous.operationId
      : undefined;
  const canResume =
    canPrepare &&
    (refreshNames
      ? !!resume && !repeatFailures.size && [...failures.values()].every(canResumeStudioDraft)
      : remaining.length > 0);
  // A terminal can have selected only part of the study. A fresh batch
  // may cover outstanding work from that request, never an uncertain upload.
  const outstanding = remaining.filter(
    (name) =>
      !data.pendingUploads?.some((upload) => upload.taskSlug === name) &&
      (!resume ||
        failures.has(name) ||
        data.unstartedDrafts?.includes(name) ||
        previous?.remainingTaskSlugs?.includes(name))
  );
  const retries = outstanding.filter((name) => failures.get(name) === 'draft_interrupted');
  const batchScope = JSON.stringify([
    study.study_id,
    study.revision_num,
    study.value_card_digest,
    previous?.operationId,
    previous?.version,
    outstanding,
    retries,
  ]);
  const boundQuestions = study.claims_matrix?.rows.some((r) => r.protected_answer);
  const offerBatch =
    !boundQuestions &&
    !proofRequested &&
    study.status === 'card_locked' &&
    !!study.value_card_digest &&
    outstanding.length > 0;
  const inBackground = offerBatch && !refreshNames && background?.scope === batchScope;
  const batchCases =
    inBackground && !background.retry ? outstanding.filter((name) => !retries.includes(name)) : outstanding;
  const canRetry = (name: string) =>
    Boolean(
      !refreshNames &&
        canPrepare &&
        !working &&
        !loading &&
        previous &&
        ['failed', 'cancelled', 'reconcile', 'ready', 'paused'].includes(previous.status) &&
        (repeatFailures.has(name) || replaceable.has(name))
    );
  async function submit(request: () => Promise<AcceptedOperation | null>, failure: string) {
    if (guard.current || disabled) return;
    guard.current = true;
    interrupted.current = false;
    setBackground(undefined);
    setNotice('');
    setPosting(true);
    setAccepted(null);
    try {
      const operation = await request();
      setAccepted(operation && interrupted.current ? { ...operation, selection: undefined } : operation);
    } catch (error) {
      setNotice(error instanceof StudioDestinationConflictError ? destinationConflictAdvice : failure);
    } finally {
      guard.current = false;
      setPosting(false);
      setRefreshPending(true);
    }
  }
  function prepare() {
    if (!inBackground) return command();
    if (working || loading || !canResume || !batchCases.length) return;
    return submit(
      () =>
        startBackgroundPreparation(study, batchCases, resume ? previous : undefined, background.retry ? retries : []),
      'I couldn’t confirm background preparation. Check Activity before trying again.'
    );
  }
  function command(cancel?: StudioOperation, retry?: string, selected?: string[], reuse?: StudioTaskReference[]) {
    const recoverUpload = previous && reuse?.length === 1 && data?.pendingUploads?.includes(reuse[0]);
    if (!cancel && !(retry ? canRetry(retry) : recoverUpload ? canPrepare && !working && !loading : canResume)) return;
    return submit(
      async () => {
        if (cancel) {
          await cancelOperation(study, cancel);
          return null;
        }
        return startOperation(
          study,
          refreshNames
            ? { kind: 'prepare', taskSlugs: names, refreshTaskNames: true }
            : {
                kind: 'prepare',
                taskSlugs: selected ?? (retry ? [retry] : remaining),
                ...(reuse?.length && { reuse }),
                ...(retry && replaceable.has(retry) && { replaceUnconfirmed: true }),
              },
          retry || selected ? previous?.operationId : resume
        );
      },
      recoverUpload
        ? 'I couldn’t verify the whole upload. Check again after signing in. A new draft requires a separate confirmation.'
        : reuse?.length
          ? 'I couldn’t confirm the saved files. Refresh and review them again before continuing.'
          : 'I couldn’t confirm the request. Check the latest activity before continuing.'
    );
  }
  const next = nextApprovedCases(study, accepted, data);
  if (next && !working && !loading && !disabled && canResume && next.every((slug) => remaining.includes(slug)))
    return (
      <ContinueBatch
        key={accepted!.operationId}
        onContinue={() => {
          if (!interrupted.current) void command(undefined, undefined, next);
        }}
        saved={prepared.size}
        total={names.length}
      />
    );
  const savedDrafts = data.savedDrafts?.filter((r) => remaining.includes(r.taskSlug));
  const incomplete =
    data.savedDraftsUnavailable || data.draftDiscovery === 'partial' || data.draftDiscovery === 'unavailable';
  const canReviewSaved = !previous && !working && canResume && (incomplete || !!savedDrafts?.length);
  if (canReviewSaved && !startFresh) {
    return (
      <RecoverDrafts
        study={study}
        missing={remaining}
        candidates={savedDrafts ?? []}
        incomplete={incomplete}
        disabled={disabled || loading}
        notice={notice}
        onReload={reload}
        onFresh={() => setStartFresh(true)}
        onReuse={(refs) => void command(undefined, undefined, remaining, refs)}
      />
    );
  }
  const updates = data.questionUpdates;
  if (updates?.length && !working) {
    if (
      !protectedQuestions(study.claims_matrix) ||
      new Set(updates.map((u) => u.proof.taskSlug)).size !== updates.length ||
      !updates.every(({ proof, proposedChecksum }) => {
        const latest = submitted.get(proof.taskSlug);
        return (
          latest &&
          names.includes(proof.taskSlug) &&
          sameStudioProof(proof, latest) &&
          /^[a-f0-9]{64}$/.test(proposedChecksum) &&
          proof.taskChecksum !== proposedChecksum
        );
      })
    )
      return <p role="alert">The saved question files changed. Reopen this study to check them.</p>;
    return (
      <div className="space-y-2 text-sm">
        <p>
          File screening stopped these cases before verification because Studio mislabeled the public source checksum.
        </p>
        <p className="break-words">{updates.map((u) => u.proof.taskSlug).join(', ')}</p>
        <p>
          Save copies with the corrected checksum label. The questions, checks and original files stay intact. Review
          verification separately. This step uses no model or Sandbox.
        </p>
        {notice && <p role="alert">{notice}</p>}
        <Button
          type="button"
          data-testid="studio-update-questions"
          disabled={disabled || loading}
          onClick={() =>
            void submit(async () => {
              let last: StudioOperation | null = null;
              const controller = new AbortController();
              for (const { proof, proposedChecksum } of updates) {
                last = await saveCaseCorrection(study, proof, { proposedChecksum }, controller.signal);
              }
              return last;
            }, 'Check the saved copies before continuing. Only outstanding files need an update.')
          }
        >
          Update question files
        </Button>
      </div>
    );
  }
  if (!pending.length && !working && !refreshNames) {
    const entries = names.map((n) => prepared.get(n)!);
    let review;
    try {
      review = proofSelection(
        data,
        receipts,
        entries.map(({ ref }) => ref)
      );
    } catch {
      return <p role="alert">The verification records changed. Reopen this study to review the saved cases.</p>;
    }
    const replace =
      canPrepare && !proofRequested && previous && !notice && !loading
        ? (ref: StudioTaskReference) =>
            void submit(
              () =>
                startOperation(
                  study,
                  { kind: 'prepare', taskSlugs: [ref.taskSlug], replaceUnobservable: ref },
                  previous.operationId
                ),
              'I couldn’t confirm the new draft. Check Activity and reopen the study before trying again.'
            )
        : undefined;
    return (
      <>
        {notice && <p role="alert">{notice}</p>}
        <ReviewedTests
          key={JSON.stringify(entries.map((e) => [e.ref.stagingId, e.ref.taskChecksum]))}
          entries={entries}
          review={review}
          operations={data.operations}
          proofRequested={proofRequested}
          onReplace={replace}
          submitted={submitted}
          study={study}
          disabled={disabled || loading}
          onApplied={onApplied}
          onActivity={(op) => {
            if (op) setAccepted(op);
            reload();
          }}
        />
      </>
    );
  }
  const replacing = running?.replacingUnobservable;
  return (
    <section className="space-y-3 text-sm" data-testid="studio-guided-setup">
      <p role="status" data-testid="guided-draft-summary">
        {replacing
          ? 'Redrafting ' + replacing
          : running?.command === 'prove'
            ? 'Requesting verification'
            : pendingReceipt && !running
              ? 'Checking saved work'
              : working
                ? 'Preparing tests'
                : resume || repeatFailures.size || failures.size
                  ? 'Preparation paused'
                  : 'Success criteria locked'}{' '}
        ·{' '}
        {running?.command === 'prove'
          ? submitted.size + ' of ' + names.length + ' requests recorded'
          : names.length - pending.length + ' of ' + names.length + ' cases saved'}
      </p>
      {running?.command === 'prove' && (
        <p>
          Verification continues in the workspace. Check Activity for progress. Reopening this study will check the same
          runs.
        </p>
      )}
      {notice && <p role="alert">{notice}</p>}
      {canReviewSaved && startFresh && (
        <div className="space-y-2">
          <p>
            Starting fresh will draft every case again. Your earlier files stay saved. Going back lets you select them
            again.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="back-to-saved-tests"
            disabled={disabled || loading}
            onClick={() => {
              setBackground(undefined);
              setStartFresh(false);
            }}
          >
            Back to saved tests
          </Button>
        </div>
      )}
      {running?.command === 'prepare' && !replacing && running.latestEvent?.taskSlug && (
        <p className="break-words">
          {running.latestEvent.phase === 'staging'
            ? 'Saving'
            : running.latestEvent.phase === 'ready'
              ? 'Saved'
              : 'Drafting'}{' '}
          <strong>{running.latestEvent.taskSlug}</strong>.
          {!running.batch && ' Keep this tab open to continue between cases.'}
        </p>
      )}
      {running?.command === 'prepare' && running.batch && (
        <p>
          Drafting in the background. You can close this tab or terminal. Approval expires{' '}
          <time dateTime={running.batch.expiresAt}>{new Date(running.batch.expiresAt).toLocaleString()}</time>. Reopen
          this study to check progress. If access expires or Studio restarts, sign in and approve the remaining work
          again.
        </p>
      )}
      {unconfirmed && !previous && !working && !notice && (
        <p role="alert">
          I couldn’t confirm that preparation started. Your criteria are locked. Resume here to check for saved work.
        </p>
      )}
      {!working &&
        [...failures].map(([name, reason]) => {
          const task = study.claims_matrix?.rows.find((t) => t.task_slug === name);
          const upload = !refreshNames && !submitted.size && data.pendingUploads?.find((t) => t.taskSlug === name);
          return (
            <div key={name}>
              <p>
                {name} ·{' '}
                {upload
                  ? 'I saved the upload location but couldn’t confirm all its files. Check them without using model credits.'
                  : replaceable.has(name)
                    ? 'The connection ended before I could confirm this save. No proof was requested. Your other saved tests are safe.'
                    : repeatFailures.has(name)
                      ? 'Drafting stopped more than once before saving this case. Review it before trying again.'
                      : failureAdvice[reason]}
              </p>
              {upload && previous && canPrepare && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={disabled || loading}
                  data-testid={'recover-upload-' + name}
                  onClick={() => void command(undefined, undefined, [name], [upload])}
                >
                  Check and recover saved files
                </Button>
              )}
              {task && canRetry(name) && (
                <details key={previous?.operationId} className="mt-2 space-y-2 rounded-lg border p-3">
                  <summary className="cursor-pointer font-medium text-link">Review and retry {name}</summary>
                  <p>{task.prompt_goal}</p>
                  <p>Pass rule · {task.gating_reward_rule}</p>
                  <p>
                    {replaceable.has(name)
                      ? 'The earlier draft may have used model credits. A new draft leaves any unconfirmed files untouched. Only the new files will go to review.'
                      : 'Retrying uses model credits. I’ll draft only this case and keep the other saved cases.'}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={'retry-draft-' + name}
                    disabled={disabled}
                    onClick={() => void command(undefined, name)}
                  >
                    {replaceable.has(name) ? 'Draft this case again using model credits' : 'Retry this case'}
                  </Button>
                </details>
              )}
            </div>
          );
        })}
      {!working && failures.size > 0 && onReviewCases && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={onReviewCases}
          data-testid="review-failed-cases"
        >
          Review cases
        </Button>
      )}
      {!working && refreshNames && (
        <p>
          I’ll give these unverified packages readable names and new checksums. The saved instructions, tests and
          solutions stay the same. Renaming uses no model credits. You can draft missing cases separately.
        </p>
      )}
      {!working && !refreshNames && canResume && remaining.length > 0 && (
        <div className="space-y-2">
          {!inBackground && (
            <p>
              I’ll prepare and save {remaining.length} {remaining.length === 1 ? 'test' : 'tests'} in your workspace.
              {boundQuestions
                ? 'Studio builds the answer checks from the reviewed questions without model calls. Reference matching runs privately during measurement.'
                : 'Drafting uses model credits.'}{' '}
              Keep this tab open to continue between cases. You can review each case before verification.
            </p>
          )}
          {offerBatch && (
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-1 shrink-0"
                data-testid="guided-draft-background"
                aria-describedby={inBackground ? limitsId : undefined}
                disabled={disabled || loading}
                checked={inBackground}
                onChange={(event) =>
                  setBackground(event.target.checked ? { scope: batchScope, retry: false } : undefined)
                }
              />
              Keep drafting in the background if I close this tab or terminal
            </label>
          )}
          {inBackground && (
            <>
              {retries.length > 0 && (
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-1 shrink-0"
                    data-testid="guided-draft-retry"
                    disabled={disabled || loading}
                    checked={background.retry}
                    onChange={(event) => setBackground({ scope: batchScope, retry: event.target.checked })}
                  />
                  <span className="min-w-0 break-words">
                    Retry {retries.join(', ')}. Earlier attempts may already have used model credits.
                  </span>
                </label>
              )}
              <p id={limitsId} role="status">
                {batchCases.length ? (
                  <>
                    Revision {study.revision_num} · {batchCases.length} {batchCases.length === 1 ? 'case' : 'cases'} ·
                    up to one draft and one repair per case. Model credits apply. Total cost is unknown. Approval lasts
                    up to {backgroundPreparationMinutes} minutes. If access expires or Studio restarts, sign in and
                    approve the remaining work again.
                  </>
                ) : (
                  'Only interrupted drafts remain. Confirm the retry to continue.'
                )}
              </p>
            </>
          )}
        </div>
      )}
      {running ? (
        <Button variant="outline" size="sm" disabled={disabled || loading} onClick={() => void command(running)}>
          Stop after current work
        </Button>
      ) : (
        !working &&
        canResume && (
          <Button
            data-testid="guided-draft-all"
            disabled={disabled || loading || (inBackground && !batchCases.length)}
            onClick={() => void prepare()}
          >
            {refreshNames
              ? 'Update test names'
              : inBackground
                ? resume
                  ? 'Resume in background'
                  : 'Prepare in background'
                : repeatFailures.size
                  ? 'Continue with other cases'
                  : resume
                    ? 'Resume preparation'
                    : 'Prepare tests'}
          </Button>
        )
      )}
      <details>
        <summary className="cursor-pointer">View cases</summary>
        <ul className="mt-2 space-y-1">
          {study.claims_matrix?.rows.map((r) => (
            <li key={r.task_slug} className="break-words">
              {inBackground && <strong>{r.task_slug} · </strong>}
              {r.prompt_goal} ·{' '}
              {inBackground && batchCases.includes(r.task_slug)
                ? 'Selected'
                : prepared.has(r.task_slug)
                  ? 'Saved'
                  : failures.has(r.task_slug)
                    ? 'Needs review'
                    : pending.includes(r.task_slug)
                      ? 'Pending'
                      : 'Installed'}
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}

// Mounted only for the exact successful checkpoint the current click authorized.
// Stop, disconnect, older receipts and uncertain outcomes all require a new click.
function ContinueBatch({ onContinue, saved, total }: { onContinue: () => void; saved: number; total: number }) {
  const sent = useRef(false);
  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    onContinue();
  }, [onContinue]);
  return (
    <p role="status" data-testid="guided-draft-summary">
      Preparing tests · {saved} of {total} cases saved
    </p>
  );
}

type Receipts = ReturnType<typeof taskReceipts>;
function ReviewedTests({
  entries,
  review,
  operations,
  proofRequested,
  onReplace,
  submitted,
  study,
  disabled,
  onApplied,
  onActivity,
}: {
  entries: Array<{ op: StudioOperation; ref: StudioTaskReference }>;
  review: ReturnType<typeof proofSelection>;
  operations: StudioOperation[];
  proofRequested: boolean;
  onReplace?: (ref: StudioTaskReference) => void;
  submitted: Receipts['submitted'];
  study: StudySpecRevision;
  disabled: boolean;
  onApplied: () => void;
  onActivity: (op?: StudioOperation) => void;
}) {
  const [drafts, setDrafts] = useState<Awaited<ReturnType<typeof reviewTask>>[]>();
  const [checked, setChecked] = useState(0);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const { user, target } = useKit();
  const [installation, setInstallation] = useState<{ changeId: string; binding: string }>();
  const initial = useRef({ entries, study, submitted });
  const requestingGroup = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    const saved = initial.current;
    async function load() {
      const results = [];
      for (let i = 0; i < saved.entries.length; i += 3) {
        controller.signal.throwIfAborted();
        const group = saved.entries.slice(i, i + 3);
        results.push(
          ...(await Promise.all(group.map(({ op, ref }) => reviewTask(saved.study, op, ref, controller.signal))))
        );
        if (!controller.signal.aborted) setChecked(results.length);
      }
      if (!controller.signal.aborted) setDrafts(results);
    }
    void load().catch(async () => {
      if (controller.signal.aborted) return;
      // Draft completion removes the upload. Reattach to the exact change
      // instead of resubmitting the proof, draft, plan or approval.
      try {
        const path = saved.study.claims_matrix?.suite_name;
        if (!user || !path) throw new Error();
        const references = saved.entries.map(({ ref }) => {
          const proof = saved.submitted.get(ref.taskSlug);
          if (proof && (proof.stagingId !== ref.stagingId || proof.taskChecksum !== ref.taskChecksum))
            throw new Error();
          return ref;
        });
        const changeId = await suiteChangeId(saved.study, references);
        if (controller.signal.aborted) return;
        const binding = await recoverInstallation({
          changeId,
          target,
          user,
          studyId: saved.study.study_id,
          revision: saved.study.revision_num,
          suitePath: path,
          slugs: references.map((p) => p.taskSlug),
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setInstallation({ changeId, binding });
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    });
    return () => controller.abort();
  }, [retry, target, user]);
  if (installation)
    return (
      <StudioTaskAdoption
        changeId={installation.changeId}
        recoveredDraft={installation.binding}
        disabled={disabled}
        onApplied={onApplied}
      />
    );
  if (failed)
    return (
      <div role="alert">
        I couldn’t verify the saved files or installation. Check Activity for earlier runs. No new verification was
        requested.{' '}
        <Button
          variant="outline"
          onClick={() => {
            setFailed(false);
            setChecked(0);
            setRetry((n) => n + 1);
          }}
        >
          Check again
        </Button>
      </div>
    );
  if (!drafts)
    return (
      <p role="status">
        {submitted.size
          ? 'Restoring verification for ' + submitted.size + ' saved ' + (submitted.size === 1 ? 'run' : 'runs') + '…'
          : 'Checking the saved tests against this design…'}{' '}
        {checked} of {entries.length} cases checked.
      </p>
    );
  if (!user) return null;
  // Reviews are collected in entry order. Bind a paid redraft to the exact
  // files reviewed, even if the latest preparation was for a different case.
  const affected = entries.flatMap(({ ref }, i) =>
    drafts[i].unobservable ? [{ ref, canRedraft: drafts[i].canRedraft === true }] : []
  );
  const blocked = affected.length > 0;
  const split = !!review.deferred.length;
  const selected = review.selected.map((t) => t.taskSlug);
  const later = review.deferred.map((t) => t.taskSlug).filter((name) => !review.waiting.has(name));
  const suite = (
    <PrepareTaskSuite
      study={study}
      drafts={drafts}
      prepared={entries.map<ReviewedProofTask>(({ ref }) =>
        split
          ? {
              ...ref,
              proofReview: {
                selected: selected.includes(ref.taskSlug),
                previous: review.previous?.operationId,
                onAccepted: (op) => {
                  requestingGroup.current = false;
                  onActivity(op);
                },
              },
            }
          : ref
      )}
      recovered={[...submitted.values()]}
      corrected={entries.filter(({ op }) => op.corrects).map(({ ref }) => ref.taskSlug)}
      onCorrected={blocked ? undefined : onActivity}
      onWorkingChange={(busy) => {
        // Re-read receipts after an explicit group, including an interrupted
        // response. The new group always needs another review and click.
        const completed = requestingGroup.current && !busy;
        requestingGroup.current = busy && split;
        if (completed) onActivity();
      }}
      disabled={disabled || blocked || (split && !selected.length)}
      onApplied={onApplied}
    />
  );
  if (!blocked && split)
    return (
      <>
        <p className="break-words text-sm" role="status" data-testid="proof-selection">
          {!!selected.length && (
            <>
              This verification covers only {selected.join(', ')}.{' '}
              {!!later.length && <>Review {later.join(', ')} separately after this request. </>}
              Each verification uses compute.{' '}
            </>
          )}
          {!!review.waiting.size && <>Waiting for a verification receipt for {[...review.waiting].join(', ')}.</>}
        </p>
        {!selected.length && (
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            onClick={() => onActivity()}
            data-testid="check-proof-receipts"
          >
            Check saved requests
          </Button>
        )}
        {suite}
      </>
    );
  if (!blocked) return suite;
  return (
    <section className="min-w-0 space-y-3 text-sm">
      <h3 className="font-semibold">Verification is paused</h3>
      <p>A check in each case below always reports missing evidence. Even the reference answer can’t pass.</p>
      {proofRequested && <p>Verification was already requested. Check Activity for details.</p>}
      {affected.map(({ ref, canRedraft }) => {
        const { taskSlug } = ref;
        const attempt = operations.find((op) => op.replacingUnobservable === taskSlug);
        const allowed = canRedraft && onReplace && (!attempt || attempt.canRetryReplacement === true);
        const goal = study.claims_matrix?.rows.find((r) => r.task_slug === taskSlug)?.prompt_goal;
        return (
          <div key={taskSlug} className="space-y-2 break-words rounded border p-3">
            <p>
              <strong>{taskSlug}</strong>
              {goal && goal !== taskSlug && ' · ' + goal}
            </p>
            {!canRedraft && !proofRequested && (
              <p role="alert">
                I couldn’t rule out an earlier verification. Check this upload’s run history before continuing.
              </p>
            )}
            {attempt && (
              <p role="alert">
                Redrafting stopped. Your original files are saved.{' '}
                {!allowed && !proofRequested && 'Check Activity before continuing.'}
              </p>
            )}
            {allowed && (
              <details>
                <summary className="cursor-pointer font-medium text-link">Review and redraft {taskSlug}</summary>
                <p className="my-2">
                  Redrafting uses model credits. I’ll keep the original files and leave all other cases unchanged.
                  You’ll review the new test before verification.
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-auto min-h-10 max-w-full whitespace-normal break-all"
                  data-testid={'redraft-case-' + taskSlug}
                  disabled={disabled}
                  onClick={() => onReplace(ref)}
                >
                  {attempt ? 'Retry redrafting ' : 'Redraft '}
                  {taskSlug}
                </Button>
              </details>
            )}
          </div>
        );
      })}
      {submitted.size
        ? suite
        : drafts.map(({ taskSlug, files }) => (
            <details key={taskSlug} className="rounded border p-2">
              <summary className="cursor-pointer break-words">{taskSlug} · Saved files</summary>
              {files.map(({ path, content }) => (
                <TaskFilePreview key={path} path={path} content={content} />
              ))}
            </details>
          ))}
    </section>
  );
}
