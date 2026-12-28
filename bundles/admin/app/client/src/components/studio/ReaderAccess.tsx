import { type ReactNode, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { escapeInvisibleChars } from '@/lib/assistant';
import { AUTH_FAILURE_EVENT, KitContext } from '@/lib/kit';
import { installedStudyTasks } from '@/lib/studio-operations';
import { setupSuiteUrl } from '@/lib/studio-setup';
import { useStudySubmission } from '@/lib/study-submission';
import { useStudioVisibility } from '@/lib/studio-visibility';
import { validateStep7ArmsPlanClient } from '@/lib/studies';
import type { BenchmarkSuitesResponse } from '../../../../shared/benchmark-types';
import type { ActionConfirmCardData } from '../../../../shared/action-types';
import { studioArmPinError } from '../../../../shared/studio-arm-pins';
import { studioLaunchHistory, type StudioLaunchRecord } from '../../../../shared/studio-launch-history';
import {
  CONTROLLED_QUERY_NOTICE,
  READER_PERMISSIONS,
  RESTRICTED_SANDBOX_NOTICE,
  readerModelPolicyNotice,
  readerRequestCommand,
  type ReaderReview,
} from '../../../../shared/studio-readers';
import {
  controlledQueryStudy,
  metastoreBlocked,
  readerCheckMessage,
  readerDefinitionRecovery,
  readerHoldMessage,
  readerInventory,
  readerIssueMessage,
  studioSetupError,
  validReaderPolicy,
  validReaderVisibility,
} from '../../../../shared/studio-readiness';
import {
  canonicalJsonStringify,
  protectedQuestions,
  type StudyArmsPlan,
  type StudySpecRevision,
} from '../../../../shared/study-types';

interface Props {
  study: StudySpecRevision;
  disabled: boolean;
  submittedRun?: string;
  resume?: { runId?: string };
  onLock?: () => void;
  onReviewCases?: () => void;
  onSeal?: (plan: StudyArmsPlan, suiteDigest: string) => void;
  onApproved?: () => void;
  onLaunchHold?: (hold: boolean) => void;
}

const status = {
  missing: 'No reader profile is registered for this study.',
  unavailable: 'Studio couldn’t verify the reader profile.',
  expired: 'The registration has expired or has too little time left for the full access window.',
  changed: 'The registered readers or comparison settings no longer match this study.',
  available: 'Two readers are registered for review.',
  approved: 'Temporary access approved for one measurement. Launch requires separate confirmation.',
  preparing: 'Preparing temporary reader access.',
  checking: 'Checking each reader’s access and isolation.',
  running: 'Measurement in progress.',
  cleaning: 'Removing temporary access. Cleanup is still in progress.',
  released: 'Temporary access released.',
  attention: 'Cleanup is incomplete. Ask an admin to check remaining grants and reader accounts now.',
  blocked: 'Reader access is blocked. Check with an admin before trying another measurement.',
} satisfies Record<ReaderReview['state'], string>;

const permissions = {
  warehouse: 'warehouse use',
  catalog: 'kit catalog use',
  schema: 'Gateway schema use',
  model: 'model execution',
} as const;

const scopeWarning = 'rounded-md border border-warning-line bg-warning-subtle p-3 text-warning-foreground';

type Profile = ReaderReview &
  Required<Pick<ReaderReview, 'plan' | 'pair' | 'suite' | 'readers' | 'warehouse' | 'minutes' | 'expiresAt'>>;

function hasProfile(review: ReaderReview): review is Profile {
  const { readers, plan, pair, suite, warehouse, minutes, expiresAt } = review;
  const named = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  return !!(
    pair &&
    plan?.arms?.[0]?.reader_pair === pair &&
    !studioArmPinError(plan) &&
    (!review.controlledQuery || plan.job_key === 'cap_harbor_codex') &&
    named(suite) &&
    named(warehouse) &&
    minutes &&
    Number.isSafeInteger(minutes) &&
    minutes > 0 &&
    expiresAt &&
    Number.isSafeInteger(expiresAt) &&
    expiresAt > 0 &&
    Number.isFinite(new Date(expiresAt * 1000).getTime()) &&
    Array.isArray(readers) &&
    readers.length === 2 &&
    readers.every(
      (side) =>
        named(side?.label) &&
        named(side.catalog) &&
        Number.isInteger(side.objects) &&
        side.objects > 0 &&
        (side.mode === 'existing' || side.mode === 'temporary')
    ) &&
    review.visibility === undefined &&
    validReaderPolicy(review) &&
    ((!review.allowSyntheticNames && !review.restrictedSandbox) ||
      (review.protectedGrading === true && readers.every((side) => side.mode === 'existing'))) &&
    readers[0].catalog !== readers[1].catalog
  );
}

function matchesSeal(review: Profile, study: StudySpecRevision) {
  return Boolean(
    study.study_lock_digest &&
      (!review.controlledQuery || controlledQueryStudy(study)) &&
      review.protectedGrading === (protectedQuestions(study.claims_matrix) ? true : undefined) &&
      (!(review.allowSyntheticNames || review.restrictedSandbox) ||
        study.claims_matrix?.measurement_mode === 'pilot') &&
      study.claims_matrix?.suite_name === review.suite &&
      canonicalJsonStringify(study.arms_plan) === canonicalJsonStringify(review.plan)
  );
}

function profileDeadline(review: Profile) {
  // The entire measurement window must fit before the registration expires.
  return (review.expiresAt - review.minutes * 60) * 1000;
}

function Timestamp({ seconds }: { seconds: number }) {
  const date = new Date(seconds * 1000);
  return <time dateTime={date.toISOString()}>{date.toLocaleString(undefined, { timeZoneName: 'short' })}</time>;
}

function LastChecked() {
  const [checkedAt] = useState(() => Math.floor(Date.now() / 1000));
  return (
    <p className="text-xs text-muted-foreground tabular-nums">
      Last checked <Timestamp seconds={checkedAt} />
    </p>
  );
}

// An incomplete request is deliberately invalid as an enrollment. An admin
// chooses the dedicated identities, allowed probes and expiration separately.
function RegistrationRequest({ review }: { review: ReaderReview }) {
  const details = review.registration;
  if (!details || review.state !== 'missing') return null;
  const request = {
    version: 1,
    workspace_id: details.workspace,
    study_id: review.studyId,
    suite: details.suite,
    model: details.model,
    warehouse_id: details.warehouse,
    minutes: 120,
    expires_at: null,
    readers: ['current', 'modeled'].map((label) => ({ label, application_id: null, tables: [], domain: 'tools' })),
    protected: [],
  };
  return (
    <div className="space-y-1">
      <a
        className="text-link underline"
        download={review.studyId + '.json'}
        href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(request, null, 2))}
      >
        Download access request for an admin
      </a>
      <p className="text-xs text-muted-foreground">
        Includes study and workspace settings. No credentials or case contents. Refresh access after registration.
      </p>
    </div>
  );
}

