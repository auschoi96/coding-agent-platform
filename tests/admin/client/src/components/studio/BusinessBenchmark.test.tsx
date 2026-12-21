import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { BusinessBenchmark } from '@/components/studio/BusinessBenchmark';
import type { StudySpecRevision } from '@app/shared/study-types';
import { installTestDom, mountReact } from '../../lib/test-dom';

const check = {
  estimand: 'fixed_suite',
  pre_registered_claim: 'baseline',
  ground_truth_source: 'independent_test_suite',
  ground_truth_ref: 'fixture',
  sequence_order: 1,
} as const;
const metric = {
  schema_version: 1 as const,
  template_id: 'test',
  range: [0, 1] as [number, number],
  unit: null,
  source: 'tests' as const,
};
const study: Pick<StudySpecRevision, 'value_card' | 'metrics' | 'claims_matrix'> = {
  value_card: {
    claims: [
      {
        ...check,
        claim_id: 'accuracy',
        claim_text: 'Reconcile the return gap',
        ground_truth_ref: 'Recompute using beginning weights',
        falsifier_rule: 'Incorrect sign',
      },
      { ...check, claim_id: 'unmapped', claim_text: 'Report currency differences', falsifier_rule: 'Missing currency' },
    ],
  },
  claims_matrix: {
    suite_name: 'fund-reports',
    rows: [
      {
        claim_id: 'accuracy',
        claims_covered: ['accuracy'],
        origin: 'uploaded',
        task_slug: 'weights-only',
        prompt_goal: 'Attribute the gap.',
        work_type: 'allocation',
        gating_reward_rule: 'Within one basis point',
        required_metrics: ['gap', 'weights'],
        report_only_metrics: ['elapsed'],
      },
      {
        claim_id: 'accuracy',
        claims_covered: ['accuracy'],
        origin: 'uploaded',
        task_slug: 'headlines-only',
        prompt_goal: 'Avoid an invented cause.',
        work_type: 'evidence',
        gating_reward_rule: 'No invented drivers',
        required_metrics: ['gap'],
        report_only_metrics: [],
      },
      {
        claim_id: 'accuracy',
        claims_covered: ['accuracy'],
        origin: 'uploaded',
        task_slug: 'legacy',
        prompt_goal: 'Reconcile all rows.',
        work_type: 'legacy',
        gating_reward_rule: 'Matches the reference',
        report_only_metrics: [],
      },
    ],
  },
  metrics: [
    {
      ...metric,
      name: 'gap',
      kind: 'gating',
      description: 'Difference in points',
      direction: 'lower_is_better',
      gating_threshold: 0,
      unit: 'bp',
    },
    {
      ...metric,
      name: 'weights',
      kind: 'gating',
      description: 'Attribution',
      direction: 'higher_is_better',
      gating_threshold: 1,
    },
    {
      ...metric,
      name: 'elapsed',
      kind: 'continuous',
      description: 'Duration',
      unit: 'seconds',
      direction: 'lower_is_better',
    },
    { ...metric, name: 'notes', kind: 'side', description: 'Review notes', direction: 'higher_is_better' },
  ],
};

it('links the customer’s metric to exactly its cases, including legacy rules and a genuine zero threshold', () => {
  const dom = installTestDom();
  const app = mountReact(<BusinessBenchmark study={study} compact={false} />, dom.container);
  function select(text: string) {
    const find = (root: typeof dom.container): typeof dom.container | undefined => {
      if (root.tagName === 'BUTTON' && root.textContent?.startsWith(text)) return root;
      for (const child of root.childNodes) {
        if (child.nodeType !== 1) continue;
        const hit = find(child as typeof dom.container);
        if (hit) return hit;
      }
      return undefined;
    };
    const button = find(dom.container)!;
    const key = Object.keys(button).find((k) => k.startsWith('__reactProps$'))!;
    const props = Reflect.get(button, key) as { onClick: () => void };
    act(() => props.onClick());
  }
  try {
    const content = () => dom.container.textContent;
    expect(content()).toContain('3 cases · 2 required · 2 report only');
    expect(content()).not.toMatch(/lookup case|control case|frozen reference/i);
    expect(content()).toContain('At most 0 bp');
    expect(content()).toContain('Report only · Lower is better · seconds');
    expect(content()).toContain('Criteria without a planned case');
    expect(content()).toContain('Missing currency');
    select('weights');
    expect(content()).toContain('2 of 3 cases for weights');
    expect(content()).toContain('legacy');
    expect(content()).not.toContain('headlines-only');
    select('elapsed');
    expect(content()).toContain('1 of 3 cases for elapsed');
    expect(content()).toContain('weights-only');
    expect(content()).toContain('Recompute using beginning weights');
    expect(content()).not.toContain('legacy');
    select('notes');
    expect(content()).toContain('No planned cases include this metric');
    select('Show all cases');
    expect(content()).toContain('headlines-only');
  } finally {
    app.unmount();
    dom.cleanup();
  }
});

it('counts lookups in the compact summary and keeps each reference with its case', () => {
  const [weights, headlines, legacy] = study.claims_matrix!.rows;
  const lookup = {
    metric: 'weights',
    source: 'Attribution guide <v2>\u2066',
    rule: 'Use opening weights.',
    alternative: 'Use closing weights.',
  };
  const rows = [
    { ...weights, lookup },
    {
      ...headlines,
      lookup: { metric: 'gap', source: 'Reporting guide', rule: 'Use points.', alternative: 'Use percent.' },
    },
    legacy,
  ];
  const html = renderToStaticMarkup(<BusinessBenchmark study={{ ...study, claims_matrix: { rows } }} compact />);
  const [wrapper, summary, first, second, control] = html.split('<summary');
  expect(wrapper).not.toContain('open=');
  expect(summary.split('</summary>')[0]).toContain('2 lookup cases · 1 control');
  expect(summary).toMatch(/frozen reference offline.*authorized tool access/);
  expect(first).toMatch(
    /weights-only.*Lookup case.*Required metric.*weights.*Attribution guide &lt;v2&gt;&lt;U\+2066&gt;/
  );
  expect(first).toMatch(/Use opening weights.*Use closing weights/);
  expect(first).not.toMatch(/Reporting guide|<v2>|\u2066/);
  expect(second).toMatch(/headlines-only.*Lookup case.*Required metric.*gap.*Reporting guide/);
  expect(control).toMatch(/legacy.*Control case.*Required · gap, weights/);
  expect(html.match(/Proposed source/g)).toHaveLength(2);
});
