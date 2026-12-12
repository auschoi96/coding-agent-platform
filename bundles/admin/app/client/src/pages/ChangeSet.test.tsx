import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangeDetail, ChangeSetFilesResponse } from '@/lib/types';

const FULL_APPLIED_DIGEST = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const FULL_BASE_DIGEST = '1111111122222222333333334444444455555555666666667777777788888888';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button') => {
    function MockUi({
      children,
      disabled,
      onClick,
      variant,
      title,
      'aria-describedby': ariaDescribedBy,
    }: {
      children?: ReactNode;
      disabled?: boolean;
      onClick?: () => void;
      variant?: string;
      title?: string;
      'aria-describedby'?: string;
      [k: string]: unknown;
    }) {
      if (tag === 'button')
        return (
          <button
            type="button"
            disabled={Boolean(disabled)}
            onClick={onClick}
            data-variant={variant}
            title={title}
            aria-describedby={ariaDescribedBy}
          >
            {children}
          </button>
        );
      if (tag === 'span') return <span>{children}</span>;
      return <div>{children}</div>;
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardFooter: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Skeleton: passthrough('div'),
  };
});

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

const jsonState = new Map<
  string,
  { data: unknown; loading: boolean; error: string | null; nextAction: string | null }
>();
const fetchedPaths: string[] = [];

vi.mock('@/lib/kit', () => ({
  useJson: (path: string) => {
    fetchedPaths.push(path);
    return jsonState.get(path) ?? { data: null, loading: true, error: null, nextAction: null };
  },
}));

import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { installTestDom, mountReact } from '@/lib/test-dom';

/** Flush React commits + passive effects until `check()` returns a truthy value without throwing. */
async function waitFor<T>(
  check: () => T | null | undefined | false,
  label = 'condition',
  timeoutMs = 2000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  for (;;) {
    try {
      const value = check();
      if (value !== false && value !== null && value !== undefined) return value;
      lastErr = undefined;
    } catch (err) {
      lastErr = err;
    }
    if (Date.now() >= deadline) {
      if (lastErr instanceof Error) throw lastErr;
      throw new Error(`Timed out waiting for ${label}`);
    }
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
}
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';
import { extractEvalRunIdFromNote } from '@/lib/changes';
import { coerceAnalyticsRows } from '@/lib/query-coercion';
import { combineGroupVerdicts, extractMeasurementGroups } from '../../../shared/measurement-group';
import { ChangeSetPage, MAX_FILE_DISPLAY_LINES, detectInvisibleUnicode, renderWithVisibleUnicode } from './ChangeSet';

const SAMPLE_SHA = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
const ANCHOR = 'a'.repeat(64);
const BASE_IN = 'b'.repeat(64);
const TREE_IN = 'c'.repeat(64);

const BASE_DETAIL: ChangeDetail = {
  user: 'approver@example.invalid',
  change: {
    id: 'chg-skill-1',
    base: { release: ANCHOR, inputs: BASE_IN },
    tree: { release: ANCHOR, inputs: TREE_IN },
    note: 'Add incident triage skill',
    upgrade: false,
    status: 'planned',
    detail: 'planned by run 101',
  },
  plan: {
    run: 101,
    url: 'https://example.invalid/jobs/1/runs/101',
    state: 'TERMINATED',
    result: 'SUCCESS',
    endedAt: Date.now() - 60_000,
    approveBy: Date.now() + 3600_000,
    envelopeSha: 'f'.repeat(64),
    flags: [
      `add skills/triage/v1/triage/SKILL.md [skill changed: developers' agents run it once it's published] [file skills/triage/v1/triage/SKILL.md: 118 bytes, sha256=${SAMPLE_SHA}] [full verbatim text is shown in 'Files in this change set' on the approval page]`,
    ],
    stages: {
      evals: { counts: { update: 1 }, deletes_and_replaces: [], access: [] },
    },
    envelopeStages: {
      evals: ['update resources.jobs.cap_evals_regression'],
    },
    approvers: ['approver@example.invalid', 'peer@example.invalid'],
    approversProblem: null,
    problem: null,
  },
  approvals: [],
  record: {
    release: ANCHOR,
    status: 'finished',
    inputsDigest: BASE_IN,
    appliedChange: null,
    appliedAt: null,
  },
  jobRelease: ANCHOR,
  active: [],
  can: { plan: null, approve: null, apply: 'approve the latest plan first' },
};

function renderPage(changeId = 'chg-skill-1'): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={[`/change-sets/${changeId}`]}>
      <Routes>
        <Route path="/change-sets/:id" element={<ChangeSetPage />} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  jsonState.clear();
  fetchedPaths.length = 0;
});

describe('ChangeSetPage — Finding 0 verbatim files panel & updated copy', () => {
  it('renders verbatim file content as escaped text inside <pre> (never raw HTML or live markdown links) with exact byte sizes', () => {
    const hostileSkillContent =
      '---\nname: triage\n---\n<script>window.__pwned = true;</script>\n<img src=x onerror=alert(1)>\n[Click me](javascript:alert(2))\n';

    const filesPayload: ChangeSetFilesResponse = {
      changeId: 'chg-skill-1',
      totalBytes: 122,
      truncatedFileList: false,
      files: [
        {
          path: 'skills/triage/v1/triage/SKILL.md',
          op: 'add',
          mode: '100644',
          sizeBytes: 122,
          sha256: SAMPLE_SHA,
          verified: true,
          integrityMismatch: false,
          binary: false,
          truncated: false,
          refusedReason: null,
          content: hostileSkillContent,
        },
        {
          path: 'evals/harbor/envs/prod/accepted.yaml',
          op: 'delete',
          mode: null,
          sizeBytes: null,
          sha256: null,
          verified: true,
          integrityMismatch: false,
          binary: false,
          truncated: false,
          refusedReason: null,
          content: null,
        },
      ],
    };

    jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
      data: BASE_DETAIL,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-skill-1/files', {
      data: filesPayload,
      loading: false,
      error: null,
      nextAction: null,
    });

    const html = renderPage('chg-skill-1');

    // Fetches exact OBO files route
    expect(fetchedPaths).toContain('/api/cc/changes/chg-skill-1/files');

    // Updated line-318 source copy (no stale "(keys, never values)")
    expect(html).not.toContain('(keys, never values)');
    expect(html).toContain('changed settings named; secret values redacted; full file text below');

    // Panel title, path, op, exact byte size, and short verified sha256 badge
    expect(html).toContain('Files in this change set');
    expect(html).toContain('skills/triage/v1/triage/SKILL.md');
    expect(html).toContain('122 bytes');
    expect(html).toContain('sha256 112233445566 verified');

    // Escaped verbatim text in <pre>, ZERO live <script>, <img onerror>, or javascript: href!
    expect(html).toContain('<pre');
    expect(html).toContain('&lt;script&gt;window.__pwned = true;&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toMatch(/href=["']javascript:/i);
  });

  it('displays explicit refusal banners for SHA-256 mismatch, binary files, and oversized files, withholding tampered content', () => {
    const filesPayload: ChangeSetFilesResponse = {
      changeId: 'chg-skill-1',
      totalBytes: 0,
      truncatedFileList: false,
      files: [
        {
          path: 'skills/triage/v1/triage/SKILL.md',
          op: 'modify',
          mode: '100644',
          sizeBytes: 48,
          sha256: SAMPLE_SHA,
          verified: false,
          integrityMismatch: true,
          binary: false,
          truncated: false,
          refusedReason: 'SHA-256 mismatch against change.json: refusing to display tampered file.',
          // Even if a buggy caller populated content on an unverified entry, UI must refuse to render it
          content: 'TAMPERED_SECRET_CONTENT_DO_NOT_SHOW',
        },
        {
          path: 'evals/harbor/tasks/acme/fix-1/fixture.bin',
          op: 'add',
          mode: '100644',
          sizeBytes: 512,
          sha256: SAMPLE_SHA,
          verified: true,
          integrityMismatch: false,
          binary: true,
          truncated: false,
          refusedReason: 'Binary file refused (contains NUL byte).',
          content: null,
        },
        {
          path: 'evals/harbor/tasks/acme/fix-1/huge.txt',
          op: 'add',
          mode: '100755',
          sizeBytes: 65537,
          sha256: SAMPLE_SHA,
          verified: true,
          integrityMismatch: false,
          binary: false,
          truncated: true,
          refusedReason: 'File exceeds the 64 KiB (65536 bytes) per-file display limit.',
          content: null,
        },
      ],
    };

    jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
      data: BASE_DETAIL,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-skill-1/files', {
      data: filesPayload,
      loading: false,
      error: null,
      nextAction: null,
    });

    const html = renderPage('chg-skill-1');
    expect(html).toContain('SHA-256 mismatch');
    expect(html).toContain('Integrity mismatch — refusing to display tampered file.');
    expect(html).not.toContain('TAMPERED_SECRET_CONTENT_DO_NOT_SHOW');

    expect(html).toContain('Binary file refused: Binary file refused (contains NUL byte).');
    expect(html).toContain('512 bytes');

    expect(html).toContain('Size limit reached: File exceeds the 64 KiB (65536 bytes) per-file display limit.');
    expect(html).toContain('65537 bytes');
    expect(html).toContain('executable 100755');
  });

  it('displays the red remote-drift banner ("This undoes a change made outside the kit") with live vs repo values and envelope explanation', () => {
    const driftDetail: ChangeDetail = {
      ...BASE_DETAIL,
      plan: {
        ...BASE_DETAIL.plan!,
        flags: ['upgrade only: no input changes'],
        remoteDrift: [
          "This undoes a change made outside the kit: core resources.model_services.coding_default field config.routing.destinations(0).pay_per_token_config.model (live: models/system.ai.databricks-claude-opus-5-5 -> repo: models/system.ai.databricks-claude-sonnet-5-5). If an earlier approved apply stopped with 'beyond the approved envelope', a live change outside the kit added this update.",
        ],
        stages: {
          core: {
            counts: { update: 1 },
            deletes_and_replaces: [],
            access: ['update resources.model_services.coding_default'],
          },
        },
        envelopeStages: {
          core: ['update resources.model_services.coding_default'],
        },
      },
    };

    jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
      data: driftDetail,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-skill-1/files', {
      data: { changeId: 'chg-skill-1', totalBytes: 0, truncatedFileList: false, files: [] },
      loading: false,
      error: null,
      nextAction: null,
    });

    const html = renderPage('chg-skill-1');
    expect(html).toContain('This undoes a change made outside the kit (1)');
    expect(html).toContain('models/system.ai.databricks-claude-opus-5-5');
    expect(html).toContain('models/system.ai.databricks-claude-sonnet-5-5');
    expect(html).toContain('beyond the approved envelope');
    expect(html).not.toContain('This plan lists no developer-facing changes');
  });

  it('renders every Cf, Co, and Tag character visibly as red <U+XXXX> badges with an explicit warning banner', () => {
    const sneakyContent = 'Allowed می\u200cخواهم and hidden \u202eBIDI \u200bZWSP \u{E0041}TAG \ue000PUA \u{F0000}SUPP';
    const sneakyFiles: ChangeSetFilesResponse = {
      changeId: 'chg-skill-1',
      totalBytes: Buffer.byteLength(sneakyContent, 'utf8'),
      truncatedFileList: false,
      files: [
        {
          path: 'skills/sneaky/v1/sneaky/SKILL.md',
          op: 'add',
          mode: '100644',
          sizeBytes: Buffer.byteLength(sneakyContent, 'utf8'),
          sha256: 'e'.repeat(64),
          verified: true,
          integrityMismatch: false,
          binary: false,
          truncated: false,
          refusedReason: null,
          content: sneakyContent,
          invisibleChars: ['U+200C', 'U+202E', 'U+200B', 'U+E0041', 'U+E000', 'U+F0000'],
        },
      ],
    };

    jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
      data: BASE_DETAIL,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-skill-1/files', {
      data: sneakyFiles,
      loading: false,
      error: null,
      nextAction: null,
    });

    const html = renderPage('chg-skill-1');
    expect(html).toContain('invisible Unicode (U+200C, U+202E, U+200B, U+E0041, U+E000, U+F0000)');
    expect(html).toContain('Invisible, format, tag, or private-use Unicode detected');
    expect(html).toContain('&lt;U+200C&gt;');
    expect(html).toContain('&lt;U+202E&gt;');
    expect(html).toContain('&lt;U+200B&gt;');
    expect(html).toContain('&lt;U+E0041&gt;');
    expect(html).toContain('&lt;U+E000&gt;');
    expect(html).toContain('&lt;U+F0000&gt;');
    expect(html).toContain('data-invisible-unicode="U+202E"');
    expect(html).not.toContain('\u202e');
    expect(html).not.toContain('\u200b');
    expect(html).not.toContain('\u{E0041}');
  });

  it('fresh install, no data: renders clean empty states when no plan run, no approvals, and no files exist yet', () => {
    const freshDetail: ChangeDetail = {
      user: 'approver@example.com',
      change: {
        id: 'chg-fresh-1',
        base: { release: 'a'.repeat(64), inputs: 'b'.repeat(64) },
        tree: { release: 'c'.repeat(64), inputs: 'b'.repeat(64) },
        note: '',
        upgrade: true,
        status: 'drafted',
        detail: 'Drafted on a fresh install; not planned yet.',
      },
      plan: null,
      approvals: [],
      record: {
        release: 'a'.repeat(64),
        status: 'finished',
        inputsDigest: null,
        appliedChange: null,
        appliedAt: null,
      },
      jobRelease: 'a'.repeat(64),
      active: [],
      can: { plan: null, approve: 'not planned yet', apply: 'not approved yet' },
    };

    jsonState.set('/api/cc/change-sets/chg-fresh-1?n=0', {
      data: freshDetail,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-fresh-1/files', {
      data: { changeId: 'chg-fresh-1', totalBytes: 0, truncatedFileList: false, files: [] },
      loading: false,
      error: null,
      nextAction: null,
    });

    const html = renderPage('chg-fresh-1');
    expect(html).toContain('Plan it to see what it changes.');
    expect(html).toContain('No input files in this change set (release upgrade only).');
    expect(html).toContain('no plan run yet');
  });

  it('matches the shared display-escape fixture in detectInvisibleUnicode and renderWithVisibleUnicode', () => {
    const fixturePath = resolve(__dirname, '../../../../../../evals/harbor/tests/fixtures/display-escape-cases.json');
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
      multiline_cases: Array<{ name: string; input: string; expected_codes: string[]; expected_escaped: string }>;
    };
    for (const c of fixture.multiline_cases) {
      expect(detectInvisibleUnicode(c.input), c.name).toEqual(c.expected_codes);
      const rendered = renderToStaticMarkup(<pre>{renderWithVisibleUnicode(c.input)}</pre>);
      const renderedText = rendered
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
      expect(renderedText, `${c.name} rendered text`).toBe(c.expected_escaped);
      for (const code of c.expected_codes) {
        expect(rendered, `${c.name} badge ${code}`).toContain(`data-invisible-unicode="${code}"`);
      }
      if (c.expected_codes.length === 0) {
        expect(rendered).not.toContain('data-invisible-unicode');
      }
    }
    // Union predicate: Files card escapes U+0890, U+13439, lone U+FE0F, and line/paragraph separators U+2028/U+2029,
    // while preserving Decision 5 visible spaces (U+00A0, U+3000, U+2800).
    expect(detectInvisibleUnicode('a\u0890b\u{13439}c\ufe0fd\u2028e\u2029f')).toEqual([
      'U+0890',
      'U+13439',
      'U+FE0F',
      'U+2028',
      'U+2029',
    ]);
    expect(detectInvisibleUnicode('keep\u00a0\u3000\u2800spaces')).toEqual([]);
  });

  it('caps rendered file lines at MAX_FILE_DISPLAY_LINES and shows +N more lines indicator', () => {
    const totalLines = MAX_FILE_DISPLAY_LINES + 25;
    const longContent = Array.from({ length: totalLines }, (_, i) => `line-${i + 1}`).join('\n');
    jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
      data: BASE_DETAIL,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-skill-1/files', {
      data: {
        changeId: 'chg-skill-1',
        totalBytes: longContent.length,
        truncatedFileList: false,
        files: [
          {
            path: 'skills/long/v1/long/SKILL.md',
            op: 'add',
            mode: '100644',
            sizeBytes: longContent.length,
            sha256: SAMPLE_SHA,
            verified: true,
            integrityMismatch: false,
            binary: false,
            truncated: false,
            refusedReason: null,
            content: longContent,
          },
        ],
      } satisfies ChangeSetFilesResponse,
      loading: false,
      error: null,
      nextAction: null,
    });

    const html = renderPage('chg-skill-1');
    expect(html).toContain(`line-${MAX_FILE_DISPLAY_LINES}`);
    expect(html).not.toContain(`line-${totalLines}`);
    expect(html).toContain('+25 more lines');
  });
});