export function ControlledQueryNotice() {
  return (
    <div className="space-y-1 rounded-md border border-info-line bg-info-subtle p-3 text-sm">
      <p className="font-semibold">First readout · Restricted Sandbox · Codex with Astra High</p>
      <p>{CONTROLLED_QUERY_NOTICE}</p>
      <p>
        Each Sandbox gets AI Gateway access only. The trusted runner executes SQL as each verified reader, limited to
        that reader’s approved tables. The tool adds no permissions. Reader accounts can have wider access outside the
        Sandbox.
      </p>
    </div>
  );
}

function VisibilityEvidence({ visibility, review }: { visibility: ReaderReview['visibility']; review?: ReaderReview }) {
  if (
    !visibility ||
    (review ? !validReaderVisibility(review, visibility) : visibility !== 'hidden' && visibility !== 'names_only')
  )
    return <p role="alert">Visibility evidence is incomplete. Review reader access before continuing.</p>;
  if (review?.controlledQuery)
    return (
      <p>
        The controlled query tool and Sandbox checks kept restricted names hidden on both sides. This verifies access
        only. Review answer scores separately.
      </p>
    );
  if (review?.restrictedSandbox)
    return (
      <p>
        Verified inside the trial Sandboxes · Restricted names stayed hidden and direct catalog API access was denied.
        This checks access only. Review answer scores separately.
      </p>
    );
  return (
    <p>
      Verified ·{' '}
      {visibility === 'hidden'
        ? 'Restricted names were hidden from both readers.'
        : 'Both readers could confirm known names only.'}{' '}
      The checks found no access to the other side’s data or definitions, or to the answer key.
    </p>
  );
}

export function SyntheticNamesNotice({ visibility }: { visibility?: ReaderReview['visibility'] }) {
  return (
    <div className="space-y-1 rounded-md border border-border p-3 text-sm">
      <p>
        <strong>Synthetic study only.</strong> Both existing readers may confirm already-known object names only with
        equivalent visibility on both sides. Neither reader may see the other side’s data or definitions, other
        restricted metadata, or the answer key.
      </p>
      {visibility && <VisibilityEvidence visibility={visibility} />}
    </div>
  );
}

function Scope({ profile }: { profile: Profile }) {
  const { readers, plan, warehouse, minutes, expiresAt, suite } = profile;
  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-2">
        {readers.map((side, index) => (
          <div key={side.catalog} className="min-w-0 rounded-lg border border-border bg-muted/20 p-3">
            <h4 className="font-semibold">{index === 0 ? 'Current data' : 'Modeled data'}</h4>
            <p>
              {escapeInvisibleChars(side.label)} · {side.mode === 'temporary' ? 'Temporary reader' : 'Existing reader'}
            </p>
            <p>
              Catalog · <code>{escapeInvisibleChars(side.catalog)}</code>
            </p>
            <p>
              {side.objects} approved {side.objects === 1 ? 'object' : 'objects'}
            </p>
            {side.mode === 'temporary' && <p>Joins its approved data group during each approved use.</p>}
          </div>
        ))}
      </div>
      <div className="space-y-1">
        <p>
          Benchmark · <code>{escapeInvisibleChars(suite)}</code>
        </p>
        <p>SQL warehouse · {escapeInvisibleChars(warehouse)}</p>
        <p>
          Model · {plan.job_key === 'cap_harbor_codex' ? 'Codex · Astra · High reasoning' : 'Claude Code'} ·{' '}
          {plan.current_model}
        </p>
        <p>Access window · {minutes} minutes</p>
        <p>
          Registration expires · <Timestamp seconds={expiresAt} />
        </p>
      </div>
      <p>
        Both sides use the same cases, model and read-only Ontology tools for domain listing, search and asset lookup.
        Studio checks access and isolation before measurement.
      </p>
      <div>
        <h4 className="font-semibold">Studio adds only missing permissions</h4>
        {profile.protectedGrading && (
          <p>
            The evaluation runner also needs temporary catalog and schema usage and SELECT on the one registered answer
            table. Neither reader receives those permissions. Studio verifies cleanup after each use.
          </p>
        )}
        <ul className="list-disc pl-5">
          {READER_PERMISSIONS.map((permission) => (
            <li key={permission}>{permission}</li>
          ))}
        </ul>
      </div>
      {profile.allowSyntheticNames && <SyntheticNamesNotice />}
      {profile.restrictedSandbox && !profile.controlledQuery && profile.state === 'available' && (
        <p>{RESTRICTED_SANDBOX_NOTICE}</p>
      )}
      <p>
        Each reader uses dedicated, short-lived credentials. Cleanup revokes these credentials and removes only the
        grants Studio added. Existing readers and preexisting grants are preserved.
        {readers.some((side) => side.mode === 'temporary') && (
          <>
            {' '}
            Cleanup removes each temporary reader from its data group and deactivates it. An account admin must then
            delete it.
          </>
        )}
      </p>
      {profile.protectedGrading ? (
        <p>
          Each separately confirmed known-answer check temporarily activates both readers and the protected grader.
          Readers join the dedicated model group only during use. The SQL engine checks each identity and membership.
          Studio verifies access and isolation, then removes added access before testing synthetic controls. The check
          makes no model calls. Compute charges may apply. One paid measurement requires separate confirmation and
          repeats the access checks.
        </p>
      ) : (
        <p>
          Approval covers one measurement only. Known-answer and consistency checks use standard controls with no live
          data.
        </p>
      )}
    </div>
  );
}

