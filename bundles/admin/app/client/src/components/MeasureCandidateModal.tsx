import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@databricks/appkit-ui/react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCopy,
  ExternalLink as ExternalLinkIcon,
  FlaskConical,
  Play,
} from 'lucide-react';
import { EvalLaunchOffPointer } from '@/components/EvalLaunchOffPointer';
import { ExternalLink, Failed, Loading } from '@/components/ui';
import type { CostPreviewResponse } from '../../../shared/benchmark-types';
import { CODEX_MCP_SANDBOX_WARNING, UPGRADE_NOT_FINISHED_NOTE } from '../../../shared/parts-types';

export type CandidatePartKind = 'model' | 'mcp' | 'skill';

export interface MeasureCandidateTarget {
  kind: CandidatePartKind;
  /** Display / short name, e.g. `coding_sonnet_next`, `databricks_docs`, `release-notes` */
  name: string;
  /** Full FQN for the candidate arm, e.g. `<catalog>.cap_gateway.coding_sonnet_next`, `system.ai.databricks_docs`, `<catalog>.cap_skills_beta.release-notes-v2` */
  candidateValue: string;
  /** Authoritative LIVE destination model FQN for cost preview (never repo file!) */
  livePricingModel: string | null;
  /** Current arm's LIVE destination model FQN for 2-arm cost preview */
  currentLivePricingModel: string | null;
  /** Number of custom tasks declaring coverage via `task.toml [metadata] covers_*` */
  declaredTaskCount: number;
  declaredTasks: string[];
}

function sanitizeCandidateArmName(rawName: string): string {
  const slug = rawName
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-+/g, '-')
    .slice(0, 34);
  const candidate = slug ? `cand-${slug}`.slice(0, 40) : 'cand-part';
  return candidate === 'current' ? 'cand-current' : candidate;
}

function buildCandidateArmSpec(target: MeasureCandidateTarget): Record<string, unknown> {
  const name = sanitizeCandidateArmName(target.name);
  if (target.kind === 'model') {
    const modelStr = target.candidateValue.includes('/') ? target.candidateValue : `anthropic/${target.candidateValue}`;
    return { name, model: modelStr };
  }
  if (target.kind === 'mcp') {
    return { name, mcp_servers: [target.candidateValue] };
  }
  return { name, skills: [target.candidateValue] };
}

function formatUsdRange(preview: CostPreviewResponse['preview'] | null): string {
  if (!preview || !preview.known || preview.estimated_median_usd === null) {
    return preview?.display
      ? `${preview.display} (${preview.reason || 'unpriced — never $0'})`
      : 'unknown (unpriced — never $0)';
  }
  const pt = `$${preview.estimated_median_usd.toFixed(2)}`;
  if (preview.estimated_p75_usd !== null) {
    return `${pt} (p75 $${preview.estimated_p75_usd.toFixed(2)})`;
  }
  return pt;
}

interface ProposedActionResult {
  proposalToken: string;
  summary: string;
  estimatedCostUsd: number | null;
  expiresAt?: string;
}

interface ConfirmedActionResult {
  runId: number;
  jobId?: number;
  runUrl?: string | null;
}