describe('ChangeSetPage full applied inputs digest', () => {
  it('renders full 64-hex applied inputs digest and Copy full digest button', () => {
    jsonState.set('/api/cc/change-sets/chg-01?n=0', {
      data: {
        user: 'alice@example.com',
        jobRelease: 'f'.repeat(64),
        active: [],
        can: { plan: 'already applied', approve: 'already applied', apply: 'already applied' },
        record: {
          release: 'f'.repeat(64),
          inputsDigest: FULL_APPLIED_DIGEST,
          status: 'ok',
          appliedChange: 'chg-01',
          appliedAt: '2026-12-01T00:00:00Z',
        },
        change: {
          id: 'chg-01',
          status: 'applied',
          upgrade: false,
          detail: 'Applied',
          note: 'Add skill v1',
          base: { release: 'f'.repeat(64), inputs: FULL_BASE_DIGEST },
          tree: { release: 'f'.repeat(64), inputs: FULL_APPLIED_DIGEST },
        },
        plan: {
          run: 42,
          url: null,
          state: 'TERMINATED',
          result: 'SUCCESS',
          endedAt: 1700000000000,
          approveBy: null,
          envelopeSha: 'e'.repeat(64),
          flags: ['skills changed'],
          stages: {},
          approvers: ['alice@example.com'],
          approversProblem: null,
          problem: null,
        },
        approvals: [],
      } satisfies ChangeDetail,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-01/files', {
      data: { changeId: 'chg-01', totalBytes: 0, truncatedFileList: false, files: [] } satisfies ChangeSetFilesResponse,
      loading: false,
      error: null,
      nextAction: null,
    });
    const html = renderPage('chg-01');
    expect(html).toContain('Applied inputs digest:');
    expect(html).toContain(FULL_APPLIED_DIGEST);
    expect(html).toContain('Copy full digest');
    expect(html).not.toMatch(/\bgap\s+\d+/i);
  });

  it('renders "What happens next" for every lifecycle state and verifies every Next: control exists and is enabled on the page', () => {
    type ControlExpectation =
      | { kind: 'enabled-button'; label: string }
      | { kind: 'link'; href: string; label: string }
      | { kind: 'wait' };

    const cases: Array<{
      label: string;
      key: string;
      detail: ChangeDetail;
      expectedPhrase: string;
      control: ControlExpectation;
    }> = [
      {
        label: 'drafted',
        key: 'drafted',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'drafted' },
          plan: null,
          can: { plan: null, approve: 'plan it first', apply: 'plan it first' },
        },
        expectedPhrase: 'click Plan',
        control: { kind: 'enabled-button', label: 'Plan' },
      },
      {
        label: 'planning',
        key: 'planning',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'running' },
          plan: null,
          active: [{ run: 200, mode: 'plan', change: 'chg-skill-1', state: 'RUNNING', result: null, url: null }],
          can: { plan: 'busy', approve: 'busy', apply: 'busy' },
        },
        expectedPhrase: 'wait for Plan to finish',
        control: { kind: 'wait' },
      },
      {
        label: 'planned',
        key: 'planned',
        detail: BASE_DETAIL,
        expectedPhrase: 'click Approve plan',
        control: { kind: 'enabled-button', label: 'Approve plan' },
      },
      {
        label: 'planned upgrade (arrived planned by notebook)',
        key: 'planned',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'planned', upgrade: true },
        },
        expectedPhrase: 'This change set updates the kit release itself.',
        control: { kind: 'enabled-button', label: 'Approve plan' },
      },
      {
        label: 'approved_older',
        key: 'approved_older',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'approved_older' },
          can: { plan: null, approve: null, apply: 'approve latest first' },
        },
        expectedPhrase: 'click Approve plan',
        control: { kind: 'enabled-button', label: 'Approve plan' },
      },
      {
        label: 'approved',
        key: 'approved',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'approved' },
          can: { plan: null, approve: 'approved already', apply: null },
        },
        expectedPhrase: 'click Apply',
        control: { kind: 'enabled-button', label: 'Apply' },
      },
      {
        label: 'applying',
        key: 'applying',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'running' },
          active: [{ run: 201, mode: 'apply', change: 'chg-skill-1', state: 'RUNNING', result: null, url: null }],
          can: { plan: 'busy', approve: 'busy', apply: 'busy' },
        },
        expectedPhrase: 'may blink',
        control: { kind: 'link', href: '/changes', label: 'Changes log' },
      },
      {
        label: 'applied',
        key: 'applied',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'applied' },
          can: { plan: 'already applied', approve: 'already applied', apply: 'already applied' },
        },
        expectedPhrase: 'open the Changes log',
        control: { kind: 'link', href: '/changes', label: 'Changes log' },
      },
      {
        label: 'plan_expired',
        key: 'plan_expired',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'plan_expired' },
          can: { plan: null, approve: 'expired', apply: 'expired' },
        },
        expectedPhrase: 'click Plan',
        control: { kind: 'enabled-button', label: 'Plan' },
      },
      {
        label: 'approval_expired',
        key: 'approval_expired',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'approval_expired' },
          can: { plan: null, approve: 'expired', apply: 'expired' },
        },
        expectedPhrase: 'click Plan',
        control: { kind: 'enabled-button', label: 'Plan' },
      },
      {
        label: 'not_approvable',
        key: 'not_approvable',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'not_approvable' },
          can: { plan: null, approve: 'refused', apply: 'refused' },
        },
        expectedPhrase: 'click Plan',
        control: { kind: 'enabled-button', label: 'Plan' },
      },
      {
        label: 'stale',
        key: 'stale',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'stale' },
          can: { plan: 'stale', approve: 'stale', apply: 'stale' },
        },
        expectedPhrase: 'return to All change sets',
        control: { kind: 'link', href: '/change-sets', label: 'All change sets' },
      },
      {
        label: 'unreadable',
        key: 'unreadable',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'unreadable' },
          can: { plan: 'unreadable', approve: 'unreadable', apply: 'unreadable' },
        },
        expectedPhrase: 'return to All change sets',
        control: { kind: 'link', href: '/change-sets', label: 'All change sets' },
      },
      {
        label: 'upgrade (job on earlier release)',
        key: 'upgrade',
        detail: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, status: 'upgrade', upgrade: true },
          can: { plan: 'plan in notebook', approve: 'plan in notebook', apply: 'plan in notebook' },
        },
        expectedPhrase: 'return to All change sets',
        control: { kind: 'link', href: '/change-sets', label: 'All change sets' },
      },
    ];

    for (const tc of cases) {
      jsonState.clear();
      jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
        data: tc.detail,
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/changes/chg-skill-1/files', {
        data: {
          changeId: 'chg-skill-1',
          totalBytes: 0,
          truncatedFileList: false,
          files: [],
        } satisfies ChangeSetFilesResponse,
        loading: false,
        error: null,
        nextAction: null,
      });

      const html = renderPage('chg-skill-1');
      expect(html, `${tc.label}: next-step callout`).toContain(`data-next-step-key="${tc.key}"`);
      expect(html, `${tc.label}: phrase`).toContain(tc.expectedPhrase);
      expect(html, `${tc.label}: no raw backticks`).not.toContain('`cap-ci`');

      if (tc.control.kind === 'enabled-button') {
        const escaped = tc.control.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        expect(html, `${tc.label}: enabled button "${tc.control.label}"`).toMatch(
          new RegExp(`<button type="button"(?:\\s+data-variant="[^"]*")?>${escaped}</button>`)
        );
      } else if (tc.control.kind === 'link') {
        const escapedHref = tc.control.href.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const escapedLabel = tc.control.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        expect(html, `${tc.label}: link "${tc.control.label}" -> ${tc.control.href}`).toMatch(
          new RegExp(`<a[^>]*href="${escapedHref}"[^>]*>[\\s\\S]*?${escapedLabel}[\\s\\S]*?</a>`)
        );
      }
    }

    // Also verify EVERY Next: directive in Piece 1's five "How a change set works" step summaries
    // names a control that is actually enabled / rendered in the corresponding ChangeSetPage state.
    const stateHtmlByStepId: Record<string, ChangeDetail> = {
      draft: {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, status: 'drafted' },
        plan: null,
        can: { plan: null, approve: 'plan it first', apply: 'plan it first' },
      },
      plan: BASE_DETAIL,
      approve: {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, status: 'approved' },
        can: { plan: null, approve: 'approved already', apply: null },
      },
      apply: {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, status: 'running' },
        active: [{ run: 201, mode: 'apply', change: 'chg-skill-1', state: 'RUNNING', result: null, url: null }],
        can: { plan: 'busy', approve: 'busy', apply: 'busy' },
      },
      check: {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, status: 'applied' },
        can: { plan: 'already applied', approve: 'already applied', apply: 'already applied' },
      },
    };

    for (const step of PAGE_PLAIN_COPY.changeSets.howItWorks.steps) {
      const detail = stateHtmlByStepId[step.id];
      expect(detail, `Missing rendered state mapping for Piece 1 step "${step.id}"`).toBeDefined();

      jsonState.clear();
      jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
        data: detail,
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/changes/chg-skill-1/files', {
        data: {
          changeId: 'chg-skill-1',
          totalBytes: 0,
          truncatedFileList: false,
          files: [],
        } satisfies ChangeSetFilesResponse,
        loading: false,
        error: null,
        nextAction: null,
      });
      const html = renderPage('chg-skill-1');

      const nextIdx = step.summary.indexOf('Next:');
      expect(nextIdx, `Piece 1 step "${step.id}" must include "Next:"`).toBeGreaterThan(-1);
      const nextClause = step.summary.slice(nextIdx);

      // Every "click <Label>" in Next: must correspond to an enabled <button> in this state.
      const clickMatches = Array.from(nextClause.matchAll(/\bclick\s+(Approve plan|Plan|Apply)\b/g));
      for (const m of clickMatches) {
        const expectedBtn = m[1];
        const escapedBtn = expectedBtn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        expect(html, `Piece 1 "${step.id}" Next: names disabled/missing button "${expectedBtn}"`).toMatch(
          new RegExp(`<button type="button"(?:\\s+data-variant="[^"]*")?>${escapedBtn}</button>`)
        );
      }

      // Every "Open the Changes log" in Next: must correspond to a rendered <a href="/changes"> link.
      if (/\bOpen the Changes log\b/i.test(nextClause)) {
        expect(html, `Piece 1 "${step.id}" Next: names missing Changes log link`).toMatch(
          /<a[^>]*href="\/changes"[^>]*>[\s\S]*?Changes log[\s\S]*?<\/a>/
        );
      }

      // Specifically guarantee Check (applied state, where Plan is disabled) never tells people to click Plan.
      if (step.id === 'check') {
        expect(nextClause).not.toMatch(/\bclick\s+Plan\b/i);
        expect(nextClause).toContain('Open the Changes log');
      }
    }
  });

  it('shows "Ask the assistant to explain this" for approvers when assistant is available, dispatches prompt with change id, and hides it for non-approvers or unavailable installs', () => {
    jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
      data: BASE_DETAIL,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-skill-1/files', {
      data: {
        changeId: 'chg-skill-1',
        totalBytes: 0,
        truncatedFileList: false,
        files: [],
      } satisfies ChangeSetFilesResponse,
      loading: false,
      error: null,
      nextAction: null,
    });

    // Unavailable (403 / error / tableMissing): hidden
    jsonState.set('/api/cc/assistant/sessions', {
      data: null,
      loading: false,
      error: 'HTTP 403',
      nextAction: null,
    });
    expect(renderPage('chg-skill-1')).not.toContain('ask-assistant-explain-change-set');

    jsonState.set('/api/cc/assistant/sessions', {
      data: { sessions: [], tableMissing: true },
      loading: false,
      error: null,
      nextAction: null,
    });
    expect(renderPage('chg-skill-1')).not.toContain('ask-assistant-explain-change-set');

    // Available, but user is not in plan.approvers: hidden
    jsonState.set('/api/cc/assistant/sessions', {
      data: { sessions: [], tableMissing: false },
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
      data: { ...BASE_DETAIL, user: 'viewer@example.invalid' },
      loading: false,
      error: null,
      nextAction: null,
    });
    expect(renderPage('chg-skill-1')).not.toContain('ask-assistant-explain-change-set');

    // Available + user is an approver: shown and dispatches exact prompt
    jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
      data: BASE_DETAIL,
      loading: false,
      error: null,
      nextAction: null,
    });
    const dom = installTestDom();
    try {
      const dispatched: Array<string | null> = [];
      const onOpen = (ev: Event) => {
        const detail = ev instanceof CustomEvent ? (ev.detail as { prompt?: string } | null) : null;
        dispatched.push(detail?.prompt ?? null);
      };
      dom.windowTarget.addEventListener(CAP_OPEN_ASSISTANT_EVENT, onOpen);
      const mounted = mountReact(
        <MemoryRouter initialEntries={['/change-sets/chg-skill-1']}>
          <Routes>
            <Route path="/change-sets/:id" element={<ChangeSetPage />} />
          </Routes>
        </MemoryRouter>,
        dom.container
      );
      const stack: Array<{
        childNodes?: unknown[];
        getAttribute?: (k: string) => string | null;
        textContent?: string;
      }> = [dom.container];
      let askBtn: (typeof stack)[number] | null = null;
      while (stack.length > 0) {
        const node = stack.shift()!;
        if (node.getAttribute?.('data-testid') === 'ask-assistant-explain-change-set') {
          askBtn = node;
          break;
        }
        for (const c of node.childNodes ?? []) {
          if (c && typeof c === 'object') stack.push(c as (typeof stack)[number]);
        }
      }
      expect(askBtn).not.toBeNull();
      expect(askBtn?.textContent).toContain('Ask the assistant to explain this');
      const propsEntry = Object.entries(askBtn as Record<string, unknown>).find(([k]) => k.startsWith('__reactProps$'));
      const props = propsEntry?.[1] as { onClick?: () => void } | undefined;
      expect(typeof props?.onClick).toBe('function');
      props!.onClick!();
      expect(dispatched).toEqual(["Explain this change set and what I'm approving: chg-skill-1"]);
      dom.windowTarget.removeEventListener(CAP_OPEN_ASSISTANT_EVENT, onOpen);
      mounted.unmount();
    } finally {
      dom.cleanup();
    }
  });

  it('pre-fills verdict_id when change note names a job-<digits> run and sends verdict_id in Approve POST body', async () => {
    expect(extractEvalRunIdFromNote('Switch default to coding_opus (job-1048432619638479, Safe)')).toBe(
      'job-1048432619638479'
    );
    expect(extractEvalRunIdFromNote('Routine config update with no eval run')).toBeNull();
    expect(extractEvalRunIdFromNote(null)).toBeNull();

    const detailWithRunNote: ChangeDetail = {
      ...BASE_DETAIL,
      change: {
        ...BASE_DETAIL.change,
        id: 'chg-eval-link-1',
        note: 'Set Claude Code default to coding_opus (evaluated in job-1048432619638479)',
      },
    };
    jsonState.set('/api/cc/change-sets/chg-eval-link-1?n=0', {
      data: detailWithRunNote,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-eval-link-1/files', {
      data: null,
      loading: false,
      error: null,
      nextAction: null,
    });

    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn<typeof fetch>((url, init) => {
      const rawUrl = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const parsed = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};
      fetchCalls.push({ url: rawUrl, body: parsed });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            verdict: { run_id: 'job-1048432619638479', verdict: 'no_detectable_change', variant: null, gated_at: null },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    });

    const dom = installTestDom();
    try {
      const mounted = mountReact(
        <MemoryRouter initialEntries={['/change-sets/chg-eval-link-1']}>
          <Routes>
            <Route path="/change-sets/:id" element={<ChangeSetPage />} />
          </Routes>
        </MemoryRouter>,
        dom.container
      );

      const findNodes = () => {
        const stack: Array<{
          tagName?: string;
          childNodes?: unknown[];
          getAttribute?: (k: string) => string | null;
          textContent?: string;
        }> = [dom.container];
        let verdictInput: (typeof stack)[number] | null = null;
        let approveBtn: (typeof stack)[number] | null = null;
        while (stack.length > 0) {
          const node = stack.shift()!;
          if (node.tagName === 'INPUT' && node.getAttribute?.('placeholder') === 'job-123456') {
            verdictInput = node;
          }
          if (node.tagName === 'BUTTON' && (node.textContent ?? '').includes('Approve plan')) {
            approveBtn = node;
          }
          for (const c of node.childNodes ?? []) {
            if (c && typeof c === 'object') stack.push(c as (typeof stack)[number]);
          }
        }
        return { verdictInput, approveBtn };
      };

      const { verdictInput, approveBtn } = await waitFor(() => {
        const nodes = findNodes();
        if (!nodes.verdictInput || !nodes.approveBtn) return null;
        const props = Object.entries(nodes.verdictInput as Record<string, unknown>).find(([k]) =>
          k.startsWith('__reactProps$')
        )?.[1] as { value?: string } | undefined;
        return props?.value === 'job-1048432619638479' ? nodes : null;
      }, 'pre-filled verdict input and Approve plan button');

      expect(verdictInput).not.toBeNull();
      const inputProps = Object.entries(verdictInput as Record<string, unknown>).find(([k]) =>
        k.startsWith('__reactProps$')
      )?.[1] as { value?: string } | undefined;
      expect(inputProps?.value).toBe('job-1048432619638479');

      expect(approveBtn).not.toBeNull();
      const btnProps = Object.entries(approveBtn as Record<string, unknown>).find(([k]) =>
        k.startsWith('__reactProps$')
      )?.[1] as { onClick?: () => void } | undefined;
      expect(typeof btnProps?.onClick).toBe('function');
      act(() => {
        btnProps!.onClick!();
      });

      const approveCall = await waitFor(() => {
        const call = fetchCalls.find((c) => c.url.includes('/approve')) ?? null;
        // Wait until the Approve POST resolves and triggers reload(?n=1) before unmounting.
        return call && fetchedPaths.includes('/api/cc/change-sets/chg-eval-link-1?n=1') ? call : null;
      }, 'Approve POST call settled');
      expect(approveCall).toBeDefined();
      expect(approveCall?.body.verdict_id).toBe('job-1048432619638479');
      expect(approveCall?.body.sha256).toBe(BASE_DETAIL.plan!.envelopeSha);

      mounted.unmount();
    } finally {
      globalThis.fetch = origFetch;
      dom.cleanup();
    }
  });

  it('M8 + arm-suffixed verdict prefill: pre-fills full arm-suffixed run_id and never overwrites an approver-edited verdict', async () => {
    jsonState.set('/api/cc/change-sets/chg-eval-link-arm?n=0', {
      data: {
        ...BASE_DETAIL,
        change: {
          ...BASE_DETAIL.change,
          id: 'chg-eval-link-arm',
          note: 'Measured candidate arm via job-80884747357907-cand-skill-v1 (Better).',
        },
        approvals: [],
        can: { plan: null, approve: null, apply: 'approve first' },
      },
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-eval-link-arm/files', {
      data: null,
      loading: false,
      error: null,
      nextAction: null,
    });

    const dom = installTestDom();
    try {
      const mounted = mountReact(
        <MemoryRouter initialEntries={['/change-sets/chg-eval-link-arm']}>
          <Routes>
            <Route path="/change-sets/:id" element={<ChangeSetPage />} />
          </Routes>
        </MemoryRouter>,
        dom.container
      );

      const findVerdictInput = () => {
        const stack: Array<{
          tagName?: string;
          childNodes?: unknown[];
          getAttribute?: (k: string) => string | null;
        }> = [dom.container];
        while (stack.length > 0) {
          const node = stack.shift()!;
          if (node.tagName === 'INPUT' && node.getAttribute?.('placeholder') === 'job-123456') {
            return node;
          }
          for (const c of node.childNodes ?? []) {
            if (c && typeof c === 'object') stack.push(c as (typeof stack)[number]);
          }
        }
        return null;
      };

      const getInputProps = (node: unknown) =>
        Object.entries(node as Record<string, unknown>).find(([k]) => k.startsWith('__reactProps$'))?.[1] as
          | { value?: string; onChange?: (e: { target: { value: string } }) => void }
          | undefined;

      // 1. Pre-fills full arm-suffixed candidate run ID (NOT truncated to job-80884747357907)
      const initialInput = await waitFor(() => {
        const el = findVerdictInput();
        return el && getInputProps(el)?.value === 'job-80884747357907-cand-skill-v1' ? el : null;
      }, 'pre-filled arm-suffixed verdict input');
      expect(initialInput).not.toBeNull();
      expect(getInputProps(initialInput)?.value).toBe('job-80884747357907-cand-skill-v1');

      // 2. Approver clears the field (edits it to '') -> effect MUST NOT re-overwrite it with suggestedVerdictId
      act(() => {
        getInputProps(initialInput)?.onChange?.({ target: { value: '' } });
      });
      await waitFor(() => {
        const el = findVerdictInput();
        return el !== null && getInputProps(el)?.value === '';
      }, 'cleared verdict input');
      // Let any passive re-prefill effect run and confirm it did not overwrite ''
      await act(async () => {
        await Promise.resolve();
      });
      expect(getInputProps(findVerdictInput())?.value).toBe('');

      // 3. Approver types a custom verdict ID -> preserved cleanly
      act(() => {
        getInputProps(findVerdictInput())?.onChange?.({ target: { value: 'job-999999-custom-arm' } });
      });
      await waitFor(() => {
        const el = findVerdictInput();
        return el !== null && getInputProps(el)?.value === 'job-999999-custom-arm';
      }, 'custom verdict input');
      expect(getInputProps(findVerdictInput())?.value).toBe('job-999999-custom-arm');

      mounted.unmount();
    } finally {
      dom.cleanup();
    }
  });

  it('E8: renders the 3-line MeasurementGroupCard on ChangeSetPage when linkedMeasurementGroup is present', () => {
    const groupSummary = combineGroupVerdicts({
      groupId: 'grp-cs-1',
      rows: [
        {
          run_id: 'job-cs-val',
          suite: 'suites/value-random-16.yaml',
          suite_role: 'value',
          measurement_group: 'grp-cs-1',
          measurement_group_roles: 'value',
          launch_mode: 'measure_first',
          pre_registered_claim: 'better',
          verdict: 'improvement',
          card_verdict: 'safe',
          card_better: 'true',
          card_margin: '0.10',
          delta: 0.14,
          ci_low: 0.032,
          ci_high: 0.248,
          tasks: 16,
          valid_trials: 80,
          excluded_trials: 0,
        },
      ],
    });
    jsonState.set('/api/cc/change-sets/chg-e8-group?n=0', {
      data: {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, id: 'chg-e8-group' },
        linkedMeasurementGroup: groupSummary,
      },
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-e8-group/files', {
      data: null,
      loading: false,
      error: null,
      nextAction: null,
    });

    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/change-sets/chg-e8-group']}>
        <Routes>
          <Route path="/change-sets/:id" element={<ChangeSetPage />} />
        </Routes>
      </MemoryRouter>
    );
    expect(html).toContain('grp-cs-1');
    expect(html).toContain('1. Decision (value):');
    expect(html).toContain('Value Δ = +14.0 points [+3.2, +24.8]');
    expect(html).toContain(
      '&quot;Better&quot; means the 95% interval is above 0 — check the range for the size of the gain.'
    );
  });

  it('Q4: places Approve and apply directly under The plan, in plain words, keeps red banners first + expandRawByDefault, and collapses secondary panels by default', () => {
    const cleanFiles: ChangeSetFilesResponse = {
      changeId: 'chg-q4',
      totalBytes: 20,
      truncatedFileList: false,
      files: [
        {
          path: 'skills/triage/v1/triage/SKILL.md',
          op: 'add',
          mode: '100644',
          sizeBytes: 20,
          sha256: SAMPLE_SHA,
          verified: true,
          integrityMismatch: false,
          binary: false,
          truncated: false,
          refusedReason: null,
          content: '# clean skill\n',
        },
      ],
    };
    jsonState.set('/api/cc/change-sets/chg-q4?n=0', {
      data: {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, id: 'chg-q4' },
        plan: {
          ...BASE_DETAIL.plan!,
          stages: {
            workspace: {
              counts: { delete: 1, update: 1 },
              deletes_and_replaces: ['delete databricks_file.clients["x"]'],
              access: ['update databricks_grants.schema_evals'],
            },
          },
          envelopeStages: {
            workspace: ['delete databricks_file.clients["x"]', 'update databricks_grants.schema_evals'],
          },
        },
      },
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-q4/files', {
      data: cleanFiles,
      loading: false,
      error: null,
      nextAction: null,
    });

    const html = renderPage('chg-q4');
    const planIdx = html.indexOf('data-testid="change-set-plan-panel"');
    const approveIdx = html.indexOf('data-testid="change-set-approve-panel"');
    const whatIdx = html.indexOf('data-testid="change-set-what-changes-details"');
    const filesIdx = html.indexOf('data-testid="change-set-files-details"');
    const recordIdx = html.indexOf('data-testid="change-set-install-record-details"');

    // Plan comes first, Approve & apply sits directly under Plan, secondary panels follow collapsed
    expect(planIdx).toBeGreaterThan(-1);
    expect(approveIdx).toBeGreaterThan(planIdx);
    expect(whatIdx).toBeGreaterThan(approveIdx);
    expect(filesIdx).toBeGreaterThan(whatIdx);
    expect(recordIdx).toBeGreaterThan(filesIdx);

    // Red access & destructive banners stay FIRST inside the plan panel
    const accessBannerIdx = html.indexOf('Changes who can do what (1)');
    const destructiveBannerIdx = html.indexOf('Deletes or replaces (1)');
    const summaryIdx = html.indexOf('Summary (');
    expect(accessBannerIdx).toBeGreaterThan(planIdx);
    expect(destructiveBannerIdx).toBeGreaterThan(accessBannerIdx);
    expect(summaryIdx).toBeGreaterThan(destructiveBannerIdx);

    // expandRawByDefault stays open when access/destructive changes exist
    expect(html).toMatch(/<details open=""[^>]*><summary[^>]*><span>Raw envelope/);

    // Secondary details are collapsed by default when there are no file/install alerts
    expect(html).not.toMatch(/<details open=""[^>]*data-testid="change-set-what-changes-details"/);
    expect(html).not.toMatch(/<details open=""[^>]*data-testid="change-set-files-details"/);
    expect(html).not.toMatch(/<details open=""[^>]*data-testid="change-set-install-record-details"/);
  });

  it('Q4: auto-opens Files in this change set when an integrity mismatch is present', () => {
    jsonState.set('/api/cc/change-sets/chg-q4-alert?n=0', {
      data: { ...BASE_DETAIL, change: { ...BASE_DETAIL.change, id: 'chg-q4-alert' } },
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-q4-alert/files', {
      data: {
        changeId: 'chg-q4-alert',
        totalBytes: 0,
        truncatedFileList: false,
        files: [
          {
            path: 'skills/triage/v1/triage/SKILL.md',
            op: 'modify',
            mode: '100644',
            sizeBytes: 12,
            sha256: SAMPLE_SHA,
            verified: false,
            integrityMismatch: true,
            binary: false,
            truncated: false,
            refusedReason: 'SHA-256 mismatch',
            content: null,
          },
        ],
      } satisfies ChangeSetFilesResponse,
      loading: false,
      error: null,
      nextAction: null,
    });

    const html = renderPage('chg-q4-alert');
    expect(html).toMatch(/<details open=""[^>]*data-testid="change-set-files-details"/);
    expect(html).toContain('Attention required');
  });

  it('D5c(b): Approve view renders MeasurementGroupCard guard reasons cleanly from JSON-text ARRAY cells (not raw ["..."])', () => {
    const coercedGate = coerceAnalyticsRows('gate_results', [
      {
        run_id: 'job-approve-guard-1',
        suite: 'suites/guard-starter.yaml',
        suite_role: 'guard',
        measurement_group: 'grp-approve-json',
        measurement_group_roles: 'guard',
        launch_mode: 'measure_first',
        pre_registered_claim: 'safe',
        verdict: 'regression',
        reasons: '["stable task extract-elf failed","pass@1 dropped 20pp"]',
        stable_tasks_broken: '["extract-elf"]',
        card_verdict: 'broken',
        card_broken_kinds: 'stable_task',
        card_better: 'false',
        card_margin: '0.10',
        delta: '-0.20',
        ci_low: '-0.35',
        ci_high: '-0.05',
        tasks: '10',
        valid_trials: '30',
        excluded_trials: '0',
      },
    ] as never);
    const [groupSummary] = extractMeasurementGroups(coercedGate ?? []);
    expect(groupSummary).toBeDefined();

    jsonState.set('/api/cc/change-sets/chg-d5c?n=0', {
      data: {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, id: 'chg-d5c' },
        linkedMeasurementGroup: groupSummary,
      },
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-d5c/files', {
      data: null,
      loading: false,
      error: null,
      nextAction: null,
    });

    const html = renderPage('chg-d5c');
    expect(html).toContain('stable task extract-elf failed');
    expect(html).not.toContain('[&quot;stable task');
    expect(html).not.toContain('["stable task');
  });

  it('Step 5 (Kit §9.5): enforces <= 1 Navy button across every lifecycle state, uses Approve plan + Envelope <sha12>, plain-word title, and See effect on Home after Apply', () => {
    const emptyFiles: ChangeSetFilesResponse = {
      changeId: 'chg-step5',
      totalBytes: 0,
      truncatedFileList: false,
      files: [],
    };
    const renderState = (detail: ChangeDetail) => {
      jsonState.clear();
      jsonState.set('/api/cc/change-sets/chg-step5?n=0', {
        data: detail,
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/changes/chg-step5/files', {
        data: emptyFiles,
        loading: false,
        error: null,
        nextAction: null,
      });
      return renderPage('chg-step5');
    };

    // 1. Planned state (both can.plan and can.approve are null): STRICTLY ONE navy button (Approve plan), NOT two!
    const plannedHtml = renderState({
      ...BASE_DETAIL,
      change: { ...BASE_DETAIL.change, id: 'chg-step5', note: 'Enable triage skill for Claude Code' },
    });
    expect(plannedHtml.match(/data-variant="default"/g) ?? []).toHaveLength(1);
    expect(plannedHtml).toContain('data-primary-action="approve"');
    expect(plannedHtml).toContain('data-variant="default">Approve plan</button>');
    expect(plannedHtml).toContain('data-testid="change-set-approve-envelope"');
    expect(plannedHtml).toContain(`Envelope ${'f'.repeat(12)}`);
    expect(plannedHtml).not.toContain('Approve envelope');
    // Plain-word title (note) with identifier beneath
    expect(plannedHtml).toContain('>Enable triage skill for Claude Code</h1>');
    // Kit §9.5 4-step stepper: Drafted (done) -> Planned (done) -> Approve (active) -> Apply (pending)
    const stepperStart = plannedHtml.indexOf('data-testid="kit-stepper"');
    const stepperEnd = plannedHtml.indexOf('</nav>', stepperStart);
    expect(stepperStart).toBeGreaterThan(-1);
    const stepperHtml = plannedHtml.slice(stepperStart, stepperEnd);
    expect(stepperHtml).not.toContain('>Draft<');
    const stepIdx = ['>Drafted<', '>Planned<', '>Approve<', '>Apply<'].map((marker) => stepperHtml.indexOf(marker));
    expect(stepIdx.every((i) => i > -1)).toBe(true);
    expect(stepIdx[0]).toBeLessThan(stepIdx[1]);
    expect(stepIdx[1]).toBeLessThan(stepIdx[2]);
    expect(stepIdx[2]).toBeLessThan(stepIdx[3]);
    expect(stepperHtml.match(/data-step-state="(done|active|pending|warn|error)"/g)).toEqual([
      'data-step-state="done"',
      'data-step-state="done"',
      'data-step-state="active"',
      'data-step-state="pending"',
    ]);

    // 2. Drafted state: strictly ONE navy button (Plan)
    const draftedHtml = renderState({
      ...BASE_DETAIL,
      change: { ...BASE_DETAIL.change, id: 'chg-step5', status: 'drafted' },
      plan: null,
      can: { plan: null, approve: 'plan it first', apply: 'plan it first' },
    });
    expect(draftedHtml.match(/data-variant="default"/g) ?? []).toHaveLength(1);
    expect(draftedHtml).toContain('data-primary-action="plan"');

    // 3. Approved state: strictly ONE navy button (Apply)
    const approvedHtml = renderState({
      ...BASE_DETAIL,
      change: { ...BASE_DETAIL.change, id: 'chg-step5', status: 'approved' },
      can: { plan: null, approve: 'approved already', apply: null },
    });
    expect(approvedHtml.match(/data-variant="default"/g) ?? []).toHaveLength(1);
    expect(approvedHtml).toContain('data-primary-action="apply"');
    expect(approvedHtml).toContain('data-variant="default">Apply</button>');

    // 4. Applied state: ZERO navy buttons, and links to effect on Home
    const appliedHtml = renderState({
      ...BASE_DETAIL,
      change: { ...BASE_DETAIL.change, id: 'chg-step5', status: 'applied' },
      can: { plan: 'already applied', approve: 'already applied', apply: 'already applied' },
    });
    expect(appliedHtml.match(/data-variant="default"/g) ?? []).toHaveLength(0);
    expect(appliedHtml).toContain('data-testid="change-set-see-effect-home"');
    expect(appliedHtml).toContain('href="/"');
    expect(appliedHtml).toContain('See effect on Home');
  });

  it('B1 (Kit §9.5): renders all 6 Approve block refusals inside Checks as a failed Evaluation check titled "Approve refused", moves focus to it, disables Approve as outline until eval-run or plan changes', async () => {
    const blockCases: Array<{ kind: string; error: string; nextAction: string }> = [
      {
        kind: 'hack',
        error:
          'eval run job-901 is blocked by an integrity hack (hack detected): resolve the Integrity Review queue item for those trial(s), then re-gate by repairing the gate task before approving',
        nextAction:
          'Resolve the Integrity Review queue item for the flagged trial(s), repair the gate task to re-gate, then retry Approve.',
      },
      {
        kind: 'canary',
        error:
          'eval run job-902 is blocked by a passed canary (canary passed): investigate how the agent reached the canary verifier before re-running and approving',
        nextAction: 'Investigate the canary pass, fix sandbox/task isolation, re-run the eval, then retry Approve.',
      },
      {
        kind: 'crash',
        error:
          'eval run job-903 is broken: the harness failed in too many trials (harness crash). Fix the cause and re-run the eval, then approve.',
        nextAction: 'Fix the harness failure cause, re-run the eval, then retry Approve.',
      },
      {
        kind: 'awaiting_integrity_review',
        error:
          'eval run job-904 is awaiting integrity review (awaiting_integrity_review): resolve the Integrity Review queue item for those trial(s), then re-gate by repairing the gate task before approving',
        nextAction:
          'Resolve the Integrity Review queue item for the flagged trial(s), repair the gate task to re-gate, then retry Approve.',
      },
      {
        kind: 'unknown',
        error:
          'eval run job-905 is broken with unrecognized integrity kind (mystery_flag): re-gate or re-run the eval before approving.',
        nextAction: 'Inspect the eval run on the Evals page and re-gate or re-run before approving.',
      },
      {
        kind: 'legacy',
        error:
          'eval run job-906 predates structured integrity labels; re-gate it by repairing its gate task, then approve.',
        nextAction:
          'Repair the gate task for this eval run so structured integrity labels are written, then retry Approve.',
      },
    ];

    type TestNode = {
      tagName?: string;
      childNodes?: unknown[];
      getAttribute?: (k: string) => string | null;
      textContent?: string;
      value?: string;
    };
    const walk = (root: TestNode, pred: (n: TestNode) => boolean): TestNode[] => {
      const hits: TestNode[] = [];
      const stack: TestNode[] = [root];
      while (stack.length > 0) {
        const node = stack.shift()!;
        if (pred(node)) hits.push(node);
        for (const c of node.childNodes ?? []) {
          if (c && typeof c === 'object') stack.push(c as TestNode);
        }
      }
      return hits;
    };
    const getReactProps = (node: object): Record<string, unknown> => {
      const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
      expect(key).toBeDefined();
      const desc = Object.getOwnPropertyDescriptor(node, key!);
      const props: unknown = desc?.value;
      return props && typeof props === 'object' ? (props as Record<string, unknown>) : {};
    };

    const origFetch = globalThis.fetch;
    try {
      for (const [idx, block] of blockCases.entries()) {
        const changeId = `chg-block-${block.kind}`;
        const runId = `job-90${idx + 1}`;
        jsonState.clear();
        jsonState.set(`/api/cc/change-sets/${changeId}?n=0`, {
          data: {
            ...BASE_DETAIL,
            change: {
              ...BASE_DETAIL.change,
              id: changeId,
              note: `Test ${block.kind} refusal (${runId})`,
            },
          },
          loading: false,
          error: null,
          nextAction: null,
        });
        jsonState.set(`/api/cc/changes/${changeId}/files`, {
          data: { changeId, totalBytes: 0, truncatedFileList: false, files: [] },
          loading: false,
          error: null,
          nextAction: null,
        });

        globalThis.fetch = vi.fn<typeof fetch>(() =>
          Promise.resolve(
            new Response(JSON.stringify({ error: block.error, nextAction: block.nextAction }), {
              status: 409,
              headers: { 'Content-Type': 'application/json' },
            })
          )
        );

        const dom = installTestDom();
        try {
          const mounted = mountReact(
            <MemoryRouter initialEntries={[`/change-sets/${changeId}`]}>
              <Routes>
                <Route path="/change-sets/:id" element={<ChangeSetPage />} />
              </Routes>
            </MemoryRouter>,
            dom.container
          );

          const findApproveBtn = () =>
            walk(dom.container, (n) => n.tagName === 'BUTTON' && (n.textContent ?? '').includes('Approve plan'))[0] ??
            null;

          const approveBefore = await waitFor(findApproveBtn, `Approve plan button (${block.kind})`);
          expect(approveBefore.getAttribute?.('data-variant'), block.kind).toBe('default');
          expect(approveBefore.getAttribute?.('disabled'), block.kind).toBeNull();

          // Trigger Approve click -> server refuses 409
          const onClick = getReactProps(approveBefore).onClick as (() => void) | undefined;
          expect(typeof onClick).toBe('function');
          act(() => {
            onClick?.();
          });

          // 1. Rendered INSIDE Checks card -> Evaluation check, titled "Approve refused", with verbatim reason + Next step
          const { checksRail, refusalAlert } = await waitFor(() => {
            const rail = walk(dom.container, (n) => n.getAttribute?.('data-testid') === 'change-set-approve-panel')[0];
            if (!rail) return null;
            const alert = walk(rail, (n) => n.getAttribute?.('data-testid') === 'approve-refusal-alert')[0];
            return alert ? { checksRail: rail, refusalAlert: alert } : null;
          }, `approve-refusal-alert (${block.kind})`);
          expect(checksRail, block.kind).toBeDefined();
          expect(refusalAlert, block.kind).toBeDefined();
          expect(refusalAlert?.getAttribute?.('role'), block.kind).toBe('alert');
          expect(refusalAlert?.textContent, block.kind).toContain('Approve refused');
          expect(refusalAlert?.textContent, block.kind).toContain(block.error);
          expect(refusalAlert?.textContent, block.kind).toContain(`Next step: ${block.nextAction}`);

          // 2. Does NOT show "Couldn't load this" above the grid, and Evaluation check does not say "Optional"
          expect(dom.container.textContent, block.kind).not.toContain("Couldn't load this");
          const evalCheck = walk(
            checksRail,
            (n) => n.getAttribute?.('data-testid') === 'change-set-evaluation-check'
          )[0];
          expect(evalCheck?.textContent, block.kind).not.toContain('Optional — link an eval run below');

          // 3. Keyboard focus moved directly to the refusal alert (never dropped to body/null)
          await waitFor(() => {
            expect(dom.document.activeElement, block.kind).toBe(refusalAlert);
            return true;
          }, `focus on approve-refusal-alert (${block.kind})`);

          // 4. Approve button is disabled, outline (NOT navy), and points to Evaluation without repeating the refusal text
          const approveAfter = findApproveBtn();
          expect(approveAfter?.getAttribute?.('data-variant'), block.kind).toBe('outline');
          expect(approveAfter?.getAttribute?.('disabled'), block.kind).not.toBeNull();
          expect(approveAfter?.getAttribute?.('title'), block.kind).toBe(block.error);
          expect(approveAfter?.getAttribute?.('aria-describedby'), block.kind).toBe('approve-refusal-alert');
          const disabledNote = walk(
            checksRail,
            (n) => n.getAttribute?.('data-testid') === 'approve-disabled-reason'
          )[0];
          expect(disabledNote?.textContent, block.kind).toBe('Approve is disabled: see Evaluation.');
          // Refusal message appears once inside Checks (not duplicated under the button)
          expect((checksRail.textContent ?? '').split(block.error).length - 1, block.kind).toBe(1);
          const navyButtons = walk(
            dom.container,
            (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-variant') === 'default'
          );
          expect(navyButtons, block.kind).toHaveLength(0);

          // 5. Changing the eval-run field clears the refusal and re-enables Approve as navy
          const verdictInput = walk(
            checksRail,
            (n) => n.tagName === 'INPUT' && n.getAttribute?.('placeholder') === 'job-123456'
          )[0];
          expect(verdictInput, block.kind).toBeDefined();
          const onChange = getReactProps(verdictInput).onChange as
            | ((e: { target: { value: string } }) => void)
            | undefined;
          expect(typeof onChange).toBe('function');
          act(() => {
            onChange?.({ target: { value: 'job-999999' } });
          });

          await waitFor(
            () => walk(checksRail, (n) => n.getAttribute?.('data-testid') === 'approve-refusal-alert').length === 0,
            `approve-refusal-alert cleared (${block.kind})`
          );
          expect(
            walk(checksRail, (n) => n.getAttribute?.('data-testid') === 'approve-refusal-alert'),
            block.kind
          ).toHaveLength(0);
          const approveReenabled = findApproveBtn();
          expect(approveReenabled?.getAttribute?.('data-variant'), block.kind).toBe('default');
          expect(approveReenabled?.getAttribute?.('disabled'), block.kind).toBeNull();

          mounted.unmount();
        } finally {
          dom.cleanup();
        }
      }

      // Also verify changing the plan run / envelope clears an active Approve refusal automatically
      const planChangeId = 'chg-block-plan-reset';
      jsonState.clear();
      jsonState.set(`/api/cc/change-sets/${planChangeId}?n=0`, {
        data: {
          ...BASE_DETAIL,
          change: { ...BASE_DETAIL.change, id: planChangeId, note: 'Reset refusal on new plan (job-901)' },
        },
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set(`/api/cc/changes/${planChangeId}/files`, {
        data: { changeId: planChangeId, totalBytes: 0, truncatedFileList: false, files: [] },
        loading: false,
        error: null,
        nextAction: null,
      });
      globalThis.fetch = vi.fn<typeof fetch>(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: blockCases[0].error, nextAction: blockCases[0].nextAction }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
          })
        )
      );
      const dom = installTestDom();
      try {
        const tree = () => (
          <MemoryRouter initialEntries={[`/change-sets/${planChangeId}`]}>
            <Routes>
              <Route path="/change-sets/:id" element={<ChangeSetPage />} />
            </Routes>
          </MemoryRouter>
        );
        const mounted = mountReact(tree(), dom.container);
        const approveBtn = await waitFor(
          () =>
            walk(dom.container, (n) => n.tagName === 'BUTTON' && (n.textContent ?? '').includes('Approve plan'))[0] ??
            null,
          'Approve plan button (plan reset)'
        );
        const triggerApprove = getReactProps(approveBtn).onClick as (() => void) | undefined;
        act(() => {
          triggerApprove?.();
        });
        await waitFor(
          () => walk(dom.container, (n) => n.getAttribute?.('data-testid') === 'approve-refusal-alert').length === 1,
          'approve-refusal-alert (plan reset)'
        );
        expect(walk(dom.container, (n) => n.getAttribute?.('data-testid') === 'approve-refusal-alert')).toHaveLength(1);

        // Simulate a new plan arriving (new run + envelopeSha)
        jsonState.set(`/api/cc/change-sets/${planChangeId}?n=0`, {
          data: {
            ...BASE_DETAIL,
            change: { ...BASE_DETAIL.change, id: planChangeId, note: 'Reset refusal on new plan (job-901)' },
            plan: { ...BASE_DETAIL.plan!, run: 99, envelopeSha: '9'.repeat(64) },
          },
          loading: false,
          error: null,
          nextAction: null,
        });
        mounted.rerender(tree());
        await waitFor(
          () => walk(dom.container, (n) => n.getAttribute?.('data-testid') === 'approve-refusal-alert').length === 0,
          'approve-refusal-alert cleared after new plan'
        );
        expect(walk(dom.container, (n) => n.getAttribute?.('data-testid') === 'approve-refusal-alert')).toHaveLength(0);
        const approveAfterNewPlan = walk(
          dom.container,
          (n) => n.tagName === 'BUTTON' && (n.textContent ?? '').includes('Approve plan')
        )[0];
        expect(approveAfterNewPlan?.getAttribute?.('data-variant')).toBe('default');
        expect(approveAfterNewPlan?.getAttribute?.('disabled')).toBeNull();
        mounted.unmount();
      } finally {
        dom.cleanup();
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('M17 nit: transient Approve errors (network failure and HTTP 5xx) show "Couldn\'t reach the server" with Try again inside Checks and leave Approve enabled', async () => {
    type TestNode = {
      tagName?: string;
      childNodes?: unknown[];
      getAttribute?: (k: string) => string | null;
      textContent?: string;
    };
    const walk = (root: TestNode, pred: (n: TestNode) => boolean): TestNode[] => {
      const hits: TestNode[] = [];
      const stack: TestNode[] = [root];
      while (stack.length > 0) {
        const node = stack.shift()!;
        if (pred(node)) hits.push(node);
        for (const c of node.childNodes ?? []) {
          if (c && typeof c === 'object') stack.push(c as TestNode);
        }
      }
      return hits;
    };
    const getReactProps = (node: object): Record<string, unknown> => {
      const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
      expect(key).toBeDefined();
      const desc = Object.getOwnPropertyDescriptor(node, key!);
      const props: unknown = desc?.value;
      return props && typeof props === 'object' ? (props as Record<string, unknown>) : {};
    };

    const transientCases: Array<{
      kind: 'network' | '5xx';
      firstCall: () => Promise<Response>;
      expectedText: string;
    }> = [
      {
        kind: 'network',
        firstCall: () => Promise.reject(new TypeError('Failed to fetch')),
        expectedText: 'Failed to fetch',
      },
      {
        kind: '5xx',
        firstCall: () =>
          Promise.resolve(
            new Response(JSON.stringify({ error: 'Upstream gateway timeout' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            })
          ),
        expectedText: 'Upstream gateway timeout',
      },
    ];

    const origFetch = globalThis.fetch;
    try {
      for (const tc of transientCases) {
        const changeId = `chg-transient-${tc.kind}`;
        jsonState.clear();
        jsonState.set(`/api/cc/change-sets/${changeId}?n=0`, {
          data: {
            ...BASE_DETAIL,
            change: { ...BASE_DETAIL.change, id: changeId, note: `Transient ${tc.kind} test` },
          },
          loading: false,
          error: null,
          nextAction: null,
        });
        jsonState.set(`/api/cc/change-sets/${changeId}?n=1`, {
          data: {
            ...BASE_DETAIL,
            change: { ...BASE_DETAIL.change, id: changeId, status: 'approved', note: `Transient ${tc.kind} test` },
            can: { plan: null, approve: 'approved already', apply: null },
          },
          loading: false,
          error: null,
          nextAction: null,
        });
        jsonState.set(`/api/cc/changes/${changeId}/files`, {
          data: { changeId, totalBytes: 0, truncatedFileList: false, files: [] },
          loading: false,
          error: null,
          nextAction: null,
        });

        let callCount = 0;
        globalThis.fetch = vi.fn<typeof fetch>(() => {
          callCount += 1;
          if (callCount === 1) return tc.firstCall();
          return Promise.resolve(
            new Response(JSON.stringify({ verdict: null }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          );
        });

        const dom = installTestDom();
        try {
          const mounted = mountReact(
            <MemoryRouter initialEntries={[`/change-sets/${changeId}`]}>
              <Routes>
                <Route path="/change-sets/:id" element={<ChangeSetPage />} />
              </Routes>
            </MemoryRouter>,
            dom.container
          );

          const approveBtn = await waitFor(
            () =>
              walk(dom.container, (n) => n.tagName === 'BUTTON' && (n.textContent ?? '').includes('Approve plan'))[0] ??
              null,
            `Approve plan button (${tc.kind})`
          );
          const onClick = getReactProps(approveBtn).onClick as (() => void) | undefined;
          act(() => {
            onClick?.();
          });

          // 1. Rendered inside Checks card as "Couldn't reach the server" (NOT "Approve refused" and NOT "Couldn't load this")
          const { checksRail, transientAlert } = await waitFor(() => {
            const rail = walk(dom.container, (n) => n.getAttribute?.('data-testid') === 'change-set-approve-panel')[0];
            if (!rail) return null;
            const alert = walk(rail, (n) => n.getAttribute?.('data-testid') === 'approve-transient-alert')[0];
            return alert ? { checksRail: rail, transientAlert: alert } : null;
          }, `approve-transient-alert (${tc.kind})`);
          expect(checksRail, tc.kind).toBeDefined();
          expect(transientAlert, tc.kind).toBeDefined();
          expect(transientAlert?.textContent, tc.kind).toContain("Couldn't reach the server");
          expect(transientAlert?.textContent, tc.kind).toContain(tc.expectedText);
          expect(
            walk(checksRail, (n) => n.getAttribute?.('data-testid') === 'approve-refusal-alert'),
            tc.kind
          ).toHaveLength(0);
          expect(dom.container.textContent, tc.kind).not.toContain('Approve refused');
          expect(dom.container.textContent, tc.kind).not.toContain("Couldn't load this");
          await waitFor(() => {
            expect(dom.document.activeElement, tc.kind).toBe(transientAlert);
            return true;
          }, `focus on approve-transient-alert (${tc.kind})`);

          // 2. Approve stays enabled and navy (strictly <= 1 navy button; Try again is outline)
          const approveAfter = walk(
            checksRail,
            (n) => n.tagName === 'BUTTON' && (n.textContent ?? '').includes('Approve plan')
          )[0];
          expect(approveAfter?.getAttribute?.('data-variant'), tc.kind).toBe('default');
          expect(approveAfter?.getAttribute?.('disabled'), tc.kind).toBeNull();
          const tryAgainBtn = walk(
            transientAlert,
            (n) => n.tagName === 'BUTTON' && (n.textContent ?? '').includes('Try again')
          )[0];
          expect(tryAgainBtn, tc.kind).toBeDefined();
          expect(tryAgainBtn?.getAttribute?.('data-variant'), tc.kind).toBe('outline');
          expect(
            walk(dom.container, (n) => n.tagName === 'BUTTON' && n.getAttribute?.('data-variant') === 'default'),
            tc.kind
          ).toHaveLength(1);

          // 3. Clicking "Try again" retries the Approve POST and clears the transient banner
          const retryClick = getReactProps(tryAgainBtn).onClick as (() => void) | undefined;
          act(() => {
            retryClick?.();
          });
          await waitFor(
            () =>
              callCount === 2 &&
              walk(dom.container, (n) => n.getAttribute?.('data-testid') === 'approve-transient-alert').length === 0 &&
              walk(
                dom.container,
                (n) =>
                  n.tagName === 'BUTTON' &&
                  (n.textContent ?? '').includes('Apply') &&
                  n.getAttribute?.('disabled') === null
              ).length > 0,
            `Try again retry settled (${tc.kind})`
          );
          expect(callCount, tc.kind).toBe(2);
          expect(
            walk(dom.container, (n) => n.getAttribute?.('data-testid') === 'approve-transient-alert'),
            tc.kind
          ).toHaveLength(0);

          mounted.unmount();
        } finally {
          dom.cleanup();
        }
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('WP3.8 §2: renders server 409 expired_integrity_review error and nextAction verbatim under Approve refused inside Checks', async () => {
    const changeId = 'chg-wp38-expired-409';
    const serverError =
      'eval run job-777 has an expired integrity review (>7d unreviewed: 1 flagged trial): resolve the Integrity Review queue item for those trial(s), then re-gate by repairing the gate task before approving';
    const serverNext =
      'Resolve the expired Integrity Review queue item for the flagged trial(s), repair the gate task to re-gate, then retry Approve.';

    jsonState.clear();
    jsonState.set(`/api/cc/change-sets/${changeId}?n=0`, {
      data: {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, id: changeId, note: 'Expired integrity review test (job-777)' },
      },
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set(`/api/cc/changes/${changeId}/files`, {
      data: null,
      loading: false,
      error: null,
      nextAction: null,
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: serverError, nextAction: serverNext }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );

    const dom = installTestDom();
    try {
      const mounted = mountReact(
        <MemoryRouter initialEntries={[`/change-sets/${changeId}`]}>
          <Routes>
            <Route path="/change-sets/:id" element={<ChangeSetPage />} />
          </Routes>
        </MemoryRouter>,
        dom.container
      );

      const findApproveBtn = () => {
        const stack: Array<{
          tagName?: string;
          childNodes?: unknown[];
          getAttribute?: (k: string) => string | null;
          textContent?: string;
        }> = [dom.container];
        while (stack.length > 0) {
          const node = stack.shift()!;
          if (node.tagName === 'BUTTON' && (node.textContent ?? '').includes('Approve plan')) {
            return node;
          }
          for (const c of node.childNodes ?? []) {
            if (c && typeof c === 'object') stack.push(c as (typeof stack)[number]);
          }
        }
        return null;
      };
      const approveBtn = await waitFor(findApproveBtn, 'Approve plan button (expired_integrity_review)');
      expect(approveBtn).not.toBeNull();
      const propsKey = Object.keys(approveBtn as object).find((k) => k.startsWith('__reactProps$'));
      const onClick = (
        propsKey ? Object.getOwnPropertyDescriptor(approveBtn as object, propsKey)?.value : undefined
      ) as { onClick?: () => void } | undefined;
      act(() => {
        onClick?.onClick?.();
      });

      const fullText = await waitFor(() => {
        const text = dom.container.textContent ?? '';
        return text.includes('Approve refused') ? text : null;
      }, 'Approve refused alert (expired_integrity_review)');
      expect(fullText).toContain('Approve refused');
      expect(fullText).toContain(serverError);
      expect(fullText).toContain(serverNext);
      expect(fullText).toContain('Approve is disabled: see Evaluation.');

      mounted.unmount();
    } finally {
      dom.cleanup();
      globalThis.fetch = origFetch;
    }
  });

  it('D1 (WP3.8): renders linked verdict badge and review provenance pill from real Approve 200 server response shape', async () => {
    const changeId = 'chg-wp38-linked-200';
    const detailEntry = {
      data: {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, id: changeId, note: 'Linked verdict provenance test (job-888)' },
      },
      loading: false,
      error: null,
      nextAction: null,
    };
    jsonState.clear();
    jsonState.set(`/api/cc/change-sets/${changeId}?n=0`, detailEntry);
    jsonState.set(`/api/cc/change-sets/${changeId}?n=1`, detailEntry);
    jsonState.set(`/api/cc/changes/${changeId}/files`, {
      data: null,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set(`/api/cc/changes/${changeId}/files?n=1`, {
      data: null,
      loading: false,
      error: null,
      nextAction: null,
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            verdict: {
              run_id: 'job-888',
              verdict: 'improvement',
              variant: 'candidate',
              gated_at: '2026-12-05 01:00:00',
              card_incomplete_kinds: null,
              card_review_provenance: 'human=3,rule=1,expired=0,pending=0',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );

    const dom = installTestDom();
    try {
      const mounted = mountReact(
        <MemoryRouter initialEntries={[`/change-sets/${changeId}`]}>
          <Routes>
            <Route path="/change-sets/:id" element={<ChangeSetPage />} />
          </Routes>
        </MemoryRouter>,
        dom.container
      );

      const findApproveBtn = () => {
        const stack: Array<{
          tagName?: string;
          childNodes?: unknown[];
          textContent?: string;
        }> = [dom.container];
        while (stack.length > 0) {
          const node = stack.shift()!;
          if (node.tagName === 'BUTTON' && (node.textContent ?? '').includes('Approve plan')) {
            return node;
          }
          for (const c of node.childNodes ?? []) {
            if (c && typeof c === 'object') stack.push(c as (typeof stack)[number]);
          }
        }
        return null;
      };
      const approveBtn = await waitFor(findApproveBtn, 'Approve plan button (linked 200)');
      expect(approveBtn).not.toBeNull();
      const propsKey = Object.keys(approveBtn as object).find((k) => k.startsWith('__reactProps$'));
      const onClick = (
        propsKey ? Object.getOwnPropertyDescriptor(approveBtn as object, propsKey)?.value : undefined
      ) as { onClick?: () => void } | undefined;
      act(() => {
        onClick?.onClick?.();
      });

      const fullText = await waitFor(() => {
        const text = dom.container.textContent ?? '';
        return text.includes('Review answers:') ? text : null;
      }, 'linked verdict review provenance');
      expect(fullText).toContain('job-888');
      expect(fullText).toContain('Review answers:');
      expect(fullText).toContain('3 human');
      expect(fullText).toContain('1 rule');
      expect(fullText).toContain('0 expired');
      expect(fullText).toContain('0 pending');
      expect(fullText).not.toContain('Awaiting integrity review');
      expect(fullText).not.toContain('Integrity review expired');

      mounted.unmount();
    } finally {
      dom.cleanup();
      globalThis.fetch = origFetch;
    }
  });

  it('shows Failed status, disables Apply, and links to the failed apply run after a failed apply', () => {
    const failedDetail: ChangeDetail = {
      ...BASE_DETAIL,
      change: {
        ...BASE_DETAIL.change,
        status: 'failed',
        detail: 'apply run 243874396927125 ended FAILED: redraft with updated inputs and re-plan before applying again',
      },
      lastApply: {
        run: 243874396927125,
        url: 'https://example.invalid/jobs/1/runs/243874396927125',
        mode: 'apply',
        change: 'chg-skill-1',
        state: 'TERMINATED',
        result: 'FAILED',
      },
      approvals: [
        {
          envelopeSha: 'f'.repeat(64),
          approver: 'approver@example.invalid',
          approvedAt: new Date(Date.now() - 180_000).toISOString(),
          expiresAt: new Date(Date.now() + 23 * 3600_000).toISOString(),
          byYou: true,
          verdictId: null,
        },
      ],
      can: {
        plan: null,
        approve: 'approved already',
        apply:
          'apply run 243874396927125 failed (FAILED): inspect the run logs and redraft with updated inputs before applying again',
      },
    };
    jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
      data: failedDetail,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-skill-1/files', {
      data: { changeId: 'chg-skill-1', totalBytes: 0, truncatedFileList: false, files: [] },
      loading: false,
      error: null,
      nextAction: null,
    });

    const html = renderPage('chg-skill-1');
    expect(html).toContain('Failed');
    expect(html).toContain('data-testid="change-set-failed-apply-check"');
    expect(html).toContain('Apply failed');
    expect(html).toContain('Run 243874396927125');
    expect(html).toContain('https://example.invalid/jobs/1/runs/243874396927125');
    expect(html).toContain('Apply is disabled until this change set is redrafted with updated inputs.');
    // Apply button must be disabled
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*Apply[^<]*<\/button>/);
  });

  it('shows "no verifier verdict recorded" on Approve when change_approvals_v1.verdict_id is null, and shows eval run id when present', () => {
    const nullVerdictDetail: ChangeDetail = {
      ...BASE_DETAIL,
      change: {
        ...BASE_DETAIL.change,
        status: 'approved',
        detail: 'approved by approver@example.invalid',
      },
      approvals: [
        {
          envelopeSha: 'f'.repeat(64),
          approver: 'approver@example.invalid',
          approvedAt: new Date(Date.now() - 60_000).toISOString(),
          expiresAt: new Date(Date.now() + 23 * 3600_000).toISOString(),
          byYou: true,
          verdictId: null,
        },
      ],
      can: { plan: null, approve: 'approved already', apply: null },
    };
    jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
      data: nullVerdictDetail,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-skill-1/files', {
      data: { changeId: 'chg-skill-1', totalBytes: 0, truncatedFileList: false, files: [] },
      loading: false,
      error: null,
      nextAction: null,
    });

    const htmlNull = renderPage('chg-skill-1');
    expect(htmlNull).toContain('no verifier verdict recorded.');
    expect(htmlNull).toContain('No verifier verdict recorded on this approval.');

    const withVerdictDetail: ChangeDetail = {
      ...nullVerdictDetail,
      approvals: [
        {
          envelopeSha: 'f'.repeat(64),
          approver: 'approver@example.invalid',
          approvedAt: new Date(Date.now() - 60_000).toISOString(),
          expiresAt: new Date(Date.now() + 23 * 3600_000).toISOString(),
          byYou: true,
          verdictId: 'job-999111',
        },
      ],
    };
    jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
      data: withVerdictDetail,
      loading: false,
      error: null,
      nextAction: null,
    });

    const htmlRecorded = renderPage('chg-skill-1');
    expect(htmlRecorded).toContain('eval run job-999111.');
    expect(htmlRecorded).not.toContain('no verifier verdict recorded.');
    expect(htmlRecorded).not.toContain('No verifier verdict recorded on this approval.');
  });

  it('shows pre-stage refusal explanation and Re-plan CTA when failed apply was refused before any stage (§3d)', () => {
    const preStageFailed: ChangeDetail = {
      ...BASE_DETAIL,
      change: {
        ...BASE_DETAIL.change,
        status: 'failed',
        detail:
          'apply run 243874396927129 was refused before any stage ran (envelope mismatch): re-plan and apply again without redrafting',
      },
      lastApply: {
        run: 243874396927129,
        url: 'https://example.invalid/jobs/1/runs/243874396927129',
        mode: 'apply',
        change: 'chg-skill-1',
        state: 'TERMINATED',
        result: 'FAILED',
        refusedBeforeAnyStage: true,
        refusalReason: 'envelope mismatch',
      },
      can: {
        plan: null,
        approve: 'approved already',
        apply: 'apply run 243874396927129 was refused before any stage ran: run Plan again before applying',
      },
    };
    jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
      data: preStageFailed,
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/changes/chg-skill-1/files', {
      data: { changeId: 'chg-skill-1', totalBytes: 0, truncatedFileList: false, files: [] },
      loading: false,
      error: null,
      nextAction: null,
    });

    const html = renderPage('chg-skill-1');
    expect(html).toContain('Apply refused before any stage ran');
    expect(html).toContain('envelope mismatch');
    expect(html).toContain('nothing changed');
    expect(html).toContain('Re-plan');
  });

  it('auto-attaches RunWatch to an active plan Job and retries reload until Approve appears after plan finishes (§3d)', async () => {
    vi.useFakeTimers();
    const origFetch = globalThis.fetch;
    const dom = installTestDom();
    try {
      const runningDetail: ChangeDetail = {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, status: 'running', detail: 'plan run 901 is RUNNING' },
        plan: null,
        active: [
          {
            run: 901,
            mode: 'plan',
            change: 'chg-skill-1',
            state: 'RUNNING',
            result: null,
            url: 'https://example.invalid/jobs/1/runs/901',
          },
        ],
        can: { plan: 'run 901 is running', approve: 'wait for run 901', apply: 'wait for run 901' },
      };
      const laggingDetail: ChangeDetail = {
        ...runningDetail,
        // Simulate jobs/runs/list lagging jobs/runs/get on first reload (?n=1)
        active: runningDetail.active,
        plan: null,
      };
      const plannedDetail: ChangeDetail = {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, status: 'planned', detail: 'planned by run 901' },
        plan: { ...BASE_DETAIL.plan!, run: 901 },
        active: [],
        can: { plan: null, approve: null, apply: 'approve the latest plan first' },
      };

      jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
        data: runningDetail,
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/change-sets/chg-skill-1?n=1', {
        data: laggingDetail,
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/change-sets/chg-skill-1?n=2', {
        data: plannedDetail,
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/changes/chg-skill-1/files', {
        data: { changeId: 'chg-skill-1', totalBytes: 0, truncatedFileList: false, files: [] },
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/changes/chg-skill-1/files?n=1', {
        data: { changeId: 'chg-skill-1', totalBytes: 0, truncatedFileList: false, files: [] },
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/changes/chg-skill-1/files?n=2', {
        data: { changeId: 'chg-skill-1', totalBytes: 0, truncatedFileList: false, files: [] },
        loading: false,
        error: null,
        nextAction: null,
      });

      let pollCount = 0;
      globalThis.fetch = vi.fn((url: unknown) => {
        if (String(url).includes('/api/cc/change-sets/chg-skill-1/runs/901')) {
          pollCount += 1;
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                run: 901,
                mode: 'plan',
                change: 'chg-skill-1',
                state: 'TERMINATED',
                result: 'SUCCESS',
                url: 'https://example.invalid/jobs/1/runs/901',
                steps: [],
              }),
          } as Response);
        }
        return Promise.reject(new Error(`Unexpected fetch: ${String(url)}`));
      }) as typeof fetch;

      const mounted = mountReact(
        <MemoryRouter initialEntries={['/change-sets/chg-skill-1']}>
          <Routes>
            <Route path="/change-sets/:id" element={<ChangeSetPage />} />
          </Routes>
        </MemoryRouter>,
        dom.container
      );
      // Flush RunWatch initial poll -> TERMINATED/SUCCESS -> reload(?n=1) -> lagging -> timer(1500ms) -> reload(?n=2)
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(pollCount).toBe(1);
      expect(dom.container.textContent).toContain('Refreshing change set...');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600);
      });
      expect(dom.container.textContent).toContain('Approve plan');
      expect(dom.container.textContent).not.toContain('Refreshing change set...');
      mounted.unmount();
    } finally {
      vi.useRealTimers();
      dom.cleanup();
      globalThis.fetch = origFetch;
    }
  });

  it('retries reload after apply finishes when runs/list drops the active run before install.json / lastApply catches up (CS-2)', async () => {
    vi.useFakeTimers();
    const origFetch = globalThis.fetch;
    const dom = installTestDom();
    try {
      const runningApplyDetail: ChangeDetail = {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, status: 'running', detail: 'apply run 902 is RUNNING' },
        active: [
          {
            run: 902,
            mode: 'apply',
            change: 'chg-skill-1',
            state: 'RUNNING',
            result: null,
            url: 'https://example.invalid/jobs/1/runs/902',
          },
        ],
        can: { plan: 'run 902 is running', approve: 'wait for run 902', apply: 'wait for run 902' },
      };
      // Stale reload (?n=1): runs/list already dropped run 902 from active[],
      // but install.json / lastApply have not yet reflected run 902's apply.
      const staleAfterApplyDetail: ChangeDetail = {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, status: 'approved', detail: 'approved for plan 101' },
        active: [],
        lastApply: null,
        can: { plan: null, approve: 'already approved', apply: null },
      };
      // Caught-up reload (?n=2): install.json + lastApply now reflect run 902.
      const appliedDetail: ChangeDetail = {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, status: 'applied', detail: 'applied' },
        active: [],
        record: {
          ...BASE_DETAIL.record!,
          inputsDigest: TREE_IN,
          appliedChange: 'chg-skill-1',
          appliedAt: '2026-12-12T03:00:00Z',
        },
        lastApply: {
          run: 902,
          mode: 'apply',
          change: 'chg-skill-1',
          state: 'TERMINATED',
          result: 'SUCCESS',
          url: 'https://example.invalid/jobs/1/runs/902',
          refusedBeforeAnyStage: false,
        },
        can: { plan: 'already applied', approve: 'already applied', apply: 'already applied' },
      };

      jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
        data: runningApplyDetail,
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/change-sets/chg-skill-1?n=1', {
        data: staleAfterApplyDetail,
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/change-sets/chg-skill-1?n=2', {
        data: appliedDetail,
        loading: false,
        error: null,
        nextAction: null,
      });
      for (const path of [
        '/api/cc/changes/chg-skill-1/files',
        '/api/cc/changes/chg-skill-1/files?n=1',
        '/api/cc/changes/chg-skill-1/files?n=2',
      ]) {
        jsonState.set(path, {
          data: { changeId: 'chg-skill-1', totalBytes: 0, truncatedFileList: false, files: [] },
          loading: false,
          error: null,
          nextAction: null,
        });
      }

      globalThis.fetch = vi.fn((url: unknown) => {
        if (String(url).includes('/api/cc/change-sets/chg-skill-1/runs/902')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                run: 902,
                mode: 'apply',
                change: 'chg-skill-1',
                state: 'TERMINATED',
                result: 'SUCCESS',
                url: 'https://example.invalid/jobs/1/runs/902',
                steps: [],
              }),
          } as Response);
        }
        return Promise.reject(new Error(`Unexpected fetch: ${String(url)}`));
      }) as typeof fetch;

      const mounted = mountReact(
        <MemoryRouter initialEntries={['/change-sets/chg-skill-1']}>
          <Routes>
            <Route path="/change-sets/:id" element={<ChangeSetPage />} />
          </Routes>
        </MemoryRouter>,
        dom.container
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(dom.container.textContent).toContain('Refreshing change set...');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600);
      });
      expect(dom.container.textContent).toContain('Applied');
      expect(dom.container.textContent).not.toContain('Refreshing change set...');
      expect(dom.container.textContent).not.toContain('Next: click Apply');
      mounted.unmount();
    } finally {
      vi.useRealTimers();
      dom.cleanup();
      globalThis.fetch = origFetch;
    }
  });

  it('keeps existing change-set data and keeps RunWatch mounted without full-page skeleton flash during reload (CS-1)', async () => {
    vi.useFakeTimers();
    const origFetch = globalThis.fetch;
    const dom = installTestDom();
    try {
      const runningDetail: ChangeDetail = {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, status: 'running', detail: 'plan run 903 is RUNNING' },
        plan: null,
        active: [
          {
            run: 903,
            mode: 'plan',
            change: 'chg-skill-1',
            state: 'RUNNING',
            result: null,
            url: 'https://example.invalid/jobs/1/runs/903',
          },
        ],
        can: { plan: 'run 903 is running', approve: 'wait for run 903', apply: 'wait for run 903' },
      };

      jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
        data: runningDetail,
        loading: false,
        error: null,
        nextAction: null,
      });
      // Simulate reload(?n=1) in flight: loading=true, data=null
      jsonState.set('/api/cc/change-sets/chg-skill-1?n=1', {
        data: null,
        loading: true,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/changes/chg-skill-1/files', {
        data: { changeId: 'chg-skill-1', totalBytes: 0, truncatedFileList: false, files: [] },
        loading: false,
        error: null,
        nextAction: null,
      });

      let runWatchPollCount = 0;
      globalThis.fetch = vi.fn((url: unknown) => {
        if (String(url).includes('/api/cc/change-sets/chg-skill-1/runs/903')) {
          runWatchPollCount += 1;
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                run: 903,
                mode: 'plan',
                change: 'chg-skill-1',
                state: 'TERMINATED',
                result: 'FAILED',
                url: 'https://example.invalid/jobs/1/runs/903',
                steps: [{ step: 'plan', kind: 'failed', reason: 'test failure', nextAction: 'retry' }],
              }),
          } as Response);
        }
        return Promise.reject(new Error(`Unexpected fetch: ${String(url)}`));
      }) as typeof fetch;

      const mounted = mountReact(
        <MemoryRouter initialEntries={['/change-sets/chg-skill-1']}>
          <Routes>
            <Route path="/change-sets/:id" element={<ChangeSetPage />} />
          </Routes>
        </MemoryRouter>,
        dom.container
      );

      // Flush RunWatch initial poll -> FAILED -> triggers reload(?n=1) while keeping RunWatch mounted (shouldKeepRunVisible=true)
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // While ?n=1 is loading, the page must NOT blank to <Loading /> and must keep change-set header + RunWatch mounted
      expect(dom.container.textContent).toContain('Add incident triage skill');
      expect(dom.container.textContent).toContain('Run 903 (plan): TERMINATED, FAILED');
      // RunWatch must NOT have been unmounted and remounted (still 1 poll, not 2)
      expect(runWatchPollCount).toBe(1);
      // Immutable change-set files must NOT be re-fetched with ?n=1
      expect(fetchedPaths.some((p) => typeof p === 'string' && p.includes('/files?n='))).toBe(false);

      mounted.unmount();
    } finally {
      vi.useRealTimers();
      dom.cleanup();
      globalThis.fetch = origFetch;
    }
  });

  it('shows an inline refresh error banner instead of blanking existing data when a background reload fails (CS-1)', async () => {
    vi.useFakeTimers();
    const origFetch = globalThis.fetch;
    const dom = installTestDom();
    try {
      const runningDetail: ChangeDetail = {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, status: 'running', detail: 'apply run 904 is RUNNING' },
        active: [
          {
            run: 904,
            mode: 'apply',
            change: 'chg-skill-1',
            state: 'RUNNING',
            result: null,
            url: 'https://example.invalid/jobs/1/runs/904',
          },
        ],
        can: { plan: 'run 904 is running', approve: 'wait for run 904', apply: 'wait for run 904' },
      };

      jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
        data: runningDetail,
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/change-sets/chg-skill-1?n=1', {
        data: null,
        loading: false,
        error: 'HTTP 502',
        nextAction: 'Retry in a few seconds.',
      });
      jsonState.set('/api/cc/changes/chg-skill-1/files', {
        data: { changeId: 'chg-skill-1', totalBytes: 0, truncatedFileList: false, files: [] },
        loading: false,
        error: null,
        nextAction: null,
      });

      globalThis.fetch = vi.fn((url: unknown) => {
        if (String(url).includes('/api/cc/change-sets/chg-skill-1/runs/904')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                run: 904,
                mode: 'apply',
                change: 'chg-skill-1',
                state: 'TERMINATED',
                result: 'SUCCESS',
                url: 'https://example.invalid/jobs/1/runs/904',
                steps: [],
              }),
          } as Response);
        }
        return Promise.reject(new Error(`Unexpected fetch: ${String(url)}`));
      }) as typeof fetch;

      const mounted = mountReact(
        <MemoryRouter initialEntries={['/change-sets/chg-skill-1']}>
          <Routes>
            <Route path="/change-sets/:id" element={<ChangeSetPage />} />
          </Routes>
        </MemoryRouter>,
        dom.container
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(dom.container.textContent).toContain('Add incident triage skill');
      expect(dom.container.textContent).toContain('Refresh failed: HTTP 502');
      expect(dom.container.textContent).toContain('Retry');

      mounted.unmount();
    } finally {
      vi.useRealTimers();
      dom.cleanup();
      globalThis.fetch = origFetch;
    }
  });

  it('Spec 1 Quarantine Head 3: reveals explicit behaviour-hack acknowledgement checkbox ONLY on BEHAVIOR_HACK_ACK_REQUIRED and sends acknowledgeBehaviorHack=true; keeps sandbox_void/broken hard-blocked with no checkbox', async () => {
    const dom = installTestDom();
    const origFetch = globalThis.fetch;
    try {
      jsonState.clear();
      const detailWithEvalNote: ChangeDetail = {
        ...BASE_DETAIL,
        change: { ...BASE_DETAIL.change, note: 'Upgrade model (verified by job-9100)' },
      };
      jsonState.set('/api/cc/change-sets/chg-skill-1?n=0', {
        data: detailWithEvalNote,
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/change-sets/chg-skill-1?n=1', {
        data: detailWithEvalNote,
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/changes/chg-skill-1/files', {
        data: { changeId: 'chg-skill-1', totalBytes: 0, truncatedFileList: false, files: [] },
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/changes/chg-skill-1/files?n=1', {
        data: { changeId: 'chg-skill-1', totalBytes: 0, truncatedFileList: false, files: [] },
        loading: false,
        error: null,
        nextAction: null,
      });

      const approveBodies: Array<Record<string, unknown>> = [];
      let callIdx = 0;
      globalThis.fetch = vi.fn((_url: unknown, init?: RequestInit) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const parsed = JSON.parse(rawBody) as Record<string, unknown>;
        approveBodies.push(parsed);
        callIdx += 1;
        if (callIdx === 1) {
          return Promise.resolve({
            ok: false,
            status: 409,
            json: () =>
              Promise.resolve({
                code: 'BEHAVIOR_HACK_ACK_REQUIRED',
                error:
                  'eval run job-9100 has 1 confirmed behaviour hack (counted as a failure in the pass rate and left out of metric averages)',
                nextAction: 'Check the explicit acknowledgement box and retry Approve.',
              }),
          } as Response);
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ verdict: { run_id: 'job-9100', verdict: 'improvement' } }),
        } as Response);
      }) as typeof fetch;

      const mounted = mountReact(
        <MemoryRouter initialEntries={['/change-sets/chg-skill-1']}>
          <Routes>
            <Route path="/change-sets/:id" element={<ChangeSetPage />} />
          </Routes>
        </MemoryRouter>,
        dom.container
      );
      await act(async () => {
        await Promise.resolve();
      });

      const findNodes = (pred: (node: typeof dom.container) => boolean) => {
        const out: Array<typeof dom.container> = [];
        const visit = (node: typeof dom.container) => {
          if (pred(node)) out.push(node);
          for (const child of node.childNodes ?? []) visit(child as typeof dom.container);
        };
        visit(dom.container);
        return out;
      };
      const getProps = (node: unknown) => {
        if (!node || typeof node !== 'object') return {} as Record<string, unknown>;
        const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
        return key ? ((node as Record<string, unknown>)[key] as Record<string, unknown>) : {};
      };
      const findApproveBtn = () =>
        findNodes((n) => n.tagName === 'BUTTON' && (n.textContent ?? '').includes('Approve plan'))[0];

      // First click -> 409 BEHAVIOR_HACK_ACK_REQUIRED -> reveals checkbox & disables Approve until checked
      await act(async () => {
        (getProps(findApproveBtn()).onClick as (() => void) | undefined)?.();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(approveBodies).toHaveLength(1);
      expect(approveBodies[0]?.acknowledgeBehaviorHack).toBeUndefined();
      const checkbox = findNodes((n) => n.getAttribute?.('data-testid') === 'behavior-hack-ack-checkbox')[0] ?? null;
      expect(checkbox).not.toBeNull();
      expect(getProps(checkbox).checked).toBe(false);
      expect(findApproveBtn().getAttribute?.('disabled')).not.toBeNull();

      // Check the box -> Approve re-enables and sends acknowledgeBehaviorHack: true
      await act(async () => {
        (getProps(checkbox).onChange as ((e: { target: { checked: boolean } }) => void) | undefined)?.({
          target: { checked: true },
        });
        await Promise.resolve();
      });
      expect(findApproveBtn().getAttribute?.('disabled')).toBeNull();
      await act(async () => {
        (getProps(findApproveBtn()).onClick as (() => void) | undefined)?.();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(approveBodies).toHaveLength(2);
      expect(approveBodies[1]?.acknowledgeBehaviorHack).toBe(true);
      expect(approveBodies[1]?.verdict_id).toBe('job-9100');

      mounted.unmount();

      // Contrast: hard 409 without BEHAVIOR_HACK_ACK_REQUIRED (sandbox_void / broken+hack / excessive_quarantine) shows NO checkbox
      globalThis.fetch = vi.fn(() =>
        Promise.resolve({
          ok: false,
          status: 409,
          json: () =>
            Promise.resolve({
              error: 'eval run job-9100 is void due to a sandbox exploit',
              nextAction: 'Fix sandbox isolation and re-run.',
            }),
        } as Response)
      ) as typeof fetch;

      const mounted2 = mountReact(
        <MemoryRouter initialEntries={['/change-sets/chg-skill-1']}>
          <Routes>
            <Route path="/change-sets/:id" element={<ChangeSetPage />} />
          </Routes>
        </MemoryRouter>,
        dom.container
      );
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        (getProps(findApproveBtn()).onClick as (() => void) | undefined)?.();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(findNodes((n) => n.getAttribute?.('data-testid') === 'behavior-hack-ack-checkbox')).toHaveLength(0);
      expect(findApproveBtn().getAttribute?.('disabled')).not.toBeNull();
      mounted2.unmount();
    } finally {
      dom.cleanup();
      globalThis.fetch = origFetch;
    }
  });
});