// Studio owns each lock request and sets disabled until it settles. Consume
// the click synchronously, before Studio can render that pending state.
function LockButton({
  disabled,
  profile,
  action,
  children,
}: {
  disabled: boolean;
  profile: Profile;
  action: () => void;
  children: string;
}) {
  const ready = useRef(false);
  useLayoutEffect(() => {
    ready.current = !disabled;
    return () => {
      ready.current = false;
    };
  }, [disabled, profile]);
  function lock() {
    if (!ready.current || Date.now() >= profileDeadline(profile)) return;
    ready.current = false;
    action();
  }
  return (
    <Button type="button" size="sm" disabled={disabled} onClick={lock}>
      {children}
    </Button>
  );
}

// A scoped 403 on reader or benchmark review must leave the Studio editor
// intact. Only a sign-in failure should reset the surrounding conversation.
function useReviewRead<T>(url: string | null, timeoutMs: number, after?: ReaderReview | string | null) {
  const [revision, reload] = useReducer((n: number) => n + 1, 0);
  const request = useMemo(() => ({ url, revision, after }), [url, revision, after]);
  const [result, setResult] = useState<{
    request: typeof request;
    data: T | null;
    status: number;
    checkedAt: number;
  }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const receive = (status: number, data: T | null) => {
      if (controller.signal.aborted) return;
      if (status === 401) window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
      setResult({ request, data, status, checkedAt: Date.now() });
    };
    const timer = setTimeout(() => {
      receive(408, null);
      controller.abort();
    }, timeoutMs);
    void fetch(url, { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => receive(response.status, response.ok ? ((await response.json()) as T) : null))
      .catch(() => receive(0, null))
      .finally(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [url, request, timeoutMs]);
  const current = result?.request.url === url ? result : undefined;
  const loading = !!url && current?.request !== request;
  return {
    data: current?.data ?? null,
    checkedAt: current?.checkedAt,
    loading,
    denied: !loading && current?.status === 403,
    reload,
  };
}

// Launch history binds the run to the lock. Reader access independently
// verifies the profile, approval and cleanup for that same run.
export type ReaderVerificationResult = {
  reason?: string;
  loading: boolean;
  allowSyntheticNames?: true;
  restrictedSandbox?: true;
  controlledQuery?: true;
  visibility?: ReaderReview['visibility'];
  matchesSummary: (card: ActionConfirmCardData) => boolean;
  verify: () => Promise<boolean>;
};
export function ReaderVerification({
  study,
  run,
  checking = false,
  children,
}: {
  study: StudySpecRevision;
  run?: string;
  checking?: boolean;
  children: (result: ReaderVerificationResult) => ReactNode;
}) {
  return children(useReaderVerification(study, checking, run));
}

function useReaderVerification(study: StudySpecRevision, checking: boolean, run?: string): ReaderVerificationResult {
  const url = run || checking ? `/api/cc/studies/${encodeURIComponent(study.study_id)}/reader-access` : null;
  const scope = JSON.stringify([study.revision_num, study.study_lock_digest, study.value_card_digest, run]);
  const { data, checkedAt, loading, reload } = useReviewRead<ReaderReview>(url, 30_000, scope);
  function problem(review: ReaderReview | null, at?: number) {
    if (!review || review.studyId !== study.study_id || review.revision !== study.revision_num)
      return 'Could not verify reader access for this study. Refresh before measuring.';
    if (metastoreBlocked(review)) return readerHoldMessage(review, protectedQuestions(study.claims_matrix));
    const check = review.preflight;
    if (
      review.state !== 'approved' ||
      review.issue ||
      !hasProfile(review) ||
      !matchesSeal(review, study) ||
      !review.protectedGrading ||
      !at ||
      at >= profileDeadline(review)
    )
      return 'Check the temporary reader and grader approval for this locked study. Measurement is on hold.';
    if (checking && check === undefined) return undefined;
    if (
      !check ||
      typeof check.run !== 'string' ||
      !/^[1-9]\d{0,17}$/.test(check.run) ||
      (!checking && check.run !== run) ||
      !Number.isSafeInteger(check.seconds) ||
      check.seconds < 0 ||
      check.seconds > 14400
    )
      return 'Reader verification and cleanup could not be matched to this known-answer run. Measurement is on hold.';
    if (checking && check.state === 'blocked' && check.issue !== 'cleanup') {
      if (review.controlledQuery && readerInventory(review).unverifiedCheck)
        return 'Review the failed reader check and verify cleanup before continuing.';
      return undefined;
    }
    if (check.state !== 'released' || check.issue !== undefined || check.side !== undefined)
      return readerCheckMessage(check, review.controlledQuery) + ' Measurement is on hold.';
    if (!validReaderVisibility(review, check.visibility))
      return 'The visibility evidence does not match the approved reader policy. Measurement is on hold.';
    return undefined;
  }
  const reason = !url ? undefined : loading ? 'Checking reader verification and cleanup…' : problem(data, checkedAt);
  return {
    reason,
    loading,
    allowSyntheticNames: reason ? undefined : data?.allowSyntheticNames,
    restrictedSandbox: reason ? undefined : data?.restrictedSandbox,
    controlledQuery: reason ? undefined : data?.controlledQuery,
    visibility: !reason && run && data?.allowSyntheticNames ? data.preflight?.visibility : undefined,
    matchesSummary(card) {
      const fields = typeof card.params_summary === 'string' ? card.params_summary.split(/\s+/) : [];
      if (
        fields.some(
          (field) =>
            /^(?:restricted[_-]?sandbox|controlled[_-]?query|(?:allow[_-]?)?synthetic[_-]?names)(?:=|$)/i.test(field) &&
            !/^(?:restricted_sandbox|controlled_query|synthetic_names)=/.test(field)
        )
      )
        return false;
      function matches(key: string, value?: string) {
        const pins = fields.filter((field) => field === key || field.startsWith(key + '='));
        return value === undefined ? !pins.length : pins.length === 1 && pins[0] === key + '=' + value;
      }
      const notes = card.trial_only_model_notes ?? [];
      if (!Array.isArray(notes) || !notes.every((note) => typeof note === 'string')) return false;
      const restricted = !!url && data?.restrictedSandbox === true;
      const controlled = !!url && data?.controlledQuery === true;
      const notice = controlled ? CONTROLLED_QUERY_NOTICE : RESTRICTED_SANDBOX_NOTICE;
      const joined = notes.join(' ');
      if (
        !matches('restricted_sandbox', restricted ? 'true' : undefined) ||
        !matches('controlled_query', controlled ? 'true' : undefined) ||
        joined.split(RESTRICTED_SANDBOX_NOTICE).length - 1 !== Number(restricted && !controlled) ||
        joined.split(CONTROLLED_QUERY_NOTICE).length - 1 !== Number(controlled) ||
        (restricted && notes.at(-1) !== notice)
      )
        return false;
      if (!url) return matches('synthetic_names');
      if (
        reason ||
        !data?.pair ||
        !matches('isolated_readers', data.pair) ||
        !matches('verify_before_launch', checking ? 'true' : undefined)
      )
        return false;
      if (!data.allowSyntheticNames) return matches('synthetic_names');
      return (
        matches('synthetic_names', 'true') &&
        Array.isArray(card.trial_only_model_notes) &&
        card.trial_only_model_notes.some(
          (note) => typeof note === 'string' && /synthetic/i.test(note) && /\bnames\b/i.test(note)
        )
      );
    },
    async verify() {
      if (!url || loading || problem(data, Date.now())) return false;
      try {
        const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(30_000) });
        if (response.status === 401) window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
        if (response.ok) {
          const next = (await response.json()) as ReaderReview;
          if (
            !problem(next, Date.now()) &&
            next.restrictedSandbox === data?.restrictedSandbox &&
            next.controlledQuery === data?.controlledQuery &&
            next.allowSyntheticNames === data?.allowSyntheticNames &&
            next.preflight?.visibility === data?.preflight?.visibility
          )
            return true;
        }
      } catch {
        // A stale success cannot authorize a launch after a failed read.
      }
      reload();
      return false;
    },
  };
}

