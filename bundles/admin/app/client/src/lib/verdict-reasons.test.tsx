import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  AlertDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Badge: ({
    children,
    className,
    title,
    ...rest
  }: {
    children?: ReactNode;
    className?: string;
    title?: string;
    [k: string]: unknown;
  }) => (
    <span className={className} title={title} {...rest}>
      {children}
    </span>
  ),
  Button: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
  Card: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Empty: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Popover: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Skeleton: () => <div />,
}));

import { StatusBadge } from '@/components/ui';
import { gateVerdict, isNonVerdictRung, verdictTone } from '@/lib/format';
import {
  describeIncompleteKind,
  GATE_INCOMPLETE_KINDS,
  isSharedMeasurementReasonKind,
  resolveIncompleteReason,
} from '@/lib/verdict-reasons';

describe('§8.3 verdicts, neutral chip, and per-kind Incomplete next steps', () => {
  it('syncs 100% with every card["incomplete_kinds"] literal in evals/harbor/gate.py', () => {
    const gatePyPath = resolve(__dirname, '../../../../../../evals/harbor/gate.py');
    const src = readFileSync(gatePyPath, 'utf8');
    const marker = 'card["incomplete_kinds"] = (';
    const startIdx = src.indexOf(marker);
    expect(startIdx).toBeGreaterThan(-1);
    const block = src.slice(startIdx + marker.length, src.indexOf('\n        extra =', startIdx));
    const pyKinds = Array.from(block.matchAll(/\["([a-z0-9_]+)"\]/g), (m) => m[1]);
    expect(pyKinds.length).toBeGreaterThanOrEqual(10);

    // Every single gate.py incomplete_kinds entry must exist in GATE_INCOMPLETE_KINDS and produce a non-empty plain next step.
    for (const pyKind of pyKinds) {
      expect(GATE_INCOMPLETE_KINDS).toContain(pyKind);
      const described = describeIncompleteKind(pyKind as (typeof GATE_INCOMPLETE_KINDS)[number]);
      expect(described.sentence.trim().length).toBeGreaterThan(10);
      expect(described.nextStep.trim().length).toBeGreaterThan(10);
      // Owner 09:04Z rule: never say "Re-judge" before item (2) ships; say "re-run the gate" where applicable.
      expect(described.nextStep).not.toMatch(/\bRe-judge\b/);
    }
    expect(new Set(GATE_INCOMPLETE_KINDS)).toEqual(new Set(pyKinds));
  });

  it('gives Incomplete, No baseline, Running, and Not tested neutral tone with isVerdict=false (never amber)', () => {
    expect(verdictTone('incomplete')).toBe('neutral');
    expect(verdictTone('no_baseline')).toBe('neutral');
    expect(verdictTone('not_tested')).toBe('neutral');
    expect(verdictTone('running')).toBe('neutral');
    expect(verdictTone('inconclusive')).toBe('warn');
    expect(verdictTone('no_breakage')).toBe('warn');
    expect(verdictTone('safe')).toBe('good');
    expect(verdictTone('better')).toBe('good');
    expect(verdictTone('worse')).toBe('bad');
    expect(verdictTone('broken')).toBe('bad');

    expect(isNonVerdictRung('incomplete')).toBe(true);
    expect(isNonVerdictRung('no_baseline')).toBe(true);
    expect(isNonVerdictRung('running')).toBe(true);
    expect(isNonVerdictRung('waiting')).toBe(true);
    expect(isNonVerdictRung('not_tested')).toBe(true);
    expect(isNonVerdictRung('inconclusive')).toBe(false);
    expect(isNonVerdictRung('better')).toBe(false);

    for (const kind of GATE_INCOMPLETE_KINDS) {
      const v = gateVerdict({
        verdict: kind === 'no_baseline' ? 'no_baseline' : 'incomplete',
        card_verdict: 'incomplete',
        card_incomplete_kinds: kind,
      });
      expect(v.tone).toBe('neutral');
      expect(v.isVerdict).toBe(false);
    }
  });

  it('StatusBadge renders clock icon for non-verdict states and semantic icons for verdict tones', () => {
    const incHtml = renderToStaticMarkup(
      <StatusBadge tone="neutral" icon="clock">
        Incomplete
      </StatusBadge>
    );
    expect(incHtml).toContain('data-tone="neutral"');
    expect(incHtml).toContain('data-testid="status-badge-clock"');
    expect(incHtml).toContain('bg-muted');
    expect(incHtml).not.toContain('bg-warning');

    const betterHtml = renderToStaticMarkup(<StatusBadge tone="good">Better</StatusBadge>);
    expect(betterHtml).toContain('data-testid="status-badge-icon-good"');
    expect(betterHtml).toContain('bg-success-subtle');

    const inconcHtml = renderToStaticMarkup(<StatusBadge tone="warn">Inconclusive</StatusBadge>);
    expect(inconcHtml).toContain('data-testid="status-badge-icon-warn"');
    expect(inconcHtml).toContain('bg-warning-subtle');

    const worseHtml = renderToStaticMarkup(<StatusBadge tone="bad">Worse</StatusBadge>);
    expect(worseHtml).toContain('data-testid="status-badge-icon-bad"');
    expect(worseHtml).toContain('bg-destructive-subtle');
  });

  it('produces exact plain next steps for core Incomplete causes with real counts and "re-run the gate"', () => {
    const awaiting = resolveIncompleteReason({
      rung: 'incomplete',
      card_incomplete_kinds: 'awaiting_integrity_review',
      card_review_provenance: 'human=1,rule=0,expired=0,pending=4',
    });
    expect(awaiting?.kind).toBe('awaiting_integrity_review');
    expect(awaiting?.nextStep).toBe('4 review items are unanswered. Answer them, then re-run the gate.');
    expect(awaiting?.action).toEqual({ kind: 'review_queue', label: 'Review 4 trials' });
    expect(awaiting?.scope).toBe('arm');

    const expired = resolveIncompleteReason({
      rung: 'incomplete',
      card_incomplete_kinds: 'expired_integrity_review',
    });
    expect(expired?.kind).toBe('expired_integrity_review');
    expect(expired?.nextStep).toBe('Review expired. Answer it, then re-run the gate.');

    const baseInc = resolveIncompleteReason({
      rung: 'incomplete',
      card_incomplete_kinds: 'baseline_incomplete',
      reasons: ['incomplete: named baseline job-1001 was awaiting integrity review (2 trials)'],
    });
    expect(baseInc?.kind).toBe('baseline_incomplete');
    expect(baseInc?.nextStep).toBe(
      "The baseline can't be used: it has trials awaiting integrity review. Resolve it, or measure against another baseline."
    );
    expect(baseInc?.scope).toBe('measurement');

    const noBase = resolveIncompleteReason({
      rung: 'no_baseline',
      verdict: 'no_baseline',
    });
    expect(noBase?.kind).toBe('no_baseline');
    expect(noBase?.nextStep).toBe('Promote a clean run as the baseline.');
    expect(noBase?.scope).toBe('measurement');

    const trialGap = resolveIncompleteReason({
      rung: 'incomplete',
      card_incomplete_kinds: 'trial_gap',
      reasons: ['incomplete: only 13 of 50 planned trials are valid'],
    });
    expect(trialGap?.kind).toBe('trial_gap');
    expect(trialGap?.nextStep).toBe('Too few valid trials (13 of 50 valid). Run the measurement again.');

    const earlyStop = resolveIncompleteReason({
      rung: 'incomplete',
      card_incomplete_kinds: 'trial_gap,early_stop_fallback_exhaustion',
    });
    expect(earlyStop?.kind).toBe('early_stop_fallback_exhaustion');
    expect(earlyStop?.sentence).toContain('More than 20% of the planned trials fell back to another model');
    expect(earlyStop?.nextStep).toContain('Investigate the fallback');
    expect(earlyStop?.nextStep).not.toMatch(/\bRe-judge\b/);
    expect(earlyStop?.scope).toBe('arm');
    expect(earlyStop?.extraCount).toBe(1);

    const noTraj = resolveIncompleteReason({
      rung: 'incomplete',
      card_incomplete_kinds: 'no_trajectory',
    });
    expect(noTraj?.kind).toBe('no_trajectory');
    expect(noTraj?.sentence).toContain('left no trajectory');
    expect(noTraj?.nextStep).toContain('Investigate the agent runner');
    expect(noTraj?.nextStep).not.toMatch(/\bRe-judge\b/);
    expect(noTraj?.scope).toBe('arm');
  });

  it('tracks priority order and extraCount for multi-reason Incomplete runs, and returns null for actual verdicts', () => {
    const multi = resolveIncompleteReason({
      rung: 'incomplete',
      card_incomplete_kinds: 'trial_gap,awaiting_integrity_review,baseline_incomplete',
    });
    expect(multi?.kind).toBe('awaiting_integrity_review');
    expect(multi?.allKinds).toEqual(['awaiting_integrity_review', 'baseline_incomplete', 'trial_gap']);
    expect(multi?.extraCount).toBe(2);

    expect(isSharedMeasurementReasonKind('baseline_incomplete')).toBe(true);
    expect(isSharedMeasurementReasonKind('no_baseline')).toBe(true);
    expect(isSharedMeasurementReasonKind('insufficient_tasks')).toBe(true);
    expect(isSharedMeasurementReasonKind('awaiting_integrity_review')).toBe(false);

    expect(resolveIncompleteReason({ rung: 'better', verdict: 'improvement' })).toBeNull();
    expect(resolveIncompleteReason({ rung: 'inconclusive', verdict: 'no_detectable_change' })).toBeNull();
    expect(resolveIncompleteReason({ rung: 'broken', verdict: 'regression' })).toBeNull();
  });
});
