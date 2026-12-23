import { useLayoutEffect, useRef, useState } from 'react';
import { Button, Empty, EmptyDescription, EmptyHeader, EmptyTitle, Skeleton } from '@databricks/appkit-ui/react';
import { useJson, useKit } from '@/lib/kit';
import type { BenchmarkSuiteSummary, BenchmarkSuitesResponse } from '../../../../shared/benchmark-types';
import { BENCHMARK_SAFE_ID_RE } from '../../../../shared/benchmark-types';
import { METRIC_NAME_RE } from '../../../../shared/metric-spec-contract';
import { canonicalJsonStringify } from '../../../../shared/study-types';
import type { ReviewedSuite, StudioSuiteVersion, StudioSuiteVersions } from '../../../../shared/studio-suites';
import { SuiteGatewayRun } from '../SuiteGatewayRun';

type Props = {
  onClose: () => void;
  onChoose?: (suite: ReviewedSuite) => void;
};

const root = '/api/cc/benchmarks/suites';
const isDigest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const title = (name: string) => name.replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase());

function validVersion(version: StudioSuiteVersion) {
  const tasks = version?.taskVersions;
  return Boolean(
    version &&
      isDigest(version.versionDigest) &&
      isDigest(version.inputsDigest) &&
      isDigest(version.metricsDigest) &&
      isDigest(version.graderDigest) &&
      (version.suiteDigest === null || isDigest(version.suiteDigest)) &&
      (version.profileDigest === null || isDigest(version.profileDigest)) &&
      Array.isArray(tasks) &&
      tasks.length &&
      tasks.every(
        (task) =>
          typeof task?.path === 'string' &&
          /^tasks\/[a-z0-9][a-z0-9_-]{0,63}\/[a-z0-9][a-z0-9_-]{0,63}$/.test(task.path) &&
          isDigest(task.checksum) &&
          isDigest(task.graderDigest) &&
          (task.metricsDigest === null || isDigest(task.metricsDigest)) &&
          (task.proof === 'matched'
            ? typeof task.proofId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(task.proofId)
            : ['missing', 'mismatch'].includes(task.proof) && task.proofId === null)
      ) &&
      new Set(tasks.map((t) => t.path)).size === tasks.length &&
      Array.isArray(version.metrics) &&
      version.metrics.every(
        (m) =>
          typeof m?.metricName === 'string' &&
          METRIC_NAME_RE.test(m.metricName) &&
          isDigest(m.metricSpecSha256) &&
          ['gating', 'side', 'continuous'].includes(m.kind)
      ) &&
      (version.results === null ||
        (Number.isSafeInteger(version.results?.count) &&
          version.results.count >= 0 &&
          typeof version.results.latest === 'string' &&
          (version.results.accepted === null || typeof version.results.accepted === 'boolean')))
  );
}

// Carry only checked content and scope. Results, listing hints and lock summaries
// are not evidence for the next study.
function reference(data: StudioSuiteVersions, version: StudioSuiteVersion): ReviewedSuite {
  const { suiteUid, suiteName, suitePath, reviewDigest, scope } = data;
  const {
    versionDigest,
    inputsDigest,
    suiteDigest,
    profileDigest,
    metricsDigest,
    graderDigest,
    metrics,
    taskVersions,
  } = version;
  return {
    suiteUid,
    suiteName,
    suitePath,
    reviewDigest,
    scope,
    versionDigest,
    inputsDigest,
    suiteDigest,
    profileDigest,
    metricsDigest,
    graderDigest,
    metrics,
    taskVersions,
    tasks: taskVersions.map((t) => t.path),
  };
}

