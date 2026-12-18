import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Button, Empty, EmptyDescription, EmptyHeader, EmptyTitle, Skeleton } from '@databricks/appkit-ui/react';
import { ArrowLeft, ArrowUpRight, ChevronRight, Plus, RefreshCw, Search } from 'lucide-react';
import { StatusBadge } from '@/components/ui';
import { StudyReadoutPanel } from '@/components/studio/StudyReadoutPanel';
import { BusinessBenchmark } from '@/components/studio/BusinessBenchmark';
import { escapeInvisibleChars as safe, utc } from '@/lib/format';
import { useJson } from '@/lib/kit';
import type { StudyListResponse } from '@/lib/studies';
import type { StudySpecRevision, StudyStatus } from '../../../shared/study-types';

const statusText: Record<StudyStatus, string> = {
  draft: 'Draft',
  card_locked: 'Criteria locked',
  study_locked: 'Plan locked',
  calibrated: 'Calibrated',
  running: 'Running',
  completed: 'Completed',
  archived: 'Archived',
};

function Stage({ study }: { study: StudySpecRevision }) {
  return (
    <StatusBadge icon="none" tone={study.status === 'draft' || study.status === 'archived' ? 'neutral' : 'info'}>
      {statusText[study.status] ?? 'Unknown'}
    </StatusBadge>
  );
}

function name(study: StudySpecRevision) {
  return safe(study.study_id.replace(/[-_]/g, ' '));
}

function byDate(study: StudySpecRevision) {
  return Date.parse(study.created_at) || 0;
}

const pageSize = 12;