function Seal({ study, disabled, onSeal, profile }: Props & { profile: Profile }) {
  const kit = useContext(KitContext);
  const match = study.claims_matrix?.suite_name === profile.suite;
  const count = study.claims_matrix?.rows.length ?? 0;
  const listing = useReviewRead<BenchmarkSuitesResponse>(
    match && count ? setupSuiteUrl(study, kit?.target) : null,
    120_000
  );
  if (!match)
    return <p role="alert">Choose the registered benchmark in the case editor before sealing this comparison.</p>;
  if (!count) return <p>Add cases to the registered benchmark before sealing.</p>;
  if (listing.loading) return <p role="status">Checking the installed cases and their proof…</p>;
  // Uploaded drafts and manually recorded proof cannot establish that the installed
  // benchmark has the reviewed cases, scoring rules and passing proof.
  const check = installedStudyTasks(study, listing.data);
  if (check.state !== 'ready') {
    const advice = {
      unavailable: 'Studio couldn’t verify the installed benchmark. Refresh to check again.',
      different: 'The installed cases or scoring rules differ from the saved plan.',
      manual: 'Review the benchmark and scoring rules in the case editor.',
      missing: 'Install and prove the saved cases before sealing the comparison.',
      partial: 'Some saved cases still need to be installed and proven.',
      unproven: 'Some installed cases still need matching proof.',
    };
    return <p role="status">{advice[check.state]}</p>;
  }
  const { plan } = profile;
  if (
    studioSetupError(study, plan) ||
    !validateStep7ArmsPlanClient(study, plan, study.metrics, study.claims_matrix, study.environment, kit?.catalog).ok
  )
    return <p role="alert">Review the saved criteria, checks and run settings before sealing this plan.</p>;
  return (
    <div className="space-y-2">
      <p>
        {count} verified {count === 1 ? 'case' : 'cases'} × {plan.attempts}{' '}
        {plan.attempts === 1 ? 'attempt' : 'attempts'} × 2 readers · {count * plan.attempts * 2} planned trials. Sealing
        fixes the cases and run settings. Access approval and launch are separate steps.
      </p>
      <LockButton
        key={check.suiteDigest}
        disabled={disabled}
        profile={profile}
        action={() => onSeal?.(plan, check.suiteDigest)}
      >
        {profile.protectedGrading ? 'Lock first readout' : 'Seal comparison plan'}
      </LockButton>
      {profile.protectedGrading && (
        <p>
          Studio checks the submission format with synthetic controls and matches answers privately in the measurement.
          It skips paid consistency trials. This readout cannot authorize promotion.
        </p>
      )}
    </div>
  );
}