function changes(current: StudioSuiteVersion, older: StudioSuiteVersion) {
  const previous = new Map(older.taskVersions.map((t) => [t.path, t.checksum]));
  const shared = current.taskVersions.filter((t) => previous.has(t.path));
  const changed = shared.filter((t) => previous.get(t.path) !== t.checksum).length;
  const added = current.taskVersions.length - shared.length;
  const removed = previous.size - shared.length;
  return (
    [
      added && `${added} added`,
      removed && `${removed} removed`,
      changed && `${changed} changed`,
      current.metricsDigest !== older.metricsDigest && 'different metric definitions or coverage',
      current.graderDigest !== older.graderDigest && 'different grading files or coverage',
      current.profileDigest !== older.profileDigest && 'different scoring profile',
    ]
      .filter(Boolean)
      .join(' · ') || 'different task order or file modes'
  );
}

function Evidence({ version }: { version: StudioSuiteVersion }) {
  const matched = version.taskVersions.filter((t) => t.proof === 'matched').length;
  const results = version.results;
  return (
    <div className="min-w-0 space-y-2 text-sm" aria-live="polite">
      <p className="font-medium">
        Matching proof receipts for {matched} of {version.taskVersions.length}{' '}
        {version.taskVersions.length === 1 ? 'task' : 'tasks'}
      </p>
      <p className="break-words">
        {version.metrics.length
          ? version.metrics
              .map((m) => title(m.metricName) + (m.kind === 'gating' ? ' (required)' : ' (reported)'))
              .join(' · ')
          : 'No custom metrics recorded'}
      </p>
      <p className="text-xs text-muted-foreground">
        {!results
          ? 'Result history unavailable.'
          : results.count
            ? `${results.count} recorded ${results.count === 1 ? 'result' : 'results'} with matching tasks. Latest on ${results.latest.slice(0, 10)}. ${results.accepted ? 'At least one run is on the accepted list. ' : ''}Check scoring and setup before comparing.`
            : 'No matching results found in evaluation history.'}
      </p>
      <details className="text-xs">
        <summary className="cursor-pointer font-medium">Inspect tasks and version</summary>
        <ul className="my-2 max-h-48 overflow-auto divide-y">
          {version.taskVersions.map((t) => (
            <li key={t.path} className="break-all py-1.5">
              {t.path.slice('tasks/'.length)} ·{' '}
              {t.proof === 'matched'
                ? 'Proof receipt matches'
                : t.proof === 'missing'
                  ? 'Proof missing'
                  : 'Proof does not match'}
              <div className="font-mono text-muted-foreground">{t.checksum}</div>
            </li>
          ))}
        </ul>
        <dl className="grid gap-2">
          {[
            ['Version', version.versionDigest],
            ['Metrics', version.metricsDigest],
            ['Grading', version.graderDigest],
            ['Snapshot', version.inputsDigest],
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd className="break-all font-mono text-muted-foreground">{value}</dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}

function Review({
  suite,
  listing,
  onChoose,
  refresh,
  pinned,
}: {
  suite: BenchmarkSuiteSummary;
  listing: BenchmarkSuitesResponse;
  onChoose: Props['onChoose'];
  refresh: () => void;
  pinned?: ReviewedSuite;
}) {
  const kit = useKit();
  const url = `/api/cc/benchmarks/suites/${encodeURIComponent(suite.suiteName)}/versions`;
  const history = useJson<StudioSuiteVersions>(
    pinned ? url + '?uid=' + pinned.suiteUid + '&review=' + pinned.reviewDigest : url
  );
  const [selected, select] = useState('');
  const [review, setReview] = useState<'checking' | 'changed' | 'run' | null>(null);
  const pending = useRef<AbortController | null>(null);
  // The user can start typing while the recheck runs. Consult the current draft guard.
  const choose = useRef(onChoose);
  useLayoutEffect(() => {
    choose.current = onChoose;
  }, [onChoose]);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  if (history.loading)
    return (
      <div role="status">
        Checking versions and proof…
        <Skeleton className="mt-2 h-12" />
      </div>
    );
  const data = history.data;
  const versions = Array.isArray(data?.versions) ? data.versions : [];
  const current = versions[0];
  const version = selected ? versions.find((v) => v.versionDigest === selected) : current;
  if (
    history.error ||
    !data ||
    !current?.current ||
    !version ||
    versions.some((v, i) => !validVersion(v) || v.current !== (i === 0)) ||
    new Set(versions.map((v) => v.versionDigest)).size !== versions.length ||
    !isDigest(data.suiteUid) ||
    !isDigest(data.reviewDigest) ||
    !kit.user?.trim() ||
    !kit.workspaceId ||
    data.scope?.workspaceId !== kit.workspaceId ||
    data.scope.catalog !== kit.catalog ||
    data.scope.target !== kit.target ||
    typeof data.scope.user !== 'string' ||
    data.scope.user.toLowerCase() !== kit.user.trim().toLowerCase() ||
    data.suitePath !== suite.suitePath ||
    data.suiteName !== suite.suiteName ||
    (pinned && canonicalJsonStringify(reference(data, current)) !== canonicalJsonStringify(pinned)) ||
    current.inputsDigest !== listing.installInputsDigest
  ) {
    return (
      <p role="alert">
        Couldn’t verify this suite.{' '}
        <button className="underline" onClick={refresh}>
          Refresh library
        </button>
      </p>
    );
  }
  const matches = (v: StudioSuiteVersion) =>
    v.taskVersions.length === suite.tasks.length &&
    v.taskVersions.every((t, i) => {
      const entries = listing.customTasks.filter((c) => c?.taskRelPath === t.path);
      const task = entries[0];
      return (
        t.path === suite.tasks[i] &&
        t.proof === 'matched' &&
        entries.length === 1 &&
        Array.isArray(task.suites) &&
        task.suites.includes(suite.suitePath) &&
        t.path === 'tasks/' + task.taskRepo + '/' + task.taskSlug &&
        task.taskChecksum === t.checksum &&
        task.taskName === t.path.slice('tasks/'.length) &&
        task.proofStatus === 'proven' &&
        task.oraclePassed === true &&
        task.nopFailed === true
      );
    });
  const ready =
    data.readiness === 'ready' &&
    current.suiteDigest !== null &&
    suite.isEditable === true &&
    listing.proofQueryError === null &&
    Array.isArray(suite.unprovenTasks) &&
    !suite.unprovenTasks.length &&
    matches(current);

  async function reuse(action: 'choose' | 'run', reviewed: ReviewedSuite) {
    if (pending.current || !ready || review || version !== current) return;
    const controller = new AbortController();
    pending.current = controller;
    setReview('checking');
    try {
      const res = await fetch(url + '?uid=' + reviewed.suiteUid + '&review=' + reviewed.reviewDigest, {
        signal: controller.signal,
        cache: 'no-store',
      });
      if (!res.ok) throw new Error();
      const fresh = (await res.json()) as StudioSuiteVersions;
      const now = fresh.versions[0];
      if (controller.signal.aborted) return;
      if (
        !Array.isArray(fresh.versions) ||
        fresh.versions.length !== 1 ||
        !validVersion(now) ||
        now.current !== true ||
        fresh.readiness !== 'ready' ||
        canonicalJsonStringify(reference(fresh, now)) !== canonicalJsonStringify(reviewed) ||
        !matches(now)
      )
        throw new Error();
      if (action === 'run') setReview('run');
      else {
        setReview(null);
        choose.current?.(reviewed);
      }
    } catch {
      if (!controller.signal.aborted) setReview('changed');
    } finally {
      pending.current = null;
    }
  }

  if (pinned && ready) return <SuiteGatewayRun suite={suite} reviewedInputsDigest={current.inputsDigest} />;
  return (
    <section aria-label="Suite review" className="min-w-0 space-y-3 rounded-lg border p-3">
      <label className="grid gap-1 text-xs font-medium">
        Version
        <select
          className="w-full min-w-0 rounded border bg-background p-2 text-sm"
          value={version.versionDigest}
          disabled={review === 'checking'}
          onChange={(e) => {
            select(e.target.value);
            setReview(null);
          }}
        >
          {versions.map((v) => (
            <option key={v.versionDigest} value={v.versionDigest}>
              {v.current ? 'Installed' : 'Historical snapshot'} · {v.versionDigest.slice(0, 12)} ·{' '}
              {v.taskVersions.length} {v.taskVersions.length === 1 ? 'task' : 'tasks'}
            </option>
          ))}
        </select>
      </label>
      <Evidence version={version} />
      {data.partialHistory && <p className="text-xs text-muted-foreground">Only part of the history is available.</p>}
      {version !== current ? (
        <p className="text-sm">
          Compared with this snapshot, the installed version has {changes(current, version)}. Only the installed version
          can be used.
        </p>
      ) : review === 'changed' ? (
        <p role="alert">
          The installation changed or could not be verified.{' '}
          <button className="underline" onClick={refresh}>
            Refresh library
          </button>
        </p>
      ) : !ready ? (
        <p role="status" className="text-sm">
          {current.suiteDigest === null
            ? 'The exact set of scored tasks could not be established. Reuse is paused.'
            : data.readiness === 'quarantined'
              ? 'A task is under review. Reuse is paused.'
              : listing.proofQueryError !== null || data.readiness === 'unknown'
                ? 'The current proof or quality check is unavailable. Reuse is paused.'
                : 'Every installed task needs matching proof and a current quality check before reuse.'}
        </p>
      ) : review === 'run' ? (
        <SuiteGatewayRun suite={suite} reviewedInputsDigest={current.inputsDigest} />
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            Reuse these tasks and checks as installed. Running requires a separate review.
          </p>
          <div className="flex flex-wrap gap-2">
            {onChoose && (
              <Button
                type="button"
                size="sm"
                disabled={!!review}
                onClick={() => void reuse('choose', reference(data, current))}
              >
                Use in chat
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!!review}
              onClick={() => void reuse('run', reference(data, current))}
            >
              Review run options
            </Button>
            {review === 'checking' && <span role="status">Verifying installation…</span>}
          </div>
        </>
      )}
    </section>
  );
}

export function SuiteLibrary(props: Props) {
  const kit = useKit();
  return (
    <Library key={JSON.stringify([kit.workspaceUrl, kit.workspaceId, kit.catalog, kit.target, kit.user])} {...props} />
  );
}

function Library({ onClose, onChoose }: Props) {
  const { target } = useKit();
  const listing = useJson<BenchmarkSuitesResponse>(root);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState('');
  const data = listing.data;
  const suites = (Array.isArray(data?.suites) ? data.suites : []).filter(
    (s) =>
      Array.isArray(s?.tasks) &&
      typeof s.suiteName === 'string' &&
      BENCHMARK_SAFE_ID_RE.test(s.suiteName) &&
      s.suitePath === `envs/${target}/suites/${s.suiteName}.yaml`
  );
  const matches = suites.filter((s) =>
    [s.suiteName, title(s.suiteName), ...(Array.isArray(s.profile?.work_types) ? s.profile.work_types : []), ...s.tasks]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase())
  );
  const suite = matches.find((s) => s.suitePath === selected && s.isEditable === true);
  return (
    <section aria-label="Saved suites" className="min-w-0 space-y-3 rounded-xl border bg-card p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-semibold">Saved suites</h2>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
      {listing.loading ? (
        <div role="status">
          Loading suites…
          <Skeleton className="mt-2 h-12" />
        </div>
      ) : listing.error ||
        !data ||
        data.problem !== null ||
        !isDigest(data.installInputsDigest) ||
        !Array.isArray(data.suites) ||
        !Array.isArray(data.customTasks) ||
        new Set(suites.map((s) => s.suitePath)).size !== suites.length ? (
        <p role="alert">
          Couldn’t load the installed benchmarks.{' '}
          <button className="underline" onClick={listing.reload}>
            Retry
          </button>
        </p>
      ) : !suites.length ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>No saved custom suites yet</EmptyTitle>
            <EmptyDescription>Describe what you want to measure in chat.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <input
            type="search"
            className="w-full rounded-md border bg-background p-2 text-sm"
            value={query}
            aria-label="Search suites"
            placeholder="Search by suite, task or work type"
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="max-h-52 overflow-y-auto space-y-1">
            {matches.map((s) => (
              <button
                key={s.suitePath}
                type="button"
                className="flex w-full items-center justify-between gap-2 rounded-md border p-2 text-left text-sm enabled:hover:bg-muted aria-pressed:bg-muted"
                disabled={s.isEditable !== true}
                aria-pressed={selected === s.suitePath}
                onClick={() => setSelected(s.suitePath)}
              >
                <span className="min-w-0 break-words font-medium">{title(s.suiteName)}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {s.isEditable === true
                    ? s.tasks.length + (s.tasks.length === 1 ? ' task' : ' tasks')
                    : 'Unavailable for reuse'}
                </span>
              </button>
            ))}
            {!matches.length && <p role="status">No matching suites.</p>}
          </div>
          {suite && (
            <Review key={suite.suitePath} suite={suite} listing={data} onChoose={onChoose} refresh={listing.reload} />
          )}
        </>
      )}
    </section>
  );
}

// Selecting a benchmark carries its verified version into the conversation.
// A model response cannot replace that binding or authorize a run.
export function SelectedSuite({ selected, onClear }: { selected: ReviewedSuite; onClear: () => void }) {
  const kit = useKit();
  const [open, setOpen] = useState(false);
  const { scope } = selected;
  const inScope =
    scope.workspaceId === kit.workspaceId &&
    scope.catalog === kit.catalog &&
    scope.target === kit.target &&
    scope.user.toLowerCase() === kit.user?.trim().toLowerCase();
  const listing = useJson<BenchmarkSuitesResponse>(open && inScope ? root : null);
  const remove = (
    <Button type="button" size="sm" variant="ghost" onClick={onClear}>
      Remove from chat
    </Button>
  );
  if (!inScope) return <div role="alert">Select a benchmark for this workspace and account. {remove}</div>;
  const matches = Array.isArray(listing.data?.suites)
    ? listing.data.suites.filter((s) => s?.suitePath === selected.suitePath)
    : [];
  const suite = matches.length === 1 ? matches[0] : undefined;
  return (
    <section className="space-y-2" data-testid="selected-suite">
      <h3 className="font-semibold">
        {title(selected.suiteName)} · {selected.tasks.length} selected {selected.tasks.length === 1 ? 'case' : 'cases'}
      </h3>
      <p>Review the installation and cost before starting.</p>
      <details>
        <summary className="cursor-pointer">Cases and scoring</summary>
        <ul>
          {selected.taskVersions.map((t) => (
            <li key={t.path}>{title(t.path.split('/').at(-1)!)}</li>
          ))}
        </ul>
        {selected.metrics.map((m) => (
          <p key={m.metricName}>
            {title(m.metricName)} · {m.kind === 'gating' ? 'Required' : 'Report only'}
          </p>
        ))}
        <p className="break-all text-xs text-muted-foreground">Version {selected.versionDigest}</p>
      </details>
      {open ? (
        listing.loading ? (
          <p role="status">Checking the installed suite…</p>
        ) : listing.error ||
          !suite ||
          suite.suiteName !== selected.suiteName ||
          suite.isEditable !== true ||
          !Array.isArray(suite.tasks) ||
          listing.data?.problem !== null ||
          !Array.isArray(listing.data.customTasks) ||
          listing.data.installInputsDigest !== selected.inputsDigest ? (
          <p role="alert">
            I couldn’t verify this version. Reopen the suite library to select the installed benchmark.
          </p>
        ) : (
          <Review
            suite={suite}
            listing={listing.data}
            onChoose={undefined}
            refresh={listing.reload}
            pinned={selected}
          />
        )
      ) : (
        <Button type="button" size="sm" onClick={() => setOpen(true)}>
          Review run options
        </Button>
      )}
      {remove}
    </section>
  );
}