export function StudiesPage() {
  const [params] = useSearchParams();
  const [query, setQuery] = useState('');
  const [stage, setStage] = useState('');
  const [limit, setLimit] = useState(pageSize);
  const { data, loading, error, reload } = useJson<StudyListResponse>('/api/cc/studies');
  const id = params.get('report');
  const studies = Array.isArray(data?.studies) ? data.studies : null;
  const study = id && studies?.find((s) => s.study_id === id);
  const filter = query.trim().toLowerCase();
  const visible = (studies ?? [])
    .filter(
      (s) =>
        (!stage || s.status === stage) &&
        (!filter ||
          [
            s.study_id,
            name(s),
            s.purpose_brief?.summary,
            s.claims_matrix?.suite_name,
            ...(s.metrics?.flatMap((m) => [m.name, m.description]) ?? []),
            ...(s.value_card?.claims.map((c) => c.claim_text) ?? []),
            ...(s.claims_matrix?.rows.map((r) => r.task_slug) ?? []),
          ].some((text) => text?.toLowerCase().replaceAll('_', ' ').includes(filter.replaceAll('_', ' '))))
    )
    .sort((a, b) => byDate(b) - byDate(a) || a.study_id.localeCompare(b.study_id));
  const refresh = (
    <Button size="sm" variant="outline" onClick={reload} disabled={loading} aria-label="Refresh studies">
      <RefreshCw className="size-4" aria-hidden="true" />
    </Button>
  );
  const back = (
    <Link to="/evals?view=studies" className="inline-flex items-center gap-1 text-sm text-link hover:underline">
      <ArrowLeft className="size-4" /> All studies
    </Link>
  );

  if (loading)
    return (
      <div role="status" className="space-y-3">
        <span className="text-sm text-muted-foreground">Loading your studies…</span>
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-60 w-full" />
      </div>
    );
  if (error || !studies || typeof data?.canEdit !== 'boolean')
    return (
      <section role="alert" className="space-y-3 rounded-xl border bg-card p-6 text-sm">
        <h1 className="font-semibold">Couldn’t load your studies</h1>
        <p>Check workspace access and try again. You can still browse runs and benchmarks.</p>
        <Button size="sm" variant="outline" onClick={reload}>
          Try again
        </Button>
      </section>
    );
  if (id && !study)
    return (
      <div className="space-y-4">
        {back}
        <p role="alert">This study is unavailable in your workspace or isn’t shared with you.</p>
        {refresh}
      </div>
    );
  if (study) {
    const hasPlan = Boolean(study.study_lock_digest && study.value_card_digest && study.arms_plan);
    return (
      <article data-tour="evals" key={study.study_id} className="min-w-0 space-y-5 [overflow-wrap:anywhere]">
        {back}
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-80 space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Stage study={study} /> Revision {study.revision_num} · {utc(study.created_at)}
            </div>
            <h1 className="text-2xl font-semibold tracking-tight first-letter:uppercase">{name(study)}</h1>
            <p className="text-sm">{safe(study.purpose_brief?.summary || 'No business question saved yet.')}</p>
          </div>
          <div className="flex max-w-full flex-wrap items-center gap-2">
            {refresh}
            {data.canEdit && hasPlan && (
              <Button size="sm" asChild>
                <Link
                  to={'/evals?view=studio&studioStudy=' + encodeURIComponent(study.study_id)}
                  state={{ kind: 'open-study', studyId: study.study_id, revision: study.revision_num, results: true }}
                >
                  Discuss results
                </Link>
              </Button>
            )}
            <Button size="sm" variant={hasPlan ? 'outline' : 'default'} asChild>
              <Link
                to={'/evals?view=studio&studioStudy=' + encodeURIComponent(study.study_id)}
                state={{ kind: 'open-study', studyId: study.study_id, revision: study.revision_num }}
              >
                {data.canEdit ? 'Continue in Studio' : 'View in Studio'}
                <ArrowUpRight className="size-4" />
              </Link>
            </Button>
          </div>
        </header>
        <BusinessBenchmark study={study} compact={hasPlan} />
        {hasPlan ? (
          <StudyReadoutPanel study={study} guided />
        ) : (
          <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
            No measurement for this revision yet.{' '}
            {data.canEdit
              ? 'Continue in Studio to verify the cases and confirm the setup.'
              : 'An editor can prepare and confirm this study in Studio.'}
          </p>
        )}
      </article>
    );
  }

  return (
    <section data-tour="evals" className="min-w-0 space-y-5" data-testid="business-studies">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">Studies</h1>
          <p className="text-sm text-muted-foreground">How well does your agent do the work that matters to you?</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {refresh}
          {data.canEdit && (
            <Button size="sm" asChild>
              <Link to="/evals?view=studio" state="start-studio">
                <Plus className="size-4" /> New study
              </Link>
            </Button>
          )}
        </div>
      </header>
      {!studies.length ? (
        <Empty className="rounded-xl border bg-card px-4 py-12">
          <EmptyHeader>
            <EmptyTitle>
              {data.canEdit ? 'Start with a business question' : 'No studies shared with you yet'}
            </EmptyTitle>
            <EmptyDescription>
              {data.canEdit
                ? 'Describe a deliverable your team relies on. Studio will help turn it into reusable cases, required checks and metrics you can track. One setup is enough to start.'
                : 'You have read-only access. You can still explore the available benchmarks and runs.'}
            </EmptyDescription>
          </EmptyHeader>
          {data.canEdit && (
            <Link
              className="max-w-xl rounded-lg border bg-muted/25 p-4 text-left text-sm hover:border-link"
              to="/evals?view=studio"
              state={{
                kind: 'studio-example',
                prompt:
                  'Can my agent explain why a fund trailed its benchmark? I care about accurate attribution and unsupported claims. Help me decide which checks are required and what to track separately.',
              }}
            >
              <span className="mb-1 flex items-center gap-1 text-xs text-link">
                Try an example in Studio <ArrowUpRight className="size-3.5" />
              </span>
              Can my agent explain why a fund trailed its benchmark without inventing a cause?
            </Link>
          )}
          <Link className="text-sm text-link hover:underline" to="/evals?view=benchmarks">
            Browse benchmarks
          </Link>
        </Empty>
      ) : (
        <div className="rounded-xl border border-border bg-card shadow-xs">
          <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3 text-sm">
            <label className="relative min-w-0 flex-1 basis-60">
              <Search aria-hidden="true" className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
              <input
                type="search"
                className="h-9 w-full rounded-md border bg-background pl-9 pr-2"
                aria-label="Search studies"
                placeholder="Search goals, benchmarks or metrics"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLimit(pageSize);
                }}
              />
            </label>
            <select
              className="h-9 rounded-md border bg-background px-2"
              aria-label="Study status"
              value={stage}
              onChange={(e) => {
                setStage(e.target.value);
                setLimit(pageSize);
              }}
            >
              <option value="">All statuses</option>
              {Object.entries(statusText).map(([key, text]) => (
                <option key={key} value={key}>
                  {text}
                </option>
              ))}
            </select>
            <span role="status" className="text-xs text-muted-foreground">
              {visible.length} of {studies.length} studies
            </span>
          </div>
          <div className="hidden grid-cols-[minmax(0,2fr)_minmax(0,1.15fr)_minmax(0,1fr)_1rem] gap-6 border-b bg-muted/30 px-5 py-2 text-xs font-medium text-muted-foreground md:grid">
            <span>Business question</span>
            <span>Benchmark &amp; metrics</span>
            <span>Latest revision</span>
          </div>
          <ul className="divide-y divide-border">
            {visible.slice(0, limit).map((s) => {
              const cases = new Set(s.claims_matrix?.rows.map((t) => t.task_slug)).size;
              const required = s.metrics?.filter((m) => m.kind === 'gating').length ?? 0;
              return (
                <li key={s.study_id}>
                  <Link
                    className="group grid grid-cols-[minmax(0,1fr)_1rem] items-center gap-x-4 gap-y-2 px-5 py-4 text-sm [overflow-wrap:anywhere] first:rounded-b-xl hover:bg-muted/30 focus-visible:outline-ring md:grid-cols-[minmax(0,2fr)_minmax(0,1.15fr)_minmax(0,1fr)_1rem] md:gap-x-6"
                    to={'/evals?report=' + encodeURIComponent(s.study_id)}
                  >
                    <div className="space-y-1">
                      <h2 className="font-semibold text-link first-letter:uppercase group-hover:underline">
                        {name(s)}
                      </h2>
                      <p className="line-clamp-2 text-muted-foreground">
                        {safe(s.purpose_brief?.summary || 'No question saved yet')}
                      </p>
                    </div>
                    <div className="col-start-1 space-y-1 text-xs md:col-auto">
                      <p className="font-medium">
                        {s.claims_matrix?.suite_name ? safe(s.claims_matrix.suite_name) + ' · ' : ''}
                        {cases ? cases + (cases === 1 ? ' case' : ' cases') : 'Cases pending'}
                      </p>
                      <p className="text-muted-foreground">
                        {s.metrics?.length
                          ? required + ' required · ' + (s.metrics.length - required) + ' report only'
                          : 'Metrics pending'}
                      </p>
                    </div>
                    <div className="col-start-1 flex flex-wrap items-center gap-2 text-xs md:col-auto md:flex-col md:items-start">
                      <Stage study={s} />
                      <span className="text-muted-foreground">
                        v{s.revision_num} · {utc(s.created_at).slice(0, 10)}
                      </span>
                    </div>
                    <ChevronRight className="col-start-2 row-start-1 size-4 text-muted-foreground group-hover:text-link md:col-auto md:row-auto" />
                  </Link>
                </li>
              );
            })}
          </ul>
          {!visible.length && (
            <div className="space-y-3 p-8 text-center text-sm">
              <p>No matching studies.</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setQuery('');
                  setStage('');
                  setLimit(pageSize);
                }}
              >
                Clear filters
              </Button>
            </div>
          )}
          {visible.length > limit && (
            <Button className="w-full" variant="ghost" onClick={() => setLimit(limit + pageSize)}>
              Show more studies
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
