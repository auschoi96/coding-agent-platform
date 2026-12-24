import { MAX_EVAL_ATTEMPTS } from '../../../../shared/action-types';
import { validOntologyDomain } from '../../../../shared/studio-arm-pins';
import { isOntologySetup, setupDescription } from '../../../../shared/studio-provision';
import { useRef, useState } from 'react';
import { Badge, Button, Label } from '@databricks/appkit-ui/react';
import { Plus, Trash2 } from 'lucide-react';
import type { StudyArmDraft, StudyArmsPlan } from '../../../../shared/study-types';
import { Step7ComponentsReview } from './Step7ComponentsReview';

export interface Step7ArmsEditorProps {
  armsPlan: StudyArmsPlan;
  isStudyLocked: boolean;
  canEdit: boolean;
  busy: boolean;
  subagentsDir: string;
  onChange: (next: StudyArmsPlan) => void;
  onProposeCanonicalByoArms: () => void;
}

function parseCsvList(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function patchArmDraft(arm: StudyArmDraft, patch: Partial<StudyArmDraft>): StudyArmDraft {
  const next: StudyArmDraft = { ...arm, ...patch };
  for (const key of [
    'model',
    'skills',
    'mcp_servers',
    'variant',
    'subagents_dir',
    'instructions_file',
    'claude_dropins_dir',
    'command_argv_json',
    'command_setup_requirements',
    'command_pip_find_links',
    'command_config_dir',
  ] as const) {
    if (next[key] !== undefined && next[key].trim() === '') {
      delete next[key];
    }
  }
  if (!next.agent) delete next.agent;
  if (!next.kind) delete next.kind;
  if (!next.command_env_allowlist || next.command_env_allowlist.length === 0) {
    delete next.command_env_allowlist;
  }
  return next;
}

export function OntologyDomainField({
  plan,
  disabled,
  guided,
  invalid = plan.ontology_domain !== undefined && !validOntologyDomain(plan.ontology_domain),
  onChange,
}: {
  plan: StudyArmsPlan;
  disabled: boolean;
  guided?: boolean;
  invalid?: boolean;
  onChange: (next: StudyArmsPlan) => void;
}) {
  // Keep spaces while typing a multiword name. Only the normalized value belongs in the plan.
  const [input, setInput] = useState<{ plan: StudyArmsPlan; text: string }>();
  const id = guided ? 'guided-ontology-domain' : 'step7-ontology-domain';
  return (
    <div className="space-y-1">
      <label className="text-sm font-medium" htmlFor={id}>
        {guided ? 'Which Unity Ontology domain should I check?' : 'Unity Ontology domain (optional)'}
      </label>
      <input
        id={id}
        data-testid={id}
        type="text"
        autoComplete="off"
        disabled={disabled}
        aria-describedby={id + '-help'}
        aria-invalid={invalid}
        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
        value={input?.plan === plan ? input.text : (plan.ontology_domain ?? '')}
        onChange={(event) => {
          const text = event.target.value;
          const domain = text.normalize('NFKC').trim();
          const next = { ...plan };
          if (domain) next.ontology_domain = domain;
          else delete next.ontology_domain;
          setInput({ plan: next, text });
          onChange(next);
        }}
        onBlur={() => setInput(undefined)}
      />
      <div id={id + '-help'} className="text-sm text-muted-foreground">
        {invalid ? (
          <p role="alert" className="text-destructive">
            Start with a letter or number and use up to 128 characters. Remove secrets or unsupported punctuation, or
            clear the field.
          </p>
        ) : (
          <>
            {!disabled && <p>Enter the exact display name or leave this blank.</p>}
            <p aria-live="polite">{setupDescription(plan)}</p>
          </>
        )}
      </div>
    </div>
  );
}

export function Step7ArmsEditor({
  armsPlan,
  isStudyLocked,
  canEdit,
  busy,
  subagentsDir,
  onChange: changePlan,
  onProposeCanonicalByoArms,
}: Step7ArmsEditorProps) {
  const editable = canEdit && !isStudyLocked && !busy;
  const excludePublished = armsPlan.shipped_components === 'none';
  const ontology = isOntologySetup(armsPlan);
  function onChange(next: StudyArmsPlan) {
    if (ontology && !isOntologySetup(next)) delete next.ontology_domain;
    if (next.job_key !== 'cap_harbor_codex') delete next.reasoning_effort;
    changePlan(next);
  }
  const nextRowKeyRef = useRef(armsPlan.arms.length);
  const [rowKeys, setRowKeys] = useState<string[]>(() => armsPlan.arms.map((_, i) => `arm-item-${i + 1}`));
  const [expandedEnvRows, setExpandedEnvRows] = useState<Record<string, boolean>>({});

  // A reader assignment fixes both setups, including the current one, even before the study is locked.
  if (armsPlan.arms.some((arm) => arm.reader_pair !== undefined)) {
    return (
      <div className="space-y-2 text-sm" data-testid="step7-arms-editor">
        <p className="font-medium">
          Read-only setup · {armsPlan.attempts} {armsPlan.attempts === 1 ? 'attempt' : 'attempts'} per task
          {armsPlan.n_concurrent !== undefined &&
            ` · ${armsPlan.n_concurrent} ${armsPlan.n_concurrent === 1 ? 'worker' : 'workers'} per setup`}
        </p>
        <Step7ComponentsReview plan={armsPlan} />
      </div>
    );
  }

  const candidateCount = armsPlan.arms.filter((a) => a.name.trim() !== '' && a.name.trim() !== 'current').length;

  const names = [...new Set(armsPlan.arms.map((a) => a.name.trim()).filter((name) => name && name !== 'current'))];
  const pairs = names.flatMap((reference) =>
    names.filter((candidate) => candidate !== reference).map((candidate) => ({ reference, candidate }))
  );
  const selected = armsPlan.report_pair;
  const pairIndex = selected
    ? pairs.findIndex((p) => p.reference === selected.reference && p.candidate === selected.candidate)
    : -1;

  const updateArmAt = (index: number, patch: Partial<StudyArmDraft>) => {
    onChange({
      ...armsPlan,
      arms: armsPlan.arms.map((arm, idx) => (idx === index ? patchArmDraft(arm, patch) : arm)),
    });
  };

  const addArm = () => {
    const idx = armsPlan.arms.length + 1;
    nextRowKeyRef.current += 1;
    const newKey = `arm-item-${nextRowKeyRef.current}`;
    setRowKeys((prev) => [...prev, newKey]);
    onChange({
      ...armsPlan,
      arms: [...armsPlan.arms, { name: `candidate-${idx}` }],
    });
  };

  const removeArmAt = (index: number) => {
    setRowKeys((prev) => prev.filter((_, idx) => idx !== index));
    onChange({
      ...armsPlan,
      arms: armsPlan.arms.filter((_, idx) => idx !== index),
    });
  };

  return (
    <div className="space-y-4" data-testid="step7-arms-editor">
      <div className="grid gap-3 md:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor="step7-job-key">Coding agent to test</Label>
          <select
            id="step7-job-key"
            disabled={!editable}
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-sm"
            value={armsPlan.job_key}
            onChange={(e) =>
              onChange({
                ...armsPlan,
                job_key: e.target.value as StudyArmsPlan['job_key'],
              })
            }
          >
            <option value="cap_harbor_regression">Claude Code</option>
            <option value="cap_harbor_codex">Codex</option>
          </select>
          <p className="text-xs text-muted-foreground">
            Studio uses an existing evaluation runner. No new job is required.
          </p>
        </div>
        <div className="space-y-1">
          <Label htmlFor="step7-attempts">Attempts per task (1–{MAX_EVAL_ATTEMPTS})</Label>
          <input
            id="step7-attempts"
            type="number"
            min={1}
            max={MAX_EVAL_ATTEMPTS}
            disabled={!editable}
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
            value={armsPlan.attempts}
            onChange={(e) => onChange({ ...armsPlan, attempts: Number(e.target.value) || 1 })}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="step7-n-concurrent">Concurrency (1–4)</Label>
          <input
            id="step7-n-concurrent"
            data-testid="step7-n-concurrent"
            type="number"
            min={1}
            max={4}
            disabled={!editable}
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
            value={armsPlan.n_concurrent ?? ''}
            onChange={(e) => {
              const raw = e.target.value.trim();
              if (raw === '') {
                const next = { ...armsPlan };
                delete next.n_concurrent;
                onChange(next);
              } else {
                const parsed = Number(raw);
                onChange({ ...armsPlan, n_concurrent: Number.isFinite(parsed) ? parsed : 2 });
              }
            }}
            placeholder="2"
          />
        </div>
        <div className="space-y-1 md:col-span-2">
          <Label htmlFor="step7-current-model">Current baseline model (optional gateway FQN)</Label>
          <input
            id="step7-current-model"
            data-testid="step7-current-model"
            type="text"
            disabled={!editable}
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
            value={armsPlan.current_model ?? ''}
            onChange={(e) =>
              onChange({
                ...armsPlan,
                current_model: e.target.value.trim() === '' ? null : e.target.value,
              })
            }
            placeholder="anthropic/<catalog>.cap_gateway.<service>"
          />
        </div>
        {armsPlan.job_key === 'cap_harbor_codex' && (
          <div className="space-y-1">
            <Label htmlFor="step7-reasoning-effort">Codex reasoning effort</Label>
            <select
              id="step7-reasoning-effort"
              disabled={!editable}
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
              value={armsPlan.reasoning_effort ?? ''}
              onChange={(e) => {
                const next = { ...armsPlan };
                if (e.target.value === 'high') next.reasoning_effort = 'high';
                else delete next.reasoning_effort;
                onChange(next);
              }}
            >
              <option value="">Job default</option>
              <option value="high">High</option>
            </select>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="step7-estimated-cost">Estimated cost USD (optional)</Label>
          <input
            id="step7-estimated-cost"
            data-testid="step7-estimated-cost"
            type="number"
            step="0.01"
            min={0}
            disabled={!editable}
            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
            value={armsPlan.estimated_cost_usd ?? ''}
            onChange={(e) =>
              onChange({
                ...armsPlan,
                estimated_cost_usd: e.target.value === '' ? null : Number(e.target.value),
              })
            }
            placeholder="unknown"
          />
        </div>
        {!armsPlan.baseline_only && (
          <div className="space-y-1 md:col-span-3">
            <Label htmlFor="step7-mde">Power / MDE note</Label>
            <input
              id="step7-mde"
              type="text"
              disabled={!editable}
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
              value={armsPlan.mde_note ?? ''}
              onChange={(e) => onChange({ ...armsPlan, mde_note: e.target.value })}
            />
          </div>
        )}
      </div>

      <div className="space-y-1 rounded-lg border border-border p-3">
        <div className="flex items-center gap-2">
          <input
            id="step7-exclude-published"
            data-testid="step7-exclude-published"
            type="checkbox"
            aria-describedby="step7-components-help"
            disabled={!editable}
            checked={excludePublished}
            onChange={(event) => {
              const next = { ...armsPlan };
              if (event.target.checked) next.shipped_components = 'none';
              else delete next.shipped_components;
              onChange(next);
            }}
          />
          <Label htmlFor="step7-exclude-published">Exclude published skills and MCP servers for this study</Label>
        </div>
        <p id="step7-components-help" className="text-sm text-muted-foreground">
          {excludePublished
            ? armsPlan.baseline_only
              ? 'The current harness starts without published skills or MCP servers.'
              : 'Current and all candidates start without published skills or MCP servers. Candidates keep the skills and MCP servers you specify below.'
            : 'The job includes published skills and MCP servers by default.'}{' '}
          Policies still apply.
        </p>
        {editable && !armsPlan.baseline_only && !ontology && (
          <p className="text-sm text-muted-foreground">
            To compare {armsPlan.job_key === 'cap_harbor_codex' ? 'Codex' : 'Claude Code'} with and without Genie,{' '}
            {!excludePublished && 'check this box and '}enter the Genie MCP server only on the candidate.
          </p>
        )}
      </div>

      {ontology && <OntologyDomainField plan={armsPlan} disabled={!editable} onChange={onChange} />}

      {armsPlan.baseline_only ? (
        <p className="rounded-lg bg-muted p-3 text-sm" data-testid="step7-baseline-only">
          Current setup only. This measurement does not change the accepted baseline.
        </p>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-medium text-muted-foreground">
              Planned arms ({candidateCount} {candidateCount === 1 ? 'candidate' : 'candidates'} + current baseline U)
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {!isStudyLocked && canEdit && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="propose-canonical-byo-arms-btn"
                  disabled={busy || !subagentsDir}
                  onClick={onProposeCanonicalByoArms}
                >
                  Propose 4 canonical arms (U / U+knowledge / Generic Factory / BYO Factory)
                </Button>
              )}
              {editable && (
                <Button type="button" variant="outline" size="sm" data-testid="step7-add-arm-btn" onClick={addArm}>
                  <Plus className="mr-1.5 size-3.5" aria-hidden="true" />
                  Add Arm
                </Button>
              )}
            </div>
          </div>
          {!isStudyLocked && canEdit && !subagentsDir && (
            <p className="text-xs text-muted-foreground">
              Set the governed subagents directory in Step 6 to propose factory arms.
            </p>
          )}

          <div className="flex flex-wrap gap-2" data-testid="step7-planned-arms">
            {!armsPlan.arms.some((a) => a.name.trim() === 'current') && (
              <Badge variant="outline" className="font-mono text-xs" data-testid="step7-arm-current-baseline">
                current (U · base harness)
              </Badge>
            )}
            {armsPlan.arms.map((arm, idx) => {
              const envKeys = (arm.command_env_allowlist ?? [])
                .map((kv) => kv.split('=')[0]?.trim() ?? '')
                .filter(Boolean);
              return (
                <Badge key={rowKeys[idx] ?? arm.name} variant="outline" className="font-mono text-xs">
                  {arm.name}
                  {arm.agent ? ` · agent:${arm.agent}` : ''}
                  {arm.mcp_servers ? ` · MCP: ${arm.mcp_servers}` : ''}
                  {arm.skills ? ` · skills:${arm.skills}` : ''}
                  {arm.instructions_file ? ` · instr:${arm.instructions_file.split('/').pop()}` : ''}
                  {arm.subagents_dir ? ` · subagents:${arm.subagents_dir.split('/').pop()}` : ''}
                  {arm.command_argv_json ? ` · byo-argv` : ''}
                  {arm.command_config_dir ? ` · cfg:${arm.command_config_dir.split('/').pop()}` : ''}
                  {arm.command_setup_requirements ? ` · lockfile` : ''}
                  {arm.command_pip_find_links ? ` · wheelhouse` : ''}
                  {arm.claude_dropins_dir ? ` · dropins:${arm.claude_dropins_dir.split('/').pop()}` : ''}
                  {envKeys.length > 0 ? ` · env_keys:${envKeys.join(',')}` : ''}
                  {arm.model ? ` · ${arm.model}` : ''}
                </Badge>
              );
            })}
          </div>

          <div className="rounded-lg border border-border p-3 space-y-2">
            <Label htmlFor="study-pair">Direct comparison (optional)</Label>
            <select
              id="study-pair"
              disabled={!editable || (!selected && !pairs.length)}
              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
              value={selected ? String(pairIndex) : ''}
              onChange={(event) => {
                const next = { ...armsPlan };
                if (event.target.value === '') delete next.report_pair;
                else next.report_pair = pairs[Number(event.target.value)];
                onChange(next);
              }}
            >
              <option value="">Compare each candidate to current only</option>
              {selected && pairIndex === -1 && (
                <option disabled value="-1">
                  Select a new pair after editing arms
                </option>
              )}
              {pairs.map((pair, index) => (
                <option key={JSON.stringify(pair)} value={index}>
                  {pair.reference} → {pair.candidate}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">
              {selected && pairIndex >= 0
                ? `Use ${selected.reference} as the reference for ${selected.candidate}. Locking the study fixes this direction. Each candidate also keeps its verdict against current.`
                : 'Add two named candidates to compare releases directly. Choose the reference on the left and the proposed change on the right before locking.'}
            </p>
          </div>

          <div className="space-y-3 pt-1">
            {armsPlan.arms.map((arm, idx) => {
              const keySlug = arm.name || `idx-${idx}`;
              const isCommandArm =
                arm.agent === 'command' ||
                arm.kind === 'command' ||
                Boolean(
                  arm.command_argv_json ||
                    arm.command_setup_requirements ||
                    arm.command_pip_find_links ||
                    arm.command_config_dir ||
                    (arm.command_env_allowlist && arm.command_env_allowlist.length > 0)
                );
              return (
                <div
                  key={rowKeys[idx] ?? `arm-row-${keySlug}`}
                  className="space-y-3 rounded-lg border border-border p-3"
                  data-testid={`step7-arm-card-${idx}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-foreground">
                      Arm {idx + 1}: {arm.name || '(unnamed)'}
                    </span>
                    {editable && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid={`step7-remove-arm-${idx}`}
                        onClick={() => removeArmAt(idx)}
                      >
                        <Trash2 className="mr-1 size-3.5" aria-hidden="true" />
                        Remove
                      </Button>
                    )}
                  </div>

                  <div className="grid gap-3 md:grid-cols-3">
                    <div className="space-y-1">
                      <Label htmlFor={`arm-name-${keySlug}`}>Arm name</Label>
                      <input
                        id={`arm-name-${keySlug}`}
                        data-testid={`step7-arm-name-${idx}`}
                        type="text"
                        disabled={!editable}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={arm.name}
                        onChange={(e) => updateArmAt(idx, { name: e.target.value })}
                      />
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={`arm-agent-${keySlug}`}>Agent override</Label>
                      <select
                        id={`arm-agent-${keySlug}`}
                        data-testid={`step7-arm-agent-${idx}`}
                        disabled={!editable}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                        value={arm.agent ?? ''}
                        onChange={(e) =>
                          updateArmAt(idx, {
                            agent: (e.target.value || undefined) as StudyArmDraft['agent'],
                          })
                        }
                      >
                        <option value="">(inherit job default)</option>
                        <option value="claude-code">claude-code</option>
                        <option value="codex">codex</option>
                        <option value="command">command (BYO)</option>
                      </select>
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={`arm-kind-${keySlug}`}>Arm kind</Label>
                      <select
                        id={`arm-kind-${keySlug}`}
                        data-testid={`step7-arm-kind-${idx}`}
                        disabled={!editable}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                        value={arm.kind ?? ''}
                        onChange={(e) =>
                          updateArmAt(idx, {
                            kind: (e.target.value || undefined) as StudyArmDraft['kind'],
                          })
                        }
                      >
                        <option value="">(unset)</option>
                        <option value="harness">harness</option>
                        <option value="command">command</option>
                      </select>
                    </div>

                    <div className="space-y-1 md:col-span-2">
                      <Label htmlFor={`arm-model-${keySlug}`}>Model (optional gateway FQN)</Label>
                      <input
                        id={`arm-model-${keySlug}`}
                        data-testid={`step7-arm-model-${idx}`}
                        type="text"
                        disabled={!editable}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={arm.model ?? ''}
                        onChange={(e) => updateArmAt(idx, { model: e.target.value })}
                        placeholder="anthropic/<catalog>.cap_gateway.<service>"
                      />
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={`arm-variant-${keySlug}`}>Variant</Label>
                      <input
                        id={`arm-variant-${keySlug}`}
                        data-testid={`step7-arm-variant-${idx}`}
                        type="text"
                        disabled={!editable}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={arm.variant ?? ''}
                        onChange={(e) => updateArmAt(idx, { variant: e.target.value })}
                      />
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={`arm-skills-${keySlug}`}>Skills CSV</Label>
                      <input
                        id={`arm-skills-${keySlug}`}
                        data-testid={`step7-arm-skills-${idx}`}
                        type="text"
                        disabled={!editable}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={arm.skills ?? ''}
                        onChange={(e) => updateArmAt(idx, { skills: e.target.value })}
                      />
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={`arm-mcp-${keySlug}`}>MCP servers (comma-separated)</Label>
                      <input
                        id={`arm-mcp-${keySlug}`}
                        data-testid={`step7-arm-mcp-${idx}`}
                        type="text"
                        disabled={!editable}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        placeholder="catalog.schema.server"
                        value={arm.mcp_servers ?? ''}
                        onChange={(e) => updateArmAt(idx, { mcp_servers: e.target.value })}
                      />
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={`arm-subagents-${keySlug}`}>Subagents dir</Label>
                      <input
                        id={`arm-subagents-${keySlug}`}
                        data-testid={`step7-arm-subagents-${idx}`}
                        type="text"
                        disabled={!editable}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={arm.subagents_dir ?? ''}
                        onChange={(e) => updateArmAt(idx, { subagents_dir: e.target.value })}
                      />
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={`arm-instr-${keySlug}`}>Instructions file</Label>
                      <input
                        id={`arm-instr-${keySlug}`}
                        data-testid={`step7-arm-instructions-${idx}`}
                        type="text"
                        disabled={!editable}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={arm.instructions_file ?? ''}
                        onChange={(e) => updateArmAt(idx, { instructions_file: e.target.value })}
                      />
                    </div>

                    <div className="space-y-1 md:col-span-2">
                      <Label htmlFor={`arm-dropins-${keySlug}`}>Claude drop-ins dir</Label>
                      <input
                        id={`arm-dropins-${keySlug}`}
                        data-testid={`step7-arm-dropins-${idx}`}
                        type="text"
                        disabled={!editable}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                        value={arm.claude_dropins_dir ?? ''}
                        onChange={(e) => updateArmAt(idx, { claude_dropins_dir: e.target.value })}
                      />
                    </div>

                    {isCommandArm && (
                      <>
                        <div className="space-y-1 md:col-span-3">
                          <Label htmlFor={`arm-argv-${keySlug}`}>BYO command_argv_json</Label>
                          <input
                            id={`arm-argv-${keySlug}`}
                            data-testid={`step7-arm-argv-${idx}`}
                            type="text"
                            disabled={!editable}
                            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                            value={arm.command_argv_json ?? ''}
                            onChange={(e) => updateArmAt(idx, { command_argv_json: e.target.value })}
                          />
                        </div>

                        <div className="space-y-1">
                          <Label htmlFor={`arm-reqs-${keySlug}`}>BYO setup requirements path</Label>
                          <input
                            id={`arm-reqs-${keySlug}`}
                            data-testid={`step7-arm-reqs-${idx}`}
                            type="text"
                            disabled={!editable}
                            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                            value={arm.command_setup_requirements ?? ''}
                            onChange={(e) => updateArmAt(idx, { command_setup_requirements: e.target.value })}
                          />
                        </div>

                        <div className="space-y-1">
                          <Label htmlFor={`arm-wheelhouse-${keySlug}`}>
                            BYO wheelhouse dir (command_pip_find_links)
                          </Label>
                          <input
                            id={`arm-wheelhouse-${keySlug}`}
                            data-testid={`step7-arm-wheelhouse-${idx}`}
                            type="text"
                            disabled={!editable}
                            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                            value={arm.command_pip_find_links ?? ''}
                            onChange={(e) => updateArmAt(idx, { command_pip_find_links: e.target.value })}
                          />
                        </div>

                        <div className="space-y-1">
                          <Label htmlFor={`arm-cfg-${keySlug}`}>BYO config dir</Label>
                          <input
                            id={`arm-cfg-${keySlug}`}
                            data-testid={`step7-arm-config-${idx}`}
                            type="text"
                            disabled={!editable}
                            className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                            value={arm.command_config_dir ?? ''}
                            onChange={(e) => updateArmAt(idx, { command_config_dir: e.target.value })}
                          />
                        </div>

                        <div className="space-y-1 md:col-span-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <Label htmlFor={`arm-env-${keySlug}`}>
                              BYO env allowlist keys:{' '}
                              <span className="font-mono">
                                {(arm.command_env_allowlist ?? [])
                                  .map((kv) => kv.split('=')[0]?.trim() ?? '')
                                  .filter(Boolean)
                                  .join(', ') || '(none)'}
                              </span>
                            </Label>
                            {editable && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                data-testid={`step7-arm-env-toggle-${idx}`}
                                onClick={() => {
                                  const rowKey = rowKeys[idx] ?? `arm-row-${keySlug}`;
                                  setExpandedEnvRows((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }));
                                }}
                              >
                                {expandedEnvRows[rowKeys[idx] ?? `arm-row-${keySlug}`]
                                  ? 'Hide env values'
                                  : 'Edit env values'}
                              </Button>
                            )}
                          </div>
                          {expandedEnvRows[rowKeys[idx] ?? `arm-row-${keySlug}`] && (
                            <input
                              id={`arm-env-${keySlug}`}
                              data-testid={`step7-arm-env-${idx}`}
                              type="text"
                              disabled={!editable}
                              className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
                              value={(arm.command_env_allowlist ?? []).join(', ')}
                              onChange={(e) =>
                                updateArmAt(idx, { command_env_allowlist: parseCsvList(e.target.value) })
                              }
                              placeholder="CAP_MODE=factory, LOG_LEVEL=info"
                            />
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
