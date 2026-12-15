// @vitest-environment node
import React, { act, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../../lib/test-dom';
import type { StudyMetricTemplateSpec } from '@app/shared/study-types';

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: string) => {
    const Comp = ({ children, ...props }: { children?: React.ReactNode; [k: string]: unknown }) =>
      React.createElement(tag, props, children);
    Comp.displayName = `Mock_${tag}`;
    return Comp;
  };
  return {
    Alert: mk('div'),
    AlertDescription: mk('div'),
    AlertTitle: mk('div'),
    Badge: mk('span'),
    Button: mk('button'),
    Card: mk('div'),
    CardContent: mk('div'),
    CardDescription: mk('div'),
    CardHeader: mk('div'),
    CardTitle: mk('div'),
    Label: mk('label'),
  };
});

vi.mock('lucide-react', () => ({
  Plus: () => null,
  Trash2: () => null,
}));

import { MetricCatalogBuilder } from '@/components/studio/MetricCatalogBuilder';
import { validateMetricTemplates } from '@app/server/metric-template';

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

describe('MetricCatalogBuilder (lossless Step 4 editor)', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
  });

  afterEach(() => {
    dom.cleanup();
  });

  it('losslessly edits and round-trips every StudyMetricTemplateSpec field (range, unit, cwd, timeout_sec, restore_pristine_paths, parse paths & on_parse_error) across save and reload', async () => {
    const initial: StudyMetricTemplateSpec[] = [
      {
        schema_version: 1,
        template_id: 'ratio_metric',
        name: 'pytest_pass_rate',
        description: 'Initial ratio check.',
        kind: 'gating',
        direction: 'higher_is_better',
        range: [0, 1],
        unit: 'ratio',
        gating_threshold: 0.9,
        source: 'collector',
        provenance: 'parent-process',
        command: {
          argv: ['pytest', '/tests/test_app.py', '--json-report'],
          cwd: '/workspace',
          timeout_sec: 120,
          restore_pristine_paths: ['tests'],
        },
        parse: {
          mode: 'json_path_ratio',
          passed_expr: 'summary.passed',
          total_expr: 'summary.total',
          on_parse_error: 'fail_closed',
        },
      },
      {
        schema_version: 1,
        template_id: 'regex_metric',
        name: 'warning_count',
        description: 'Regex count side metric.',
        kind: 'side',
        direction: 'lower_is_better',
        range: [0, 100],
        unit: 'warnings',
        gating_threshold: null,
        source: 'collector',
        provenance: 'in-container',
        command: {
          argv: ['ruff', 'check', '.'],
          timeout_sec: 45,
        },
        parse: {
          mode: 'regex_count',
          pattern: 'WARNING:',
          on_parse_error: 'null',
        },
      },
    ];

    let savedSnapshot: StudyMetricTemplateSpec[] | null = null;

    function Harness({ seed }: { seed: StudyMetricTemplateSpec[] }) {
      const [metrics, setMetrics] = useState<StudyMetricTemplateSpec[]>(seed);
      return (
        <MetricCatalogBuilder
          metrics={metrics}
          allowedCliExecutables={['pytest', 'ruff']}
          isStudyLocked={false}
          canEdit={true}
          busy={false}
          onChange={setMetrics}
          onSave={() => {
            savedSnapshot = JSON.parse(JSON.stringify(metrics)) as StudyMetricTemplateSpec[];
          }}
        />
      );
    }

    const container = dom.document.createElement('div');
    const mounted = mountReact(<Harness seed={initial} />, container);

    // Edit every lossless field on metric 0 (json_path_ratio), including an argv token with whitespace
    await setVal(byTestId(container, 'm-tid-0'), 'ratio_metric_v2');
    await setVal(byTestId(container, 'm-unit-0'), 'fraction');
    await setVal(byTestId(container, 'm-range-min-0'), '0.1');
    await setVal(byTestId(container, 'm-range-max-0'), '1');
    await setVal(byTestId(container, 'm-timeout-0'), '180');
    await setVal(byTestId(container, 'm-cwd-0'), '/workspace/app');
    await setVal(byTestId(container, 'm-argv-token-0-1'), '/tests/sql migration/test_app.py');
    await setVal(byTestId(container, 'm-restore-paths-0'), 'tests, fixtures');
    await setVal(byTestId(container, 'm-parse-passed-0'), 'report.ok');
    await setVal(byTestId(container, 'm-parse-total-0'), 'report.all');

    // Edit regex_count pattern + switch metric 1 to json_path_number with value_expr and on_parse_error='null'
    await setVal(byTestId(container, 'm-parse-pattern-1'), '');
    await setVal(byId(container, 'm-parse-regex_metric'), 'json_path_number');
    await setVal(byTestId(container, 'm-parse-value-1'), 'stats.duration_sec');
    await setVal(byTestId(container, 'm-parse-err-1'), 'null');

    // Save
    const saveBtn = byTestId(container, 'save-metrics-btn');
    expect(saveBtn).toBeTruthy();
    expect(reactPropsOf(saveBtn!)?.disabled).toBe(false);
    await act(async () => {
      reactPropsOf(saveBtn!)?.onClick?.({});
      await Promise.resolve();
    });

    expect(validateMetricTemplates(savedSnapshot).ok).toBe(true);
    expect(savedSnapshot).toEqual([
      {
        schema_version: 1,
        template_id: 'ratio_metric_v2',
        name: 'pytest_pass_rate',
        description: 'Initial ratio check.',
        kind: 'gating',
        direction: 'higher_is_better',
        range: [0.1, 1],
        unit: 'fraction',
        gating_threshold: 0.9,
        source: 'collector',
        provenance: 'parent-process',
        command: {
          argv: ['pytest', '/tests/sql migration/test_app.py', '--json-report'],
          cwd: '/workspace/app',
          timeout_sec: 180,
          restore_pristine_paths: ['tests', 'fixtures'],
        },
        parse: {
          mode: 'json_path_ratio',
          passed_expr: 'report.ok',
          total_expr: 'report.all',
          on_parse_error: 'fail_closed',
        },
      },
      {
        schema_version: 1,
        template_id: 'regex_metric',
        name: 'warning_count',
        description: 'Regex count side metric.',
        kind: 'side',
        direction: 'lower_is_better',
        range: [0, 100],
        unit: 'warnings',
        gating_threshold: null,
        source: 'collector',
        provenance: 'in-container',
        command: {
          argv: ['ruff', 'check', '.'],
          timeout_sec: 45,
        },
        parse: {
          mode: 'json_path_number',
          value_expr: 'stats.duration_sec',
          on_parse_error: 'null',
        },
      },
    ]);
    await setVal(byId(container, 'm-src-ratio_metric_v2'), 'tests');
    expect(byTestId(container, 'm-argv-token-0-1')).toBeUndefined();
    act(() => reactPropsOf(byTestId(container, 'save-metrics-btn')!)?.onClick?.({}));
    const tests = validateMetricTemplates(savedSnapshot);
    expect(tests.ok).toBe(true);
    if (tests.ok) {
      const first = tests.value[0];
      expect(first.source).toBe('tests');
      for (const key of ['provenance', 'command', 'parse', 'gating_threshold']) expect(first).not.toHaveProperty(key);
    }
    await setVal(byId(container, 'm-src-ratio_metric_v2'), 'collector');
    act(() => reactPropsOf(byTestId(container, 'save-metrics-btn')!)?.onClick?.({}));
    expect(validateMetricTemplates(savedSnapshot).ok).toBe(true);
    mounted.unmount();

    // Reload from saved snapshot and verify every input hydrates identically with zero field loss
    const reloadContainer = dom.document.createElement('div');
    const reloaded = mountReact(<Harness seed={savedSnapshot!} />, reloadContainer);
    expect(reactPropsOf(byTestId(reloadContainer, 'm-tid-0')!)?.value).toBe('ratio_metric_v2');
    expect(reactPropsOf(byTestId(reloadContainer, 'm-unit-0')!)?.value).toBe('fraction');
    expect(reactPropsOf(byTestId(reloadContainer, 'm-range-min-0')!)?.value).toBe(0.1);
    expect(reactPropsOf(byTestId(reloadContainer, 'm-range-max-0')!)?.value).toBe(1);
    expect(reactPropsOf(byTestId(reloadContainer, 'm-timeout-0')!)?.value).toBe(180);
    expect(reactPropsOf(byTestId(reloadContainer, 'm-cwd-0')!)?.value).toBe('/workspace/app');
    expect(reactPropsOf(byTestId(reloadContainer, 'm-argv-token-0-1')!)?.value).toBe(
      '/tests/sql migration/test_app.py'
    );
    expect(reactPropsOf(byTestId(reloadContainer, 'm-restore-paths-0')!)?.value).toBe('tests, fixtures');
    expect(reactPropsOf(byTestId(reloadContainer, 'm-parse-passed-0')!)?.value).toBe('report.ok');
    expect(reactPropsOf(byTestId(reloadContainer, 'm-parse-total-0')!)?.value).toBe('report.all');
    expect(reactPropsOf(byTestId(reloadContainer, 'm-parse-value-1')!)?.value).toBe('stats.duration_sec');
    expect(reactPropsOf(byTestId(reloadContainer, 'm-parse-err-1')!)?.value).toBe('null');
    reloaded.unmount();
  });
});
