import { useContext, useRef, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { KitContext, useJson } from '@/lib/kit';
import { prepareAppAction } from '@/lib/actions';
import type { ConfigView } from '@/lib/types';
import type { BenchmarkSuiteSummary } from '../../../shared/benchmark-types';
import type { PartsHistoryResponse } from '../../../shared/parts-types';
import {
  MAX_EVAL_ATTEMPTS,
  SPEND_COUNTING_NOTE,
  studioRunnerModel,
  type PrepareActionResponse,
} from '../../../shared/action-types';
import { ActionConfirmCard } from './ActionConfirmCard';
import { RollbackPartDialog, type RollbackTarget } from './RollbackPartDialog';

const parts: RollbackTarget[] = [
  { partKind: 'coding_agent_config', label: 'Coding agents and defaults' },
  { partKind: 'mcp_servers', label: 'MCP tools' },
  { partKind: 'skills', label: 'Skills' },
];
const hash = /^[a-f0-9]{64}$/;

// The guided preview is advisory. Only the server can select the runner settings.
function publishedCodexModel(config: ConfigView | null, catalog: string) {
  if (!Array.isArray(config?.agents)) return null;
  const entries = config.agents.filter((entry) => entry?.agent === 'CODING_AGENT_CODEX');
  if (entries.length !== 1) return null;
  const { defaults, models } = entries[0];
  const service = defaults?.default_model;
  if (
    (service !== `${catalog}.cap_gateway.coding_astra` && service !== `${catalog}.cap_gateway.coding_codex`) ||
    !Array.isArray(models) ||
    !models.includes(service)
  )
    return null;
  return `openai/${service}`;
}

// The guided broker signs both Astra parameters or neither. An implicit model
// means the server verified the physical Job default. Never reuse a preview here.
function reviewedCodexModel(card: PrepareActionResponse['card'], catalog: string) {
  const { params_summary: summary, spend_counting_note: note } = card;
  if (
    typeof summary !== 'string' ||
    !summary.startsWith('job=cap_harbor_codex ') ||
    !/ studio_suite=[a-f0-9]{64}$/.test(summary)
  )
    return null;
  const overrides = summary.split(/\s+/).filter((field) => /^(model|effort|reasoning_effort)=/.test(field));
  if (!overrides.length && note === SPEND_COUNTING_NOTE) return studioRunnerModel('cap_harbor_codex', catalog);
  const astra = `openai/${catalog}.cap_gateway.coding_astra`;
  if (
    overrides.length === 2 &&
    overrides[0] === `model=${astra}` &&
    overrides[1] === 'effort=high' &&
    note === `${SPEND_COUNTING_NOTE} Codex uses ${astra} with high reasoning effort.`
  )
    return astra;
  return null;
}

// Deliberately a closed YAML reference to immutable workspace inputs. Imports
// cannot supply settings, service endpoints, privileges, or executable content.
export function snapshotYaml(scope: string, digest: string) {
  if (!hash.test(digest)) throw new Error('Invalid snapshot reference.');
  return ['format: harnessops-gateway-v1', 'workspace: ' + JSON.stringify(scope), 'inputs: "' + digest + '"', ''].join(
    '\n'
  );
}
export function readSnapshot(text: string, scope: string) {
  const yaml = text.replaceAll('\r\n', '\n');
  const digest = /^inputs: "([a-f0-9]{64})"$/m.exec(yaml)?.[1];
  if (!digest || snapshotYaml(scope, digest).trimEnd() !== yaml.trimEnd())
    throw new Error('Choose a Gateway YAML reference saved in this workspace and environment.');
  return digest;
}

interface SuiteRunProps {
  suite: BenchmarkSuiteSummary;
  /** Studio has already shown the suite version. Stay on this installation. */
  reviewedInputsDigest?: string;
}
export function SuiteGatewayRun({ suite, reviewedInputsDigest }: SuiteRunProps) {
  const kit = useContext(KitContext);
  const [open, setOpen] = useState(false);
  if (!kit) return null;
  const scope = JSON.stringify([kit.workspaceUrl, kit.catalog, kit.target]);
  if (!open && reviewedInputsDigest === undefined)
    return (
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Test this suite
      </Button>
    );
  return (
    <GatewayReview
      key={JSON.stringify([scope, kit.user, suite.suitePath, reviewedInputsDigest])}
      suite={suite}
      scope={scope}
      catalog={kit.catalog}
      reviewedInputsDigest={reviewedInputsDigest}
    />
  );
}

function GatewayReview({
  suite,
  scope,
  catalog,
  reviewedInputsDigest,
}: SuiteRunProps & { scope: string; catalog: string }) {
  const guided = reviewedInputsDigest !== undefined;
  const history = useJson<PartsHistoryResponse>('/api/cc/parts/history?partKind=coding_agent_config');
  const [selected, setSelected] = useState('');
  const [job, setJob] = useState<'cap_harbor_regression' | 'cap_harbor_codex'>('cap_harbor_regression');
  const [attempts, setAttempts] = useState(1);
  const [target, setTarget] = useState<RollbackTarget | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [prepared, setPrepared] = useState<PrepareActionResponse | null>(null);
  const guidedCodex = guided && job === 'cap_harbor_codex';
  const config = useJson<ConfigView | null>(guidedCodex && !prepared ? '/api/cc/config' : null, 10_000);
  const codexModel = prepared ? reviewedCodexModel(prepared.card, catalog) : publishedCodexModel(config.data, catalog);
  const [rerun, setRerun] = useState(false);
  const pending = useRef(false);
  const current = history.data?.currentDigest;
  const snapshot = selected || current || '';
  const saved = new Map<string, string>();
  for (const entry of history.data?.entries ?? []) {
    if (
      entry.snapshotReadable &&
      hash.test(entry.treeInputs) &&
      entry.treeInputs !== current &&
      !saved.has(entry.treeInputs)
    )
      saved.set(entry.treeInputs, entry.changeId);
  }
  if (selected && !saved.has(selected)) saved.set(selected, 'Saved reference');
  const disabled = busy || !!prepared;
  const historical = !!snapshot && snapshot !== current;
  const changed = guided && current !== reviewedInputsDigest;
  const allowed =
    !changed && !!current && hash.test(current) && hash.test(snapshot) && !history.error && !history.loading;
  if (guided && changed && !history.loading && !history.error)
    return (
      <p role="alert">
        The installed settings changed or are unavailable. Reopen the suite to verify its current version.
      </p>
    );
  async function review() {
    if (!allowed || pending.current || prepared) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await prepareAppAction({
        action_name: 'launch_eval_run',
        ...(guided ? { studio_suite: true } : {}),
        params: {
          job_key: job,
          suite: suite.suitePath,
          arms: [],
          attempts,
          n_concurrent: 2,
          gateway_config_inputs: snapshot,
        },
      });
      const c = result.card;
      if (
        c.gateway_config_inputs !== snapshot ||
        c.installed_inputs_digest !== current ||
        c.suite !== suite.suitePath ||
        c.action_name !== 'launch_eval_run' ||
        c.suites !== undefined ||
        c.job_key !== job ||
        (guidedCodex && !reviewedCodexModel(c, catalog)) ||
        (guided &&
          (typeof c.studio_suite_key !== 'string' ||
            !hash.test(c.studio_suite_key) ||
            (c.previous_suite_run_id !== null &&
              (typeof c.previous_suite_run_id !== 'string' || !/^[1-9]\d*$/.test(c.previous_suite_run_id))) ||
            c.n_concurrent !== 2 ||
            snapshot !== reviewedInputsDigest ||
            c.requires_unknown_cost_ack !== (c.estimated_cost_usd === null) ||
            (c.estimated_cost_usd !== null && (!Number.isFinite(c.estimated_cost_usd) || c.estimated_cost_usd < 0)))) ||
        c.attempts !== attempts ||
        c.arms.length !== 0
      )
        throw new Error('The deployed settings or review changed. Refresh before trying again.');
      setRerun(false);
      setPrepared(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to verify the selected configuration.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <section
      className="space-y-3 rounded-lg border p-4 text-sm"
      aria-label={guided ? 'Review this evaluation' : 'Test suite with Unity Gateway'}
    >
      <h3 className="font-semibold">
        {guided ? 'Evaluate with the current settings' : `Test ${suite.suiteName} with Unity Gateway`}
      </h3>
      <p>
        {guided
          ? `${suite.tasks.length} ${suite.tasks.length === 1 ? 'task' : 'tasks'} × ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'} = ${suite.tasks.length * attempts} ${suite.tasks.length * attempts === 1 ? 'trial' : 'trials'} with the installed tools and skills.`
          : `${suite.tasks.length} tasks · ${suite.tasks.length * attempts} planned trials. All tasks run with the deployed tools and skills and the runner’s configured model.`}
      </p>
      {guidedCodex && allowed && !busy && !error && (
        <p role="status">
          {config.loading ? (
            'Checking the published Codex default…'
          ) : codexModel ? (
            <>
              {prepared ? 'Verified Codex model for this review' : 'Published Codex default'}{' '}
              <code className="break-all">{codexModel}</code>
              {codexModel.endsWith('.coding_astra') && ' · high reasoning effort'}
            </>
          ) : (
            'The published Codex default is unavailable. Verify settings to review the model before starting.'
          )}
        </p>
      )}
      {guided && !guidedCodex && (
        <p>
          Required runner model <code className="break-all">{studioRunnerModel(job, catalog)}</code>. The selected
          agent’s default must match before the evaluation can start.
        </p>
      )}
      {history.loading && <p role="status">Checking saved configurations…</p>}
      {history.error && <p role="alert">Couldn’t load the configuration history.</p>}
      {!history.loading && !history.error && !current && <p role="alert">No installed configuration is available.</p>}
      <fieldset disabled={disabled} className={guided ? 'grid gap-3 sm:grid-cols-2' : 'grid gap-3 md:grid-cols-3'}>
        {!guided && (
          <label className="grid gap-1">
            Gateway configuration
            <select
              className="min-w-0 rounded border p-2"
              value={selected}
              onChange={(e) => {
                setSelected(e.target.value);
                setError('');
              }}
            >
              <option value="">Current · {current?.slice(0, 12)}</option>
              {[...saved].map(([id, name]) => (
                <option value={id} key={id}>
                  {name} · {id.slice(0, 12)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="grid gap-1">
          Coding agent
          <select
            value={job}
            className="rounded border p-2"
            onChange={(e) => {
              setJob(e.target.value === 'cap_harbor_codex' ? 'cap_harbor_codex' : 'cap_harbor_regression');
              setError('');
            }}
          >
            <option value="cap_harbor_regression">Claude Code</option>
            <option value="cap_harbor_codex">Codex</option>
          </select>
        </label>
        <label className="grid gap-1">
          Attempts per task
          <select value={attempts} className="rounded border p-2" onChange={(e) => setAttempts(Number(e.target.value))}>
            {Array.from({ length: MAX_EVAL_ATTEMPTS }, (_, i) => (
              <option key={i} value={i + 1}>
                {i + 1}
              </option>
            ))}
          </select>
        </label>
      </fieldset>
      {!guided && (
        <details>
          <summary className="cursor-pointer">Save or open a configuration reference</summary>
          <p className="my-2 text-muted-foreground">
            The YAML points to a snapshot in this workspace. Access is checked again on review. Model service routing
            and client policies are managed separately.
          </p>
          {allowed && (
            <a
              className="text-link underline"
              download={'gateway-' + snapshot.slice(0, 12) + '.yaml'}
              href={'data:application/yaml;charset=utf-8,' + encodeURIComponent(snapshotYaml(scope, snapshot))}
            >
              Save YAML reference
            </a>
          )}
          <input
            type="file"
            aria-label="Open YAML reference"
            accept=".yaml,.yml"
            className="mt-2 block"
            disabled={disabled}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file || pending.current) return;
              pending.current = true;
              setBusy(true);
              setError('');
              void (async () => {
                try {
                  if (file.size > 4096) throw new Error('Choose a saved Gateway reference up to 4 KB.');
                  const digest = readSnapshot(await file.text(), scope);
                  setSelected(digest);
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Could not load the saved configuration.');
                } finally {
                  pending.current = false;
                  setBusy(false);
                }
              })();
            }}
          />
        </details>
      )}
      {historical && (
        <div className="space-y-2 rounded border p-3">
          <p>
            Only one configuration is live. Review any differences below, then plan, approve and apply the change for
            the workspace before testing. Selecting a snapshot changes nothing.
          </p>
          <div className="flex flex-wrap gap-2">
            {parts.map((p) => (
              <Button
                key={p.partKind}
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled || !allowed}
                onClick={() => setTarget(p)}
              >
                Review {p.label}
              </Button>
            ))}
          </div>
          {target && (
            <RollbackPartDialog
              open
              onOpenChange={(v) => {
                if (!v) setTarget(null);
              }}
              target={target}
              snapshotDigest={snapshot}
            />
          )}
        </div>
      )}
      {suite.unprovenTasks.length > 0 && (
        <p role="alert">Finish proof for {suite.unprovenTasks.length} tasks before testing this suite.</p>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {guided && prepared?.card.previous_suite_run_id && !rerun ? (
        <div className="space-y-2">
          <p role="status">
            You already started run {prepared.card.previous_suite_run_id} with these settings. Another run may incur
            additional charges.
          </p>
          <Button onClick={() => setRerun(true)}>Review a new run</Button>
          <Button variant="outline" onClick={() => setPrepared(null)}>
            Cancel
          </Button>
        </div>
      ) : prepared ? (
        <ActionConfirmCard prepared={prepared} guidedSuite={guided} onCancel={() => setPrepared(null)} />
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={!allowed || busy || !suite.tasks.length || suite.unprovenTasks.length > 0}
            onClick={() => void review()}
          >
            {busy ? 'Checking configuration…' : 'Verify settings and review cost'}
          </Button>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              setError('');
              history.reload();
              if (guidedCodex) config.reload();
            }}
          >
            Refresh
          </Button>
        </div>
      )}
    </section>
  );
}