const POLL_LIMIT = 60;
const STALE = 'This study or reader profile changed. Reopen the latest revision and review access again.';
const UNCERTAIN = 'Studio couldn’t confirm the approval. Refresh access before trying again.';

type Measurement = { runId: string; status: 'running' | 'cancelled' | 'failed' | 'finished' };

function matchingHistory(study: StudySpecRevision, history: unknown) {
  const parsed = studioLaunchHistory.safeParse(history);
  if (!parsed.success) return;
  const { studyId, revision, studyLockDigest, valueCardDigest, launches } = parsed.data;
  if (
    studyId !== study.study_id ||
    revision !== study.revision_num ||
    studyLockDigest !== study.study_lock_digest ||
    valueCardDigest !== study.value_card_digest
  )
    return;
  return launches;
}

function matchingMeasurement(launches: StudioLaunchRecord[], expectedRun?: string): Measurement | undefined {
  const run = launches.find((record) => record.kind === 'measurement');
  if (!run?.runId || (expectedRun && run.runId !== expectedRun)) return;
  const runId = run.runId;
  if (run.status === 'succeeded') return { runId, status: 'finished' };
  if (run.status === 'failed') return { runId, status: run.stopped?.reason === 'cancelled' ? 'cancelled' : 'failed' };
  if (run.status === 'running' && launches.every((record) => record === run || record.status === 'succeeded'))
    return { runId, status: 'running' };
  return undefined;
}

