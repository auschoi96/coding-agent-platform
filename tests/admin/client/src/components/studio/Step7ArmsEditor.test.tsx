// @vitest-environment node
import React, { act, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../../lib/test-dom';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from '@app/shared/studio-arm-pins';
import type { StudyArmsPlan } from '@app/shared/study-types';

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: string) => {
    const Comp = ({ children, ...props }: { children?: React.ReactNode; [k: string]: unknown }) =>
      React.createElement(tag, props, children);
    Comp.displayName = `Mock_${tag}`;
    return Comp;
  };
  return {
    Badge: mk('span'),
    Button: mk('button'),
    Label: mk('label'),
  };
});

vi.mock('lucide-react', () => ({
  Plus: () => null,
  Trash2: () => null,
}));

import { Step7ArmsEditor } from '@/components/studio/Step7ArmsEditor';

type DomNode = {
  tagName?: string;
  textContent?: string | null;
  childNodes?: readonly object[];
  getAttribute?: (name: string) => string | null;
  [k: string]: unknown;
};

type ReactPropsBag = {
  onClick?: (e: unknown) => void;
  onChange?: (e: unknown) => void;
  disabled?: boolean;
  value?: unknown;
};

function reactPropsOf(node: DomNode): ReactPropsBag | undefined {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  return key ? (node[key] as ReactPropsBag | undefined) : undefined;
}

