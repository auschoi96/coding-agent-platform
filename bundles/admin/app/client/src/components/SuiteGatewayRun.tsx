import { useContext, useRef, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { KitContext, useJson } from '@/lib/kit';
import { prepareAppAction } from '@/lib/actions';
import type { BenchmarkSuiteSummary } from '../../../shared/benchmark-types';
import type { PartsHistoryResponse } from '../../../shared/parts-types';
import { MAX_EVAL_ATTEMPTS, type PrepareActionResponse } from '../../../shared/action-types';
import { ActionConfirmCard } from './ActionConfirmCard';
import { RollbackPartDialog, type RollbackTarget } from './RollbackPartDialog';

const parts: RollbackTarget[] = [
  { partKind: 'coding_agent_config', label: 'Coding agents and defaults' },
  { partKind: 'mcp_servers', label: 'MCP tools' },
  { partKind: 'skills', label: 'Skills' },
];
const hash = /^[a-f0-9]{64}$/;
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

export function SuiteGatewayRun({ suite }: { suite: BenchmarkSuiteSummary }) {
  const kit = useContext(KitContext);
  const [open, setOpen] = useState(false);
  if (!kit) return null;
  const scope = JSON.stringify([kit.workspaceUrl, kit.catalog, kit.target]);
  if (!open)
    return (
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        Test this suite
      </Button>
    );
  return <GatewayReview key={JSON.stringify([scope, kit.user, suite.suitePath])} suite={suite} scope={scope} />;
}

function GatewayReview({ suite, scope }: { suite: BenchmarkSuiteSummary; scope: string }) {
  const history = useJson<PartsHistoryResponse>('/api/cc/parts/history?partKind=coding_agent_config');
  const [selected, setSelected] = useState('');
  const [job, setJob] = useState<'cap_harbor_regression' | 'cap_harbor_codex'>('cap_harbor_regression');
  const [attempts, setAttempts] = useState(1);
  const [target, setTarget] = useState<RollbackTarget | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [prepared, setPrepared] = useState<PrepareActionResponse | null>(null);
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
  const allowed = !!current && hash.test(current) && hash.test(snapshot) && !history.error && !history.loading;
  async function review() {
    if (!allowed || pending.current || prepared) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await prepareAppAction({
        action_name: 'launch_eval_run',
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
        c.attempts !== attempts ||
        c.arms.length !== 0
      )
        throw new Error('The deployed settings or review changed. Refresh before trying again.');
      setPrepared(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to verify the selected configuration.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <section className="space-y-3 rounded-lg border p-4 text-sm" aria-label="Test suite with Unity Gateway">
      <h3 className="font-semibold">Test {suite.suiteName} with Unity Gateway</h3>
      <p>
        {suite.tasks.length} tasks · {suite.tasks.length * attempts} planned trials. All tasks run with the deployed
        tools and skills and the runner’s configured model.
      </p>
      {history.loading && <p role="status">Checking saved configurations…</p>}
      {history.error && <p role="alert">Couldn’t load the configuration history.</p>}
      {!history.loading && !history.error && !current && <p role="alert">No installed configuration is available.</p>}
      <fieldset disabled={disabled} className="grid gap-3 md:grid-cols-3">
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
      <details>
        <summary className="cursor-pointer">Save or open a configuration reference</summary>
        <p className="my-2 text-muted-foreground">
          The YAML points to a snapshot in this workspace. Access is checked again on review. Model service routing and
          client policies are managed separately.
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
      {prepared ? (
        <ActionConfirmCard prepared={prepared} onCancel={() => setPrepared(null)} />
      ) : (
        <div className="flex gap-2">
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
            }}
          >
            Refresh
          </Button>
        </div>
      )}
    </section>
  );
}