function ReaderPanel(props: Props) {
  const { study, disabled, submittedRun, resume, onLock, onReviewCases, onSeal, onApproved, onLaunchHold } = props;
  const { opened, visible } = useStudioVisibility();
  const url = `/api/cc/studies/${encodeURIComponent(study.study_id)}/reader-access`;
  const { data, loading, denied, reload } = useReviewRead<ReaderReview>(opened ? url : null, 30_000);
  const [posted, setPosted] = useState<ReaderReview>();
  const [failure, setFailure] = useState<string>();
  const [checked, setChecked] = useState(false);
  const confirmation = useRef<HTMLInputElement>(null);
  const [attested, setAttested] = useState(false);
  const attestation = useRef<HTMLInputElement>(null);
  const [sending, setSending] = useState(false);
  const post = useRef<AbortController | null>(null);
  const [polls, setPolls] = useState(0);
  const [now, setNow] = useState(Date.now);
  const snapshot = posted ?? data;
  const stale = snapshot && (snapshot.studyId !== study.study_id || snapshot.revision !== study.revision_num);
  const review = stale ? null : snapshot;
  const protectedStudy = protectedQuestions(study.claims_matrix);
  const supportsControlledQuery = controlledQueryStudy(study, review);
  const controlledDefault = supportsControlledQuery && review?.protectedGrading && review.broadMetastoreOwner;
  const blocked = metastoreBlocked(review);
  const profile = review && hasProfile(review) ? review : null;
  const invalidScope =
    review &&
    (!validReaderPolicy(review) ||
      (review.controlledQuery && !supportsControlledQuery) ||
      (review.restrictedSandbox &&
        (!protectedStudy || (['approved', 'available'].includes(review.state) && !profile))));
  const unverified = !!review && !!readerInventory(review).unverifiedCheck;
  useLayoutEffect(() => {
    if (review) onLaunchHold?.(blocked || !!invalidScope || unverified);
  }, [review, blocked, invalidScope, unverified, onLaunchHold]);
  const check = protectedStudy ? review?.preflight : undefined;
  const sealed = study.status === 'study_locked';
  const deadline =
    profile && (profile.state === 'available' || profile.state === 'approved') ? profileDeadline(profile) : null;
  let state = review?.state;
  if (state === 'available' || state === 'approved') {
    if (!profile) state = 'unavailable';
    else if (
      profile.protectedGrading !== (protectedStudy ? true : undefined) ||
      ((sealed || state === 'approved') && !matchesSeal(profile, study))
    )
      state = 'changed';
    else if (deadline !== null && now >= deadline) state = 'expired';
  }
  // A queued run can end before the controller writes anything. Check the
  // same run after each approved snapshot, using one bounded timer for both.
  const approved = state === 'approved' && !review?.issue && !blocked;
  const [observed, setObserved] = useState<Measurement>();
  const ended = approved && observed && observed.status !== 'running' ? observed.status : undefined;
  const checkHistory =
    visible &&
    approved &&
    !ended &&
    (submittedRun || resume || protectedStudy) &&
    !posted &&
    study.status !== 'archived';
  const history = useReviewRead<unknown>(
    checkHistory ? `/api/cc/studies/${encodeURIComponent(study.study_id)}/launch-history` : null,
    30_000,
    review
  );
  const launches = checkHistory && !history.loading && matchingHistory(study, history.data);
  const run = launches ? matchingMeasurement(launches, submittedRun ?? resume?.runId ?? observed?.runId) : undefined;
  const known =
    protectedStudy && launches && launches.length === 1 && launches[0].kind === 'known_answer'
      ? launches[0]
      : undefined;
  const matchingCheck = !!known?.runId && known.runId === check?.run;
  // A retry can end before activation. Keep safety warnings, but never
  // present the previous check's diagnosis or release as the new outcome.
  const showCheck =
    check &&
    (check.issue === 'cleanup' ||
      !['blocked', 'released'].includes(check.state) ||
      (matchingCheck && (known?.status === 'failed' || (known?.status === 'succeeded' && check.state === 'released'))));
  const startingCheck =
    !matchingCheck &&
    (known?.status === 'running' || known?.status === 'pending') &&
    (!check || (['blocked', 'released'].includes(check.state) && check.issue !== 'cleanup'));
  const retry =
    !unverified &&
    matchingCheck &&
    known?.status === 'failed' &&
    ((check?.state === 'blocked' && check.issue !== 'cleanup') ||
      (check?.state === 'released' &&
        !check.issue &&
        !check.side &&
        review &&
        validReaderVisibility(review, check.visibility)));
  const recovery =
    review &&
    readerDefinitionRecovery(study, review, state === 'blocked' ? review.issue : retry ? check?.issue : undefined);
  // Pin the first verified run on resume. A refresh can discover cleanup
  // after it ends, but cannot revive the old submission.
  if (run && run.status !== observed?.status) setObserved(run);
  const waiting = checkHistory && !history.loading && (!!submittedRun || run?.status === 'running');
  const active =
    waiting ||
    known?.status === 'running' ||
    known?.status === 'pending' ||
    [state, check?.state].some((s) => s === 'preparing' || s === 'checking' || s === 'running' || s === 'cleaning');
  // The driver records setup time immediately after both live probes pass.
  // Zero means no verified duration. The controller preserves it after cleanup.
  const preparedIn =
    (state === 'running' || state === 'released') && !review?.issue && Number.isSafeInteger(review?.seconds)
      ? review?.seconds
      : undefined;

  useEffect(() => {
    if (deadline === null || now >= deadline) return;
    // Browser timers take a signed 32-bit delay. A longer registration must
    // not become a zero-delay timeout.
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2_147_483_647, Math.max(0, deadline - Date.now())));
    return () => clearTimeout(timer);
  }, [deadline, now]);

  useEffect(() => {
    if (!visible || !active || loading || polls >= POLL_LIMIT) return;
    const timer = setTimeout(() => {
      setPolls((n) => n + 1);
      setPosted(undefined);
      reload();
    }, 15_000);
    return () => clearTimeout(timer);
  }, [visible, active, loading, polls, reload]);

  useLayoutEffect(() => () => post.current?.abort(), []);

  function refresh() {
    if (loading || sending) return;
    setFailure(undefined);
    setPosted(undefined);
    setChecked(false);
    setAttested(false);
    setNow(Date.now());
    setPolls(0);
    reload();
  }

  const problem =
    failure ||
    (blocked && readerHoldMessage(review, protectedStudy)) ||
    (invalidScope && STALE) ||
    (stale
      ? STALE
      : denied
        ? 'Only the study owner with approver access can review these readers.'
        : !loading && !review
          ? 'Studio couldn’t check reader access. Your saved cases are unchanged. Refresh to try again.'
          : null);
  const available = !loading && !problem && !review?.issue && !check && state === 'available' && profile;
  const busy = disabled || !visible || sending;
  const requestable =
    state === 'missing' && !study.study_lock_digest && (study.status === 'draft' || study.status === 'card_locked');
  const needsAdmin = state === 'missing' || state === 'unavailable' || state === 'expired' || state === 'changed';

  async function approve() {
    if (
      !available ||
      !sealed ||
      !checked ||
      !confirmation.current?.checked ||
      (available.allowSyntheticNames && (!attested || !attestation.current?.checked)) ||
      busy ||
      post.current ||
      Date.now() >= profileDeadline(available)
    )
      return;
    const controller = new AbortController();
    post.current = controller;
    setChecked(false);
    setAttested(false);
    setSending(true);
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CAP-Request': '1', 'X-Requested-With': 'fetch' },
        body: JSON.stringify({
          revision: study.revision_num,
          pair: available.pair,
          approve: true,
          ...(available.protectedGrading && { protectedGrading: true, verifyBeforeLaunch: true }),
          ...(available.allowSyntheticNames && { allowSyntheticNames: true }),
          ...(available.restrictedSandbox && { restrictedSandbox: true }),
          ...(available.controlledQuery && { controlledQuery: true }),
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        setFailure(response.status === 403 ? 'Approver access is required. Refresh to check your access.' : UNCERTAIN);
        return;
      }
      const next = (await response.json()) as ReaderReview;
      controller.signal.throwIfAborted();
      if (
        next.studyId !== study.study_id ||
        next.revision !== study.revision_num ||
        (next.pair !== undefined && next.pair !== available.pair)
      ) {
        setFailure(STALE);
        return;
      }
      if (metastoreBlocked(next)) {
        setPosted(next);
        return;
      }
      if (
        next.allowSyntheticNames !== available.allowSyntheticNames ||
        next.restrictedSandbox !== available.restrictedSandbox ||
        next.controlledQuery !== available.controlledQuery
      ) {
        setFailure(STALE);
        return;
      }
      if (next.state !== 'approved') {
        if (next.state === 'available') setFailure(UNCERTAIN);
        else setPosted(next);
        return;
      }
      if (!hasProfile(next) || !matchesSeal(next, study) || next.issue || Date.now() >= profileDeadline(next)) {
        setFailure(UNCERTAIN);
        return;
      }
      setPosted(next);
    } catch {
      setFailure(UNCERTAIN);
      return;
    } finally {
      clearTimeout(timer);
      post.current = null;
      setSending(false);
    }
    onApproved?.();
  }

  if (!opened) return null;
  return (
    <section
      className="space-y-3 rounded-xl border border-border bg-card p-4 text-sm [overflow-wrap:anywhere]"
      data-testid="reader-access"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold">Reader access · Revision {study.revision_num}</h3>
        <Button type="button" size="sm" variant="outline" disabled={loading || sending} onClick={refresh}>
          Refresh access
        </Button>
      </div>
      {problem ? (
        <p role="alert">{problem}</p>
      ) : loading && !active ? (
        <p role="status">Checking reader access…</p>
      ) : (
        state && (
          <>
            <div role={state === 'attention' || state === 'blocked' ? 'alert' : 'status'} className="space-y-1">
              <p className="font-medium">
                {ended
                  ? `Measurement ${ended}. No reader setup status was reported.`
                  : history.loading
                    ? 'Checking measurement status…'
                    : waiting
                      ? 'Access approved for one measurement. Waiting for reader setup.'
                      : protectedStudy && approved
                        ? 'Temporary access approved for verification and one measurement. Confirm each launch separately.'
                        : status[state]}
              </p>
              {review?.issue && (
                <p className={review.issue === 'sandbox_scope' ? scopeWarning : undefined}>
                  {readerIssueMessage(review.issue, review.controlledQuery)}
                </p>
              )}
              {state === 'released' &&
                !review?.issue &&
                (review?.allowSyntheticNames || review?.restrictedSandbox || review?.visibility !== undefined) && (
                  <VisibilityEvidence
                    review={review}
                    visibility={
                      protectedStudy && study.claims_matrix?.measurement_mode === 'pilot'
                        ? review.visibility
                        : undefined
                    }
                  />
                )}
              {startingCheck && <p>Waiting for reader status from the new check.</p>}
              {showCheck && (
                <div
                  role={check.issue || check.state === 'blocked' || check.state === 'attention' ? 'alert' : 'status'}
                >
                  <p className={check.issue === 'sandbox_scope' ? scopeWarning : undefined}>
                    {readerCheckMessage(check, review?.controlledQuery)}
                  </p>
                  {matchingCheck &&
                    check.state === 'released' &&
                    !check.issue &&
                    !check.side &&
                    review &&
                    (review.allowSyntheticNames || review.restrictedSandbox || check.visibility !== undefined) && (
                      <VisibilityEvidence review={review} visibility={approved ? check.visibility : undefined} />
                    )}
                  {matchingCheck &&
                    check.state === 'released' &&
                    !check.issue &&
                    Number.isSafeInteger(check.seconds) &&
                    check.seconds > 0 && (
                      <p>
                        Access preparation took {check.seconds} {check.seconds === 1 ? 'second' : 'seconds'}.
                      </p>
                    )}
                </div>
              )}
              {recovery ? (
                <p className={scopeWarning}>{recovery}</p>
              ) : retry ? (
                <p>
                  The known-answer run failed and cleanup is confirmed. Resolve the issue, then review and confirm
                  <code> eval known-answer {study.study_id}</code> again on this locked study. Measurement remains on
                  hold.
                </p>
              ) : known &&
                !matchingCheck &&
                (known.status === 'failed' || known.status === 'succeeded') &&
                (!check || (['released', 'blocked'].includes(check.state) && check.issue !== 'cleanup')) ? (
                <p role="alert">
                  The latest check ended without a matching access record. Refresh access first. If the record stays
                  missing, have an admin confirm that no temporary access remains. Then use{' '}
                  <code>eval reuse {study.study_id} --as NEW_ID</code> and review the readers again. The installed
                  benchmark stays available.
                </p>
              ) : known &&
                (!matchingCheck || check?.state !== 'released' || check.issue || known.status === 'failed') ? (
                <p>Measurement is on hold until this known-answer run succeeds and its access cleanup is verified.</p>
              ) : null}
              {review?.needed?.map((keys, index) => (
                <p key={index === 0 ? 'current' : 'modeled-data'}>
                  {index === 0 ? 'Current data' : 'Modeled data'} ·{' '}
                  {keys.length
                    ? 'Needed ' + keys.map((key) => permissions[key]).join(', ')
                    : 'Already had the required execution permissions'}
                </p>
              ))}
              {review?.handoff && (
                <p>
                  Temporary readers were deactivated. An account admin can review the deletion handoff for run{' '}
                  {review.handoff}.
                </p>
              )}
              {preparedIn != null && preparedIn > 0 && (
                <p>
                  Access preparation took {preparedIn} {preparedIn === 1 ? 'second' : 'seconds'}.
                </p>
              )}
              {!loading && !sending && <LastChecked />}
              {active && polls === POLL_LIMIT && !loading && (
                <p>Automatic updates paused. Refresh access for the latest status.</p>
              )}
            </div>
            {review?.controlledQuery && <ControlledQueryNotice />}
            {review && requestable && (
              <div className="space-y-2">
                <h4 className="font-semibold">Prepare a private reader request</h4>
                {review.registration?.model && (
                  <p>
                    Reader model · <code>{escapeInvisibleChars(review.registration.model)}</code>
                  </p>
                )}
                <p>{readerModelPolicyNotice(review.modelPolicy)}</p>
                {controlledDefault ? (
                  <>
                    <p>
                      Broad metastore ownership makes controlled query the default for this new request. An
                      administrator must review and register two existing readers. Registration alone cannot verify
                      isolation.
                    </p>
                    <ControlledQueryNotice />
                  </>
                ) : protectedStudy && review.protectedGrading ? (
                  <>
                    <p>
                      New protected studies use two existing readers and restricted Sandboxes by default. Prepare the
                      private request in the terminal. Registration alone cannot verify isolation.
                    </p>
                    <p>{RESTRICTED_SANDBOX_NOTICE}</p>
                  </>
                ) : null}
                <p>
                  Use <code>/readers</code> in terminal Studio to inspect the two existing reader identities and prepare
                  a private proposal for operator review. Or run this command, replacing <code>PROFILE</code> with your
                  Databricks profile.
                </p>
                <code className="block select-all rounded bg-muted p-2">
                  {readerRequestCommand(study.study_id)}
                  {controlledDefault && ' --controlled-query'}
                </code>
                {!protectedStudy && <RegistrationRequest review={review} />}
                <p>
                  Preparing a request grants no access. After registration and plan sealing, approve temporary access
                  and confirm launch separately. The runner must verify each reader can read its own side and cannot
                  read the other side or the protected answers.
                </p>
              </div>
            )}
            {state === 'missing' && !requestable ? (
              <p>Ask an admin to check the original reader registration for this study.</p>
            ) : (
              needsAdmin &&
              !review?.registration && (
                <p>
                  Ask an admin to register two distinct readers, their data scopes, the benchmark and the warehouse. A
                  dedicated single-model reader group keeps the existing model audience unchanged. Your saved cases are
                  unchanged.
                </p>
              )
            )}
            {profile && <Scope profile={profile} />}
            {available && study.status === 'draft' && onLock && (
              <div className="space-y-2">
                <p>Locking fixes the saved success criteria. It grants no access and starts no tests.</p>
                <LockButton disabled={busy} profile={available} action={onLock}>
                  Lock success criteria
                </LockButton>
              </div>
            )}
            {available && study.status === 'card_locked' && onSeal && (
              <Seal {...props} profile={available} disabled={busy} />
            )}
            {available && sealed && (
              <div className="space-y-3 border-t pt-3">
                {available.allowSyntheticNames && (
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      data-testid="synthetic-attestation"
                      className="mt-1"
                      ref={attestation}
                      checked={attested}
                      disabled={busy}
                      onChange={(event) => setAttested(event.target.checked)}
                    />
                    <span>
                      I confirm this study uses only synthetic data and permit equivalent visibility of already-known
                      names for both readers.
                    </span>
                  </label>
                )}
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-1"
                    ref={confirmation}
                    checked={checked}
                    disabled={busy}
                    onChange={(event) => setChecked(event.target.checked)}
                  />
                  <span>
                    {available.controlledQuery && 'I reviewed the switch to controlled query v1 for both readers. '}
                    {available.protectedGrading
                      ? 'I approve temporary reader and grader access, including live verification and cleanup for each confirmed known-answer check and one measurement.'
                      : 'I reviewed both readers, their data scopes, temporary permissions and cleanup for this one measurement.'}
                  </span>
                </label>
                <p>Approval records your decision. It does not launch a measurement or check.</p>
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || !checked || (available.allowSyntheticNames && !attested)}
                  onClick={() => void approve()}
                >
                  {sending ? 'Saving approval…' : 'Approve temporary access'}
                </Button>
              </div>
            )}
          </>
        )
      )}
      {study.status === 'card_locked' && onReviewCases && (
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={busy ? undefined : onReviewCases}>
          Review cases and benchmark
        </Button>
      )}
    </section>
  );
}

// A new dispatch re-reads persisted approval even when the sealed revision
// and URL stay the same. An earlier POST cannot override that GET.
export function ReaderAccess(props: Props) {
  const { study } = props;
  const { submission } = useStudySubmission(study, 'trust');
  if (study.purpose_brief?.execution?.kind !== 'data') return null;
  return (
    <ReaderPanel
      key={JSON.stringify([
        study.study_id,
        study.revision_num,
        study.status,
        study.study_lock_digest,
        study.value_card_digest,
        props.submittedRun,
        props.resume?.runId,
        protectedQuestions(study.claims_matrix) && submission?.result?.run_id,
      ])}
      {...props}
    />
  );
}