function findNodes(root: object, predicate: (node: DomNode) => boolean): DomNode[] {
  const out: DomNode[] = [];
  const visit = (raw: object) => {
    const node = raw as DomNode;
    if (predicate(node)) out.push(node);
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(root);
  return out;
}

function byTestId(root: object, testId: string): DomNode | undefined {
  return findNodes(root, (n) => n.getAttribute?.('data-testid') === testId)[0];
}

function byId(root: object, id: string): DomNode | undefined {
  return findNodes(root, (n) => n.getAttribute?.('id') === id)[0];
}

async function setVal(node: DomNode | undefined, value: string): Promise<void> {
  if (!node) throw new Error('setVal: missing node');
  await act(async () => {
    reactPropsOf(node)?.onChange?.({ target: { value } });
    await Promise.resolve();
  });
}

describe('Step7ArmsEditor (lossless Step 7 editable arms[])', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
  });

  afterEach(() => {
    dom.cleanup();
  });

  it.each([true, false])('reviews fixed reader profiles without editing or replacing them (Codex=%s)', (codex) => {
    const digest = 'e'.repeat(64);
    const arm = { name: 'modeled-data', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS };
    const plan: StudyArmsPlan = {
      job_key: codex ? 'cap_harbor_codex' : 'cap_harbor_regression',
      current_model: codex
        ? 'openai/test_cat.cap_gateway.coding_astra'
        : 'anthropic/test_cat.cap_gateway.coding_default',
      ...(codex && { reasoning_effort: 'high' }),
      attempts: 3,
      n_concurrent: 1,
      shipped_components: 'none',
      arms: [{ ...arm, reader_pair: digest }],
    };
    const change = vi.fn();
    const replace = vi.fn();
    const view = (armsPlan: StudyArmsPlan, locked = false) => (
      <Step7ArmsEditor
        armsPlan={armsPlan}
        isStudyLocked={locked}
        canEdit
        busy={false}
        subagentsDir="/Volumes/test_cat/cap_evals/study_config/subagents/demo"
        onChange={change}
        onProposeCanonicalByoArms={replace}
      />
    );
    const mounted = mountReact(view(plan), dom.container);
    const controls = () =>
      findNodes(dom.container, (node) => /^(INPUT|SELECT|BUTTON|TEXTAREA)$/.test(node.tagName ?? ''));
    for (const locked of [false, true]) {
      mounted.rerender(view(plan, locked));
      expect(controls()).toHaveLength(0);
      expect(dom.container.textContent).toContain('Read-only setup · 3 attempts per task · 1 worker per setup');
      expect(dom.container.textContent).toContain(
        codex ? 'Codex · Astra · High reasoning' : 'Claude Code · Native model'
      );
      expect(dom.container.textContent).toContain('three read-only Unity Ontology tools');
      expect(dom.container.textContent).not.toContain(digest);
      expect(dom.container.textContent).not.toMatch(/test_cat|Only the second setup|MCP servers/);
    }
    // Malformed reader assignments must not fall back to editable, single-reader Ontology controls.
    mounted.rerender(view({ ...plan, arms: [{ ...arm, reader_pair: '' }] }));
    expect(controls()).toHaveLength(0);
    expect(findNodes(dom.container, (node) => node.getAttribute?.('role') === 'alert')).toHaveLength(1);
    // A name alone does not select a reader profile.
    mounted.rerender(view({ ...plan, arms: [arm] }));
    expect(byId(dom.container, 'step7-ontology-domain')).toBeDefined();
    expect(byTestId(dom.container, 'step7-add-arm-btn')).toBeDefined();
    expect(byTestId(dom.container, 'propose-canonical-byo-arms-btn')).toBeDefined();
    expect(change).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('offers high effort only for Codex and clears it on default or harness change', async () => {
    const initial: StudyArmsPlan = { job_key: 'cap_harbor_codex', attempts: 2, arms: [], baseline_only: true };
    const onChange = vi.fn<(plan: StudyArmsPlan) => void>();
    const view = (armsPlan: StudyArmsPlan, locked = false) => (
      <Step7ArmsEditor
        armsPlan={armsPlan}
        isStudyLocked={locked}
        canEdit
        busy={false}
        subagentsDir=""
        onChange={onChange}
        onProposeCanonicalByoArms={vi.fn()}
      />
    );
    const mounted = mountReact(view(initial), dom.container);
    const field = () => byId(dom.container, 'step7-reasoning-effort');
    expect(reactPropsOf(field()!)?.value).toBe('');
    await setVal(field(), 'high');
    const high = onChange.mock.calls.at(-1)![0];
    expect(high).toStrictEqual({ ...initial, reasoning_effort: 'high' });
    mounted.rerender(view(high, true));
    expect(reactPropsOf(field()!)).toMatchObject({ value: 'high', disabled: true });
    mounted.rerender(view(high));
    await setVal(field(), '');
    expect(onChange.mock.calls.at(-1)![0]).toStrictEqual(initial);
    await setVal(byId(dom.container, 'step7-job-key'), 'cap_harbor_regression');
    const claude = onChange.mock.calls.at(-1)![0];
    expect(claude).toStrictEqual({ ...initial, job_key: 'cap_harbor_regression' });
    mounted.rerender(view(claude));
    expect(field()).toBeUndefined();
    mounted.unmount();
  });

  it('edits one optional display name on the isolated plan and drops it when the candidate is removed', async () => {
    const initial: StudyArmsPlan = {
      job_key: 'cap_harbor_regression',
      shipped_components: 'none',
      attempts: 2,
      arms: [{ name: 'with-ontology', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS }],
    };
    const onChange = vi.fn<(plan: StudyArmsPlan) => void>();
    const latest = () => onChange.mock.calls.at(-1)![0];
    const view = (armsPlan: StudyArmsPlan, locked = false) => (
      <Step7ArmsEditor
        armsPlan={armsPlan}
        isStudyLocked={locked}
        canEdit
        busy={false}
        subagentsDir=""
        onChange={onChange}
        onProposeCanonicalByoArms={vi.fn()}
      />
    );
    const mounted = mountReact(view(initial), dom.container);
    const field = () => byId(dom.container, 'step7-ontology-domain');
    expect(reactPropsOf(field()!)?.value).toBe('');
    expect(dom.container.textContent).toContain('domain access remains unknown');
    await setVal(field(), '  Ｒetail Sales  ');
    const named = latest();
    expect(named).toStrictEqual({ ...initial, ontology_domain: 'Retail Sales' });
    mounted.rerender(view(named));
    expect(dom.container.textContent).toContain('trial identity');
    await setVal(field(), 'Retail!');
    mounted.rerender(view(latest()));
    expect(field()?.getAttribute?.('aria-invalid')).toBe('true');
    await setVal(field(), '');
    expect(latest()).toStrictEqual(initial);
    mounted.rerender(view(named, true));
    expect(reactPropsOf(field()!)?.disabled).toBe(true);
    expect(reactPropsOf(field()!)?.value).toBe('Retail Sales');
    mounted.rerender(view(named));
    act(() => reactPropsOf(byTestId(dom.container, 'step7-remove-arm-0')!)?.onClick?.({}));
    expect(latest()).toStrictEqual({ ...initial, arms: [] });
    mounted.rerender(view({ ...initial, arms: [{ name: 'with-tool', mcp_servers: STUDIO_MCP_SERVER }] }));
    expect(field()).toBeUndefined();
    expect(dom.container.textContent).not.toContain('Retail');
    mounted.unmount();
  });

  it('losslessly edits and round-trips every StudyArmsPlan and StudyArmDraft field (including overlays and BYO wheelhouse) across save and reload', async () => {
    const initial: StudyArmsPlan = {
      job_key: 'cap_harbor_regression',
      attempts: 5,
      n_concurrent: 2,
      current_model: null,
      estimated_cost_usd: null,
      mde_note: 'Initial MDE note',
      arms: [{ name: 'current' }, { name: 'candidate-harness', kind: 'harness', agent: 'claude-code' }],
    };

    let latestPlan: StudyArmsPlan = initial;

    function Harness({ seed }: { seed: StudyArmsPlan }) {
      const [plan, setPlan] = useState<StudyArmsPlan>(seed);
      return (
        <Step7ArmsEditor
          armsPlan={plan}
          isStudyLocked={false}
          canEdit={true}
          busy={false}
          subagentsDir="/Volumes/demo_cat/cap_evals/study_config/subagents/s1"
          onChange={(next) => {
            latestPlan = next;
            setPlan(next);
          }}
          onProposeCanonicalByoArms={() => {}}
        />
      );
    }

    const container = dom.document.createElement('div');
    const mounted = mountReact(<Harness seed={initial} />, container);

    // Edit plan-level fields
    await setVal(byId(container, 'step7-attempts'), '4');
    await setVal(byTestId(container, 'step7-n-concurrent'), '3');
    await setVal(byTestId(container, 'step7-current-model'), 'anthropic/demo_cat.cap_gateway.claude-sonnet-4-5');
    await setVal(byTestId(container, 'step7-estimated-cost'), '24.5');
    await setVal(byId(container, 'step7-mde'), 'MDE 15pp at 4 attempts');

    // Edit harness arm overlays (arm index 1)
    await setVal(byTestId(container, 'step7-arm-model-1'), 'anthropic/demo_cat.cap_gateway.claude-opus-4-6');
    await setVal(byTestId(container, 'step7-arm-skills-1'), 'skills/sql-migration/v1');
    await setVal(byTestId(container, 'step7-arm-mcp-1'), 'demo_cat.cap_mcp.sql_helper');
    await setVal(byTestId(container, 'step7-arm-variant-1'), 'tier-1');
    await setVal(
      byTestId(container, 'step7-arm-subagents-1'),
      '/Volumes/demo_cat/cap_evals/study_config/subagents/sql'
    );
    await setVal(
      byTestId(container, 'step7-arm-instructions-1'),
      '/Volumes/demo_cat/cap_evals/study_config/instructions/CLAUDE.md'
    );
    await setVal(byTestId(container, 'step7-arm-dropins-1'), '/Volumes/demo_cat/cap_evals/study_config/dropins/sql');

    // Add a 3rd BYO command arm (arm index 2) and fill all command_* fields including wheelhouse
    await act(async () => {
      reactPropsOf(byTestId(container, 'step7-add-arm-btn')!)?.onClick?.({});
      await Promise.resolve();
    });
    await setVal(byTestId(container, 'step7-arm-name-2'), 'byo-factory');
    await setVal(byTestId(container, 'step7-arm-kind-2'), 'command');
    await setVal(byTestId(container, 'step7-arm-agent-2'), 'command');
    await setVal(byTestId(container, 'step7-arm-argv-2'), '["/opt/venv/bin/python","-I","/etc/cfg/driver.py"]');
    await setVal(
      byTestId(container, 'step7-arm-reqs-2'),
      '/Volumes/demo_cat/cap_evals/study_config/byo/s1/requirements.lock'
    );
    await setVal(
      byTestId(container, 'step7-arm-wheelhouse-2'),
      '/Volumes/demo_cat/cap_evals/study_config/byo/s1/wheelhouse'
    );
    await setVal(byTestId(container, 'step7-arm-config-2'), '/Volumes/demo_cat/cap_evals/study_config/byo/s1/config');
    await act(async () => {
      reactPropsOf(byTestId(container, 'step7-arm-env-toggle-2')!)?.onClick?.({});
      await Promise.resolve();
    });
    await setVal(byTestId(container, 'step7-arm-env-2'), 'CAP_MODE=factory, LOG_LEVEL=info');

    await setVal(byId(container, 'study-pair'), '1');
    expect(latestPlan.report_pair).toEqual({ reference: 'byo-factory', candidate: 'candidate-harness' });
    await setVal(byId(container, 'study-pair'), '');
    expect(latestPlan.report_pair).toBeUndefined();
    await setVal(byId(container, 'study-pair'), '0');
    const savedSnapshot = JSON.parse(JSON.stringify(latestPlan)) as StudyArmsPlan;
    expect(savedSnapshot).toEqual({
      report_pair: { reference: 'candidate-harness', candidate: 'byo-factory' },
      job_key: 'cap_harbor_regression',
      attempts: 4,
      n_concurrent: 3,
      current_model: 'anthropic/demo_cat.cap_gateway.claude-sonnet-4-5',
      estimated_cost_usd: 24.5,
      mde_note: 'MDE 15pp at 4 attempts',
      arms: [
        { name: 'current' },
        {
          name: 'candidate-harness',
          kind: 'harness',
          agent: 'claude-code',
          model: 'anthropic/demo_cat.cap_gateway.claude-opus-4-6',
          skills: 'skills/sql-migration/v1',
          mcp_servers: 'demo_cat.cap_mcp.sql_helper',
          variant: 'tier-1',
          subagents_dir: '/Volumes/demo_cat/cap_evals/study_config/subagents/sql',
          instructions_file: '/Volumes/demo_cat/cap_evals/study_config/instructions/CLAUDE.md',
          claude_dropins_dir: '/Volumes/demo_cat/cap_evals/study_config/dropins/sql',
        },
        {
          name: 'byo-factory',
          kind: 'command',
          agent: 'command',
          command_argv_json: '["/opt/venv/bin/python","-I","/etc/cfg/driver.py"]',
          command_setup_requirements: '/Volumes/demo_cat/cap_evals/study_config/byo/s1/requirements.lock',
          command_pip_find_links: '/Volumes/demo_cat/cap_evals/study_config/byo/s1/wheelhouse',
          command_config_dir: '/Volumes/demo_cat/cap_evals/study_config/byo/s1/config',
          command_env_allowlist: ['CAP_MODE=factory', 'LOG_LEVEL=info'],
        },
      ],
    });
    mounted.unmount();

    // Reload from saved snapshot and verify every input hydrates identically with zero field loss
    const reloadContainer = dom.document.createElement('div');
    const reloaded = mountReact(<Harness seed={savedSnapshot} />, reloadContainer);
    expect(reactPropsOf(byTestId(reloadContainer, 'step7-n-concurrent')!)?.value).toBe(3);
    expect(reactPropsOf(byTestId(reloadContainer, 'step7-current-model')!)?.value).toBe(
      'anthropic/demo_cat.cap_gateway.claude-sonnet-4-5'
    );
    expect(reactPropsOf(byTestId(reloadContainer, 'step7-estimated-cost')!)?.value).toBe(24.5);
    expect(reactPropsOf(byTestId(reloadContainer, 'step7-arm-subagents-1')!)?.value).toBe(
      '/Volumes/demo_cat/cap_evals/study_config/subagents/sql'
    );
    expect(reactPropsOf(byTestId(reloadContainer, 'step7-arm-dropins-1')!)?.value).toBe(
      '/Volumes/demo_cat/cap_evals/study_config/dropins/sql'
    );
    expect(reactPropsOf(byTestId(reloadContainer, 'step7-arm-wheelhouse-2')!)?.value).toBe(
      '/Volumes/demo_cat/cap_evals/study_config/byo/s1/wheelhouse'
    );
    // Env values stay masked by default until toggled open, then hydrate losslessly
    expect(byTestId(reloadContainer, 'step7-arm-env-2')).toBeUndefined();
    await act(async () => {
      reactPropsOf(byTestId(reloadContainer, 'step7-arm-env-toggle-2')!)?.onClick?.({});
      await Promise.resolve();
    });
    expect(reactPropsOf(byTestId(reloadContainer, 'step7-arm-env-2')!)?.value).toBe('CAP_MODE=factory, LOG_LEVEL=info');
    expect(reactPropsOf(byId(reloadContainer, 'study-pair')!)?.value).toBe('0');
    reloaded.unmount();
  });
});
