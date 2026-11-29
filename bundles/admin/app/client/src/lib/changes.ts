import type { Tone } from './format';
import type { ChangeStatus } from './types';

// How a change set's status reads, on the list and its own page (M7).
export const STATUS: Record<ChangeStatus, { label: string; tone: Tone }> = {
  drafted: { label: 'drafted', tone: 'neutral' },
  running: { label: 'running', tone: 'neutral' },
  planned: { label: 'planned: approve it', tone: 'warn' },
  plan_expired: { label: 'plan expired', tone: 'warn' },
  not_approvable: { label: "can't be approved", tone: 'bad' },
  approved: { label: 'approved: apply it', tone: 'warn' },
  approval_expired: { label: 'approval expired', tone: 'warn' },
  approved_older: { label: 'an older plan approved', tone: 'warn' },
  applied: { label: 'applied', tone: 'good' },
  stale: { label: 'stale: redraft', tone: 'bad' },
  upgrade: { label: 'upgrade: plan in the notebook', tone: 'warn' },
  unreadable: { label: 'unreadable', tone: 'bad' },
};

export const short = (sha: string) => sha.slice(0, 12);

export const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
