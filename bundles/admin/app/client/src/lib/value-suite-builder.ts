import type { BundleRow, ContextView } from '@/lib/types';

export interface ValueSuiteBuilderLinks {
  planSuiteJobId: string | null;
  sessionReviewJobId: string | null;
  draftChangeJobId: string | null;
  planSuiteJobUrl: string;
  sessionReviewJobUrl: string;
  evalExperimentUrl: string;
  benchmarkGenerateJobUrl: string;
  draftChangeJobUrl: string;
  harborRegressionJobUrl: string;
}

export interface ValueSampleDrawRow {
  draw_id: string;
  suite_name: string;
  seed: string;
  drawn_at: string;
  requested_n: number;
  eligible_n: number;
  sampled_n: number;
  pre_registration_digest: string | null;
  draw_count: number;
}

export interface ValueSampleReviewStatusRow {
  total_drawn: number;
  labelled: number;
  unlabelled: number;
  offline_testable_yes: number;
}

export interface AdoptedValueSuiteSummary {
  suite: string;
  suiteSlug: string;
  latestRunId: string;
  gatedAt: string;
  sampleSeed: string | null;
}

export function buildPlanSuiteRunNowCommand(planSuiteJobId: string | null): string {
  const jobIdLiteral = planSuiteJobId && /^\d+$/.test(planSuiteJobId) ? planSuiteJobId : '"<job_id>"';
  return `databricks jobs run-now --json '{"job_id": ${jobIdLiteral}, "job_parameters": {"pool": "WL93", "target_gain": "0.10", "margin": "0.10", "margin_rationale": "<why>", "power": "0.80", "k": "5", "sample_seed": "<seed>", "frame_start": "<start_utc>", "frame_end": "<end_utc>"}}'`;
}

export function buildDrawRunNowCommand(sessionReviewJobId: string | null): string {
  const jobIdLiteral = sessionReviewJobId && /^\d+$/.test(sessionReviewJobId) ? sessionReviewJobId : '"<job_id>"';
  return `databricks jobs run-now --json '{"job_id": ${jobIdLiteral}, "job_parameters": {"mode": "value_sample", "value_sample_size": "<N>", "suite_name": "<name>", "value_seed": "<seed>", "pre_registration_digest": "<digest>", "start": "<start_utc>", "end": "<end_utc>"}}'`;
}

export function buildExportRunNowCommand(sessionReviewJobId: string | null): string {
  const jobIdLiteral = sessionReviewJobId && /^\d+$/.test(sessionReviewJobId) ? sessionReviewJobId : '"<job_id>"';
  return `databricks jobs run-now --json '{"job_id": ${jobIdLiteral}, "job_parameters": {"mode": "value_export", "suite_name": "<name>", "value_seed": "<seed>", "target_n": "<n>"}}'`;
}

export function buildAdoptCommandHint(draftChangeJobId: string | null): string {
  const jobIdLiteral = draftChangeJobId && /^\d+$/.test(draftChangeJobId) ? draftChangeJobId : '"<job_id>"';
  return `databricks jobs run-now --json '{"job_id": ${jobIdLiteral}, "job_parameters": {"action": "adopt", "change_id": "<change_id>", "base_release": "<base_release>", "installed_digest": "<installed_digest>", "primary_example_id": "<example_id>", "gen_id": "<gen_id>", "task_repo": "<task_repo>", "task_slug": "<slug>", "suite_name": "<name>", "work_type": "<work_type>", "margin": "<m>", "value_export_path": "<ranked_manifest_path>", "value_plan_path": "<value_plan_path>", "overwrite_task": "true", "note": "<note>"}}'`;
}

export function resolveValueSuiteBuilderLinks(
  kit: Pick<ContextView, 'workspaceUrl'>,
  bundles: readonly BundleRow[] | null | undefined
): ValueSuiteBuilderLinks {
  const findId = (key: string): string | null => {
    for (const b of bundles ?? []) {
      const val = b.ids?.[key];
      if (typeof val === 'string' && val.trim()) return val.trim();
    }
    return null;
  };
  const base = kit.workspaceUrl.replace(/\/+$/, '');
  const jobUrl = (key: string) => {
    const id = findId(key);
    return id ? `${base}/jobs/${id}` : `${base}/jobs`;
  };
  const expId = findId('experiments.cap_evals');
  return {
    planSuiteJobId: findId('jobs.cap_plan_suite'),
    sessionReviewJobId: findId('jobs.cap_session_review'),
    draftChangeJobId: findId('jobs.cap_draft_change'),
    planSuiteJobUrl: jobUrl('jobs.cap_plan_suite'),
    sessionReviewJobUrl: jobUrl('jobs.cap_session_review'),
    evalExperimentUrl: expId ? `${base}/ml/experiments/${expId}` : `${base}/ml/experiments`,
    benchmarkGenerateJobUrl: jobUrl('jobs.cap_benchmark_generate'),
    draftChangeJobUrl: jobUrl('jobs.cap_draft_change'),
    harborRegressionJobUrl: jobUrl('jobs.cap_harbor_regression'),
  };
}

export function extractAdoptedValueSuites(
  rows:
    | ReadonlyArray<{
        suite: string | null;
        suite_slug: string;
        run_id: string;
        gated_at: string;
        suite_role?: string | null;
        sample_seed?: string | null;
      }>
    | null
    | undefined
): AdoptedValueSuiteSummary[] {
  const latestBySuite = new Map<string, AdoptedValueSuiteSummary>();
  for (const r of rows ?? []) {
    if ((r.suite_role ?? '').trim().toLowerCase() !== 'value') continue;
    const suiteKey = (r.suite ?? r.suite_slug).trim();
    if (!suiteKey) continue;
    const prev = latestBySuite.get(suiteKey);
    if (!prev || r.gated_at.localeCompare(prev.gatedAt) > 0) {
      latestBySuite.set(suiteKey, {
        suite: suiteKey,
        suiteSlug: r.suite_slug,
        latestRunId: r.run_id,
        gatedAt: r.gated_at,
        sampleSeed: r.sample_seed && r.sample_seed.trim() ? r.sample_seed.trim() : null,
      });
    }
  }
  return Array.from(latestBySuite.values()).sort((a, b) => b.gatedAt.localeCompare(a.gatedAt));
}