export function MeasureCandidateModal({
  open,
  onOpenChange,
  target,
  defaultSuite,
  allowEvalLaunch,
  workspaceUrl,
  regressionJobId,
  codexJobId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: MeasureCandidateTarget | null;
  defaultSuite: string;
  allowEvalLaunch: boolean;
  workspaceUrl: string;
  regressionJobId: string | null;
  codexJobId: string | null;
}) {
  const [jobKey, setJobKey] = useState<'cap_harbor_regression' | 'cap_harbor_codex'>('cap_harbor_regression');
  const [suite, setSuite] = useState(defaultSuite);
  const [attempts, setAttempts] = useState(1);
  const [nConcurrent, setNConcurrent] = useState(2);

  const [costLoading, setCostLoading] = useState(false);
  const [currentCost, setCurrentCost] = useState<CostPreviewResponse | null>(null);
  const [candidateCost, setCandidateCost] = useState<CostPreviewResponse | null>(null);

  const [proposeBusy, setProposeBusy] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [proposed, setProposed] = useState<ProposedActionResult | null>(null);
  const [launched, setLaunched] = useState<ConfirmedActionResult | null>(null);
  const [guardrailRefusal, setGuardrailRefusal] = useState<string | null>(null);
  const [copiedCli, setCopiedCli] = useState(false);

  useEffect(() => {
    if (!open || !target) return;
    setJobKey('cap_harbor_regression');
    setSuite(defaultSuite);
    setAttempts(1);
    setNConcurrent(2);
    setProposed(null);
    setLaunched(null);
    setGuardrailRefusal(
      allowEvalLaunch
        ? null
        : 'In-app evaluation launch is disabled by guardrail (bundles.admin.allow_eval_launch is "false"). Use the 1-click CLI command or Workspace Job UI link below, or draft a change set enabling allow_eval_launch.'
    );
  }, [open, target, defaultSuite, allowEvalLaunch]);

  // Fetch 2-arm (`current` + `candidate`) cost preview strictly using LIVE destination models
  useEffect(() => {
    if (!open || !target) return;
    let cancelled = false;
    const ctrl = new AbortController();
    const taskCount = Math.max(1, target.declaredTaskCount || 3);

    const loadOne = async (modelId: string | null): Promise<CostPreviewResponse | null> => {
      if (!modelId) return null;
      const normalized = modelId.includes('/') ? modelId : `databricks/${modelId}`;
      const qs = new URLSearchParams({
        model: normalized,
        suite: suite.trim() || defaultSuite,
        tasks: String(taskCount),
        attempts: String(attempts),
      });
      const r = await fetch(`/api/cc/benchmarks/cost-preview?${qs.toString()}`, { signal: ctrl.signal });
      if (!r.ok) return null;
      const body: unknown = await r.json().catch(() => null);
      return body && typeof body === 'object' ? (body as CostPreviewResponse) : null;
    };

    setCostLoading(true);
    Promise.all([
      loadOne(target.currentLivePricingModel),
      loadOne(target.livePricingModel ?? target.currentLivePricingModel),
    ])
      .then(([cur, cand]) => {
        if (cancelled) return;
        setCurrentCost(cur);
        setCandidateCost(cand);
      })
      .catch(() => {
        if (!cancelled) {
          setCurrentCost(null);
          setCandidateCost(null);
        }
      })
      .finally(() => {
        if (!cancelled) setCostLoading(false);
      });

    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [open, target, suite, attempts, defaultSuite]);

  const armSpec = useMemo(() => (target ? buildCandidateArmSpec(target) : null), [target]);
  const showCodexMcpWarning = target?.kind === 'mcp' && jobKey === 'cap_harbor_codex';
  const benchmarkDeepLink = target
    ? `/benchmarks?part=${encodeURIComponent(`${target.kind}:${target.name}`)}`
    : '/benchmarks';

  const selectedJobId = jobKey === 'cap_harbor_codex' ? codexJobId : regressionJobId;
  const workspaceJobUrl = useMemo(() => {
    const base = workspaceUrl.replace(/\/+$/, '');
    if (!base.startsWith('http://') && !base.startsWith('https://')) return null;
    return selectedJobId ? `${base}/jobs/${selectedJobId}` : `${base}/jobs`;
  }, [workspaceUrl, selectedJobId]);

  const cliCommand = useMemo(() => {
    const jobIdPlaceholder = selectedJobId ? Number(selectedJobId) : '<job_id>';
    const jobParams: Record<string, string> = {
      suite: suite.trim() || defaultSuite,
      attempts: String(attempts),
      n_concurrent: String(nConcurrent),
      ...(armSpec && jobKey !== 'cap_harbor_codex' ? { arms: JSON.stringify([armSpec]) } : {}),
    };
    const jsonPayload = JSON.stringify({
      job_id: jobIdPlaceholder,
      job_parameters: jobParams,
    });
    return `databricks jobs run-now --json '${jsonPayload}' --no-wait`;
  }, [selectedJobId, suite, defaultSuite, attempts, nConcurrent, armSpec, jobKey]);

  const combinedCostDisplay = useMemo(() => {
    const p1 = currentCost?.preview;
    const p2 = candidateCost?.preview;
    if (!p1 || !p2 || !p1.known || !p2.known || p1.estimated_median_usd === null || p2.estimated_median_usd === null) {
      return 'unknown (list price unavailable — never $0)';
    }
    return `$${(p1.estimated_median_usd + p2.estimated_median_usd).toFixed(2)} across 2 arms (current + candidate)`;
  }, [currentCost, candidateCost]);

  const handlePropose = async () => {
    if (!target || !armSpec) return;
    setGuardrailRefusal(null);
    setProposeBusy(true);
    try {
      const requestBody = {
        action_name: 'launch_eval_run',
        params: {
          job_key: jobKey,
          suite: suite.trim() || defaultSuite,
          ...(jobKey === 'cap_harbor_codex' ? {} : { arms: [JSON.stringify(armSpec)] }),
          attempts,
          n_concurrent: nConcurrent,
        },
      };
      const headers = {
        'Content-Type': 'application/json',
        'X-CAP-Request': '1',
        'X-CC-Action': 'actions-propose',
      };
      let res = await fetch('/api/cc/actions/propose', {
        method: 'POST',
        headers,
        body: JSON.stringify(requestBody),
      });
      if (res.status === 404) {
        res = await fetch('/api/cc/actions/prepare', {
          method: 'POST',
          headers,
          body: JSON.stringify(requestBody),
        });
      }
      const raw: unknown = await res.json().catch(() => null);
      const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      if (!res.ok || !rec) {
        const reason =
          res.status === 404
            ? `${UPGRADE_NOT_FINISHED_NOTE} (in-app action broker route is not active yet). Use the 1-click CLI command or Workspace Job UI link below.`
            : typeof rec?.error === 'string' && rec.error.trim()
              ? rec.error.trim()
              : `Guardrail refused launch (HTTP ${res.status}).`;
        setGuardrailRefusal(reason);
        return;
      }
      const token =
        typeof rec.proposalToken === 'string' ? rec.proposalToken : typeof rec.token === 'string' ? rec.token : '';
      if (!token) {
        setGuardrailRefusal('Action broker returned no confirmation token; use the CLI fallback below.');
        return;
      }
      setProposed({
        proposalToken: token,
        summary:
          typeof rec.summary === 'string'
            ? rec.summary
            : `Launch ${jobKey} on ${suite.trim() || defaultSuite} (current vs ${String(armSpec.name)})`,
        estimatedCostUsd: typeof rec.estimatedCostUsd === 'number' ? rec.estimatedCostUsd : null,
        expiresAt: typeof rec.expiresAt === 'string' ? rec.expiresAt : undefined,
      });
    } catch (e) {
      setGuardrailRefusal(e instanceof Error ? e.message : String(e));
    } finally {
      setProposeBusy(false);
    }
  };

  const handleConfirm = async () => {
    if (!proposed) return;
    setGuardrailRefusal(null);
    setConfirmBusy(true);
    try {
      const res = await fetch('/api/cc/actions/confirm', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CAP-Request': '1',
          'X-CC-Action': 'actions-confirm',
        },
        body: JSON.stringify({ proposalToken: proposed.proposalToken, token: proposed.proposalToken }),
      });
      const raw: unknown = await res.json().catch(() => null);
      const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      if (!res.ok || !rec) {
        setGuardrailRefusal(
          typeof rec?.error === 'string' && rec.error.trim()
            ? rec.error.trim()
            : `Launch confirmation refused (HTTP ${res.status}).`
        );
        return;
      }
      const runId = Number(rec.runId ?? rec.run_id ?? 0);
      setLaunched({
        runId,
        jobId: typeof rec.jobId === 'number' ? rec.jobId : undefined,
        runUrl: typeof rec.runUrl === 'string' ? rec.runUrl : typeof rec.url === 'string' ? rec.url : null,
      });
    } catch (e) {
      setGuardrailRefusal(e instanceof Error ? e.message : String(e));
    } finally {
      setConfirmBusy(false);
    }
  };

  const copyCli = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cliCommand);
        setCopiedCli(true);
        setTimeout(() => setCopiedCli(false), 2000);
      }
    } catch {
      // Fallback: command text is directly selectable in <pre>.
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FlaskConical className="size-4 text-primary" />
            <span>Measure it first{target ? `: ${target.name}` : ''}</span>
          </DialogTitle>
          <DialogDescription>
            Compare a <code>candidate</code> arm against <code>current</code> on your benchmark suite before promoting
            the change for everyone.
          </DialogDescription>
        </DialogHeader>

        {launched ? (
          <div className="space-y-3 text-xs">
            <Alert>
              <CheckCircle2 className="size-4 text-primary" />
              <AlertTitle className="text-xs font-semibold">Evaluation run started</AlertTitle>
              <AlertDescription className="space-y-1 text-xs">
                <div>
                  Started 2-arm comparison run <code>{launched.runId}</code>.
                </div>
                {launched.runUrl && (
                  <div>
                    <ExternalLink href={launched.runUrl}>Open Databricks Job run {launched.runId}</ExternalLink>
                  </div>
                )}
                <div>
                  Track gate verdicts on{' '}
                  <Link to="/evals" className="underline font-medium">
                    Evaluations
                  </Link>
                  .
                </div>
              </AlertDescription>
            </Alert>
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                Done
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-3.5 text-xs" data-testid="measure-candidate-modal">
            {target && target.declaredTaskCount === 0 ? (
              <Alert className="border-warning/50 bg-warning/10 py-2">
                <AlertTriangle className="size-4 text-warning-foreground" />
                <AlertTitle className="text-xs font-semibold">0 custom tasks declare coverage for this part</AlertTitle>
                <AlertDescription className="space-y-1.5 text-[11px]">
                  <div>
                    No adopted <code>task.toml</code> currently lists <code>{target.name}</code> under{' '}
                    <code>[metadata] covers_*</code>. You can still run the suite, or build a targeted benchmark task
                    first:
                  </div>
                  <div>
                    <Link
                      to={benchmarkDeepLink}
                      className="inline-flex items-center gap-1 font-semibold text-primary underline"
                      onClick={() => onOpenChange(false)}
                    >
                      Build test from sessions using this part ({benchmarkDeepLink})
                    </Link>
                  </div>
                </AlertDescription>
              </Alert>
            ) : target ? (
              <div className="rounded-md border border-border/70 bg-muted/25 px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                <span>
                  Covered by <strong>{target.declaredTaskCount}</strong> custom task
                  {target.declaredTaskCount === 1 ? '' : 's'}
                </span>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {target.declaredTasks.slice(0, 4).join(', ')}
                </span>
              </div>
            ) : null}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="font-medium text-foreground">Evaluation Job (harness)</span>
                <select
                  aria-label="Evaluation Job harness"
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                  value={jobKey}
                  onChange={(e) => setJobKey(e.target.value as 'cap_harbor_regression' | 'cap_harbor_codex')}
                >
                  <option value="cap_harbor_regression">cap_harbor_regression (Claude Code)</option>
                  <option value="cap_harbor_codex">cap_harbor_codex (Codex)</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="font-medium text-foreground">Suite path</span>
                <input
                  type="text"
                  aria-label="Evaluation suite path"
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                  value={suite}
                  onChange={(e) => setSuite(e.target.value)}
                />
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="font-medium text-foreground">Attempts per task (1–5)</span>
                <input
                  type="number"
                  min={1}
                  max={5}
                  aria-label="Attempts per task"
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                  value={attempts}
                  onChange={(e) => setAttempts(Math.max(1, Math.min(5, Number(e.target.value) || 1)))}
                />
              </label>
              <label className="space-y-1">
                <span className="font-medium text-foreground">Concurrency (1–8)</span>
                <input
                  type="number"
                  min={1}
                  max={8}
                  aria-label="Trial concurrency"
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                  value={nConcurrent}
                  onChange={(e) => setNConcurrent(Math.max(1, Math.min(8, Number(e.target.value) || 1)))}
                />
              </label>
            </div>

            {showCodexMcpWarning && (
              <Alert className="border-warning/50 bg-warning/10 py-2">
                <AlertTriangle className="size-4 text-warning-foreground" />
                <AlertTitle className="text-xs font-semibold">Codex Sandbox MCP override notice</AlertTitle>
                <AlertDescription className="text-[11px]">{CODEX_MCP_SANDBOX_WARNING}</AlertDescription>
              </Alert>
            )}

            {armSpec && (
              <div className="rounded-md border border-border/70 bg-muted/20 p-2.5 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-foreground">2-arm comparison spec (current vs candidate)</span>
                  <Badge variant="outline" className="font-mono text-[10px]">
                    {String(armSpec.name)}
                  </Badge>
                </div>
                <pre className="overflow-x-auto font-mono text-[11px] text-muted-foreground">
                  {JSON.stringify(armSpec)}
                </pre>
              </div>
            )}

            <div className="rounded-md border border-border/70 bg-background p-3 space-y-1.5">
              <div className="font-medium text-foreground">
                Estimated 2-arm token cost (from LIVE destination routing)
              </div>
              {costLoading ? (
                <Loading rows={1} />
              ) : (
                <div className="space-y-1 text-[11px]">
                  <div>
                    <strong>Current arm</strong> ({target?.currentLivePricingModel ?? 'live destination unavailable'}):{' '}
                    <span className="font-mono">{formatUsdRange(currentCost?.preview ?? null)}</span>
                  </div>
                  <div>
                    <strong>Candidate arm</strong> (
                    {target?.livePricingModel ?? target?.currentLivePricingModel ?? 'live destination unavailable'}):{' '}
                    <span className="font-mono">{formatUsdRange(candidateCost?.preview ?? null)}</span>
                  </div>
                  <div className="pt-0.5 text-muted-foreground">
                    <strong>Total preview:</strong>{' '}
                    <span className="font-mono text-foreground">{combinedCostDisplay}</span>
                  </div>
                </div>
              )}
            </div>

            {proposed && (
              <div className="rounded-md border border-primary/50 bg-primary/5 p-3 space-y-2">
                <div className="font-semibold text-foreground">{proposed.summary}</div>
                {proposed.estimatedCostUsd !== null && (
                  <div className="text-[11px] text-muted-foreground">
                    Server-computed spend cap check: <code>${proposed.estimatedCostUsd.toFixed(2)}</code>
                  </div>
                )}
                <div className="flex items-center justify-end gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={() => setProposed(null)}>
                    Back
                  </Button>
                  <Button type="button" size="sm" disabled={confirmBusy} onClick={() => void handleConfirm()}>
                    <CheckCircle2 className="size-3.5 mr-1.5" />
                    {confirmBusy ? 'Starting run…' : 'Confirm & Launch Run'}
                  </Button>
                </div>
              </div>
            )}

            {guardrailRefusal && (
              <div className="space-y-2.5" data-testid="measure-guardrail-fallback">
                <Failed error={guardrailRefusal} />
                {!allowEvalLaunch && <EvalLaunchOffPointer onBeforeOpenAssistant={() => onOpenChange(false)} />}
                <div className="rounded-md border border-border bg-muted/35 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-foreground">1-click CLI fallback &amp; Workspace Job link</span>
                    <div className="flex items-center gap-2">
                      <Button type="button" variant="outline" size="sm" onClick={() => void copyCli()}>
                        <ClipboardCopy className="size-3.5 mr-1" />
                        {copiedCli ? 'Copied' : 'Copy CLI command'}
                      </Button>
                      {workspaceJobUrl && (
                        <a
                          href={workspaceJobUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
                        >
                          <span>Open Job in Workspace</span>
                          <ExternalLinkIcon className="size-3" />
                        </a>
                      )}
                    </div>
                  </div>
                  <pre className="overflow-x-auto rounded bg-background p-2 font-mono text-[11px] text-foreground">
                    {cliCommand}
                  </pre>
                </div>
              </div>
            )}

            <DialogFooter className="gap-2 sm:justify-between">
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                Close
              </Button>
              {!proposed && (
                <Button
                  type="button"
                  size="sm"
                  disabled={!allowEvalLaunch || proposeBusy}
                  onClick={() => void handlePropose()}
                >
                  <Play className="size-3.5 mr-1.5" />
                  {proposeBusy ? 'Checking guardrails…' : 'Propose 2-arm evaluation'}
                </Button>
              )}
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
