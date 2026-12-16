// Pure B2 helpers for StudyStepProposal field-level diffs (including removals), lossless vs lossy
// editor classification, draft guardrails, dirty detection, and one-at-a-time interview progression.

import { isStudyStatusSealed } from '@/lib/studies';
import {
  isBaselineCard,
  canonicalJsonStringify,
  type StudyArmsPlan,
  type StudyClaimsMatrix,
  type StudyEnvironmentSpec,
  type StudyMetricTemplateSpec,
  type StudyPurposeBrief,
  type StudySpecRevision,
  type StudyStepProposal,
  type StudyValueCard,
} from '../../../shared/study-types';

export type StudyProposalDiffKind = 'added' | 'changed' | 'removed';

export interface StudyProposalDiffEntry {
  path: string;
  kind: StudyProposalDiffKind;
  before: unknown;
  after: unknown;
}

export interface StepEditorCapability {
  step: StudyStepProposal['step'];
  field: StudyStepProposal['field'];
  label: string;
  lossless: boolean;
  readOnlyReason?: string;
}

const STEP_EDITOR_CAPABILITIES: Record<StudyStepProposal['step'], StepEditorCapability> = {
  2: {
    step: 2,
    field: 'purpose_brief',
    label: 'Step 2 — Purpose Brief',
    lossless: true,
  },
  3: {
    step: 3,
    field: 'value_card',
    label: 'Step 3 — Value Card',
    lossless: true,
  },
  4: {
    step: 4,
    field: 'metrics',
    label: 'Step 4 — Metric Catalog',
    lossless: true,
  },
  5: {
    step: 5,
    field: 'claims_matrix',
    label: 'Step 5 — Claims Matrix',
    lossless: true,
  },
  6: {
    step: 6,
    field: 'environment',
    label: 'Step 6 — Environment & BYO Runtime',
    lossless: true,
  },
  7: {
    step: 7,
    field: 'arms_plan',
    label: 'Step 7 — Arms Plan',
    lossless: true,
  },
};

export function getStepEditorCapability(step: StudyStepProposal['step']): StepEditorCapability {
  return STEP_EDITOR_CAPABILITIES[step];
}

export function isLosslessStudioStepEditor(step: StudyStepProposal['step']): boolean {
  return STEP_EDITOR_CAPABILITIES[step].lossless;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return canonicalJsonStringify(a) === canonicalJsonStringify(b);
}

function diffValues(path: string, before: unknown, after: unknown, out: StudyProposalDiffEntry[]): void {
  if (valuesEqual(before, after)) return;

  if (before === undefined || before === null) {
    if (after !== undefined && after !== null) {
      if (isPlainRecord(after)) {
        const keys = Object.keys(after)
          .filter((k) => after[k] !== undefined)
          .sort();
        if (keys.length === 0) {
          out.push({ path, kind: 'added', before, after });
        } else {
          for (const k of keys) {
            diffValues(`${path}.${k}`, undefined, after[k], out);
          }
        }
        return;
      }
      if (Array.isArray(after)) {
        if (after.length === 0) {
          out.push({ path, kind: 'added', before, after });
        } else {
          after.forEach((item, idx) => diffValues(`${path}[${idx}]`, undefined, item, out));
        }
        return;
      }
      out.push({ path, kind: 'added', before, after });
    }
    return;
  }

  if (after === undefined || after === null) {
    if (isPlainRecord(before)) {
      const keys = Object.keys(before)
        .filter((k) => before[k] !== undefined)
        .sort();
      if (keys.length === 0) {
        out.push({ path, kind: 'removed', before, after: undefined });
      } else {
        for (const k of keys) {
          diffValues(`${path}.${k}`, before[k], undefined, out);
        }
      }
      return;
    }
    if (Array.isArray(before)) {
      if (before.length === 0) {
        out.push({ path, kind: 'removed', before, after: undefined });
      } else {
        before.forEach((item, idx) => diffValues(`${path}[${idx}]`, item, undefined, out));
      }
      return;
    }
    out.push({ path, kind: 'removed', before, after: undefined });
    return;
  }

  if (isPlainRecord(before) && isPlainRecord(after)) {
    const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort();
    for (const key of keys) {
      const hasBefore = Object.prototype.hasOwnProperty.call(before, key) && before[key] !== undefined;
      const hasAfter = Object.prototype.hasOwnProperty.call(after, key) && after[key] !== undefined;
      if (!hasBefore && !hasAfter) continue;
      if (hasBefore && !hasAfter) {
        out.push({ path: `${path}.${key}`, kind: 'removed', before: before[key], after: undefined });
      } else if (!hasBefore && hasAfter) {
        out.push({ path: `${path}.${key}`, kind: 'added', before: undefined, after: after[key] });
      } else {
        diffValues(`${path}.${key}`, before[key], after[key], out);
      }
    }
    return;
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    const maxLen = Math.max(before.length, after.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (i >= before.length) {
        out.push({ path: `${path}[${i}]`, kind: 'added', before: undefined, after: after[i] });
      } else if (i >= after.length) {
        out.push({ path: `${path}[${i}]`, kind: 'removed', before: before[i], after: undefined });
      } else {
        diffValues(`${path}[${i}]`, before[i], after[i], out);
      }
    }
    return;
  }

  out.push({ path, kind: 'changed', before, after });
}

/**
 * Computes a deterministic field-level before/after diff for a StudyStepProposal,
 * explicitly reporting additions, modifications, and removals.
 */
export function computeStudyProposalDiff(proposal: StudyStepProposal): StudyProposalDiffEntry[] {
  const out: StudyProposalDiffEntry[] = [];
  diffValues(proposal.field, proposal.before, proposal.payload, out);
  return out;
}

export function formatProposalDiffValue(value: unknown): string {
  if (value === undefined) return '(removed)';
  if (value === null) return '(empty)';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return canonicalJsonStringify(value);
  } catch {
    return '(unserializable value)';
  }
}

export type ProposalReviewCheckResult =
  | {
      ok: true;
      mode: 'editable';
      diff: StudyProposalDiffEntry[];
    }
  | {
      ok: true;
      mode: 'read_only_lossy';
      diff: StudyProposalDiffEntry[];
      reason: string;
    }
  | {
      ok: false;
      kind:
        | 'no_open_study'
        | 'unauthorized'
        | 'wrong_study'
        | 'stale_revision'
        | 'locked_step'
        | 'dirty_draft'
        | 'no_op';
      message: string;
    };

export function validateProposalAgainstOpenDraft(input: {
  proposal: StudyStepProposal;
  activeStudy: StudySpecRevision | null;
  isDirty: boolean;
  canEdit: boolean;
}): ProposalReviewCheckResult {
  const { proposal, activeStudy, isDirty, canEdit } = input;

  if (!canEdit) {
    return {
      ok: false,
      kind: 'unauthorized',
      message: 'Only workspace approvers can review and save study revisions.',
    };
  }
  if (!activeStudy) {
    return {
      ok: false,
      kind: 'no_open_study',
      message: 'Create or open a study draft in Studio before reviewing an assistant proposal.',
    };
  }
  if (proposal.studyId !== activeStudy.study_id) {
    return {
      ok: false,
      kind: 'wrong_study',
      message: `Proposal targets study "${proposal.studyId}", but the open draft is "${activeStudy.study_id}". Open the matching study first.`,
    };
  }
  if (proposal.expectedRevision !== activeStudy.revision_num) {
    return {
      ok: false,
      kind: 'stale_revision',
      message: `Proposal targets revision ${proposal.expectedRevision}, but "${activeStudy.study_id}" is now at revision ${activeStudy.revision_num}. Request a fresh proposal against the latest revision.`,
    };
  }
  if (proposal.step === 3 && activeStudy.status !== 'draft') {
    return {
      ok: false,
      kind: 'locked_step',
      message: `Value Card (Step 3) is already locked (status: ${activeStudy.status}) and cannot be modified.`,
    };
  }
  if (proposal.step >= 4 && isStudyStatusSealed(activeStudy.status)) {
    return {
      ok: false,
      kind: 'locked_step',
      message: `Study lock (Step 7) is already sealed (status: ${activeStudy.status}) and cannot be modified.`,
    };
  }

  const diff = computeStudyProposalDiff(proposal);
  if (diff.length === 0) {
    return {
      ok: false,
      kind: 'no_op',
      message: 'Proposal contains no field changes relative to the current revision.',
    };
  }

  const capability = getStepEditorCapability(proposal.step);
  if (!capability.lossless) {
    return {
      ok: true,
      mode: 'read_only_lossy',
      diff,
      reason: capability.readOnlyReason ?? 'Editor for this step is read-only for assistant proposals.',
    };
  }

  if (isDirty) {
    return {
      ok: false,
      kind: 'dirty_draft',
      message:
        'This step has unsaved local edits. Save or discard your local edits before applying an assistant proposal — proposals never overwrite dirty edits.',
    };
  }

  return { ok: true, mode: 'editable', diff };
}

export interface StudyEditorDrafts {
  purposeBrief: StudyPurposeBrief;
  valueCard: StudyValueCard;
  metrics: StudyMetricTemplateSpec[];
  claimsMatrix: StudyClaimsMatrix;
  environment: StudyEnvironmentSpec;
  armsPlan: StudyArmsPlan;
}

/**
 * Checks whether the current local draft for a given step differs from the canonical open revision.
 */
export function isStepDraftDirty(
  step: StudyStepProposal['step'],
  activeStudy: StudySpecRevision | null,
  drafts: StudyEditorDrafts,
  baselineDrafts: StudyEditorDrafts
): boolean {
  if (!activeStudy) return false;
  if (step === 2) {
    return canonicalJsonStringify(drafts.purposeBrief) !== canonicalJsonStringify(baselineDrafts.purposeBrief);
  }
  if (step === 3) {
    return canonicalJsonStringify(drafts.valueCard) !== canonicalJsonStringify(baselineDrafts.valueCard);
  }
  if (step === 4) {
    return canonicalJsonStringify(drafts.metrics) !== canonicalJsonStringify(baselineDrafts.metrics);
  }
  if (step === 5) {
    return canonicalJsonStringify(drafts.claimsMatrix) !== canonicalJsonStringify(baselineDrafts.claimsMatrix);
  }
  if (step === 6) {
    return canonicalJsonStringify(drafts.environment) !== canonicalJsonStringify(baselineDrafts.environment);
  }
  return canonicalJsonStringify(drafts.armsPlan) !== canonicalJsonStringify(baselineDrafts.armsPlan);
}

export interface StudyInterviewQuestion {
  topic:
    | 'decision'
    | 'subject'
    | 'baseline_and_comparator'
    | 'tasks_and_holdouts'
    | 'metrics'
    | 'counterexamples'
    | 'confounders'
    | 'attempts_and_spend'
    | 'data_sensitivity'
    | 'complete';
  step: number;
  question: string;
}

// Follow the saved cursor so an explicit jump in the editor is respected.
// Creation persists Step 1, even after the subject has been reviewed. Reuse
// deliberately clears that review and must stay on Step 1.
export function getNextUnansweredInterviewQuestion(study: StudySpecRevision | null): StudyInterviewQuestion {
  if (!study) return { topic: 'subject', step: 1, question: 'What work should your agent do well?' };
  const step = Math.min(10, Math.max(1, study.current_step));
  if (step === 1 && !study.subject.redaction_checked) {
    return { topic: 'data_sensitivity', step, question: 'Are these examples safe to use in this study?' };
  }
  if (step <= 2 && !study.purpose_brief?.summary.trim()) {
    return { topic: 'decision', step: 2, question: 'What would a good result look like on one real task?' };
  }
  if (step <= 2 && !study.purpose_brief?.pillars.length) {
    return { topic: 'decision', step: 2, question: 'What matters most when you check the result?' };
  }
  if (step <= 3 && !study.value_card_digest) {
    return {
      topic: 'counterexamples',
      step: 3,
      question: study.value_card?.claims.length
        ? 'Are these success criteria ready to review and lock?'
        : 'What would make a result look right but still be wrong?',
    };
  }
  if (step <= 4 && !study.metrics?.length) {
    return {
      topic: 'metrics',
      step: 4,
      question: 'Ready to turn your criteria into tests?',
    };
  }
  if (step <= 5 && !study.claims_matrix?.rows.length) {
    return {
      topic: 'tasks_and_holdouts',
      step: 5,
      question: 'Should I draft different tasks and failure cases for each requirement?',
    };
  }
  if (step <= 6 && !study.environment) {
    return { topic: 'confounders', step: 6, question: 'What does the agent need to run this task?' };
  }
  if (step <= 7) {
    const baseline = isBaselineCard(study.value_card);
    const plan = study.arms_plan;
    if (!baseline && !plan?.arms.some((arm) => arm.name.trim() !== 'current')) {
      return {
        topic: 'baseline_and_comparator',
        step: 7,
        question: 'Which setup should we compare with your current agent?',
      };
    }
    if (!plan?.attempts || (baseline && !plan.baseline_only)) {
      return { topic: 'attempts_and_spend', step: 7, question: 'How many attempts per task fit your budget?' };
    }
    return { topic: 'complete', step: 7, question: 'Is the plan ready for your final review before locking?' };
  }
  return {
    topic: 'complete',
    step,
    question:
      step === 8
        ? 'Are you ready to check that the tests catch mistakes?'
        : step === 9
          ? 'Would you like to review the run and its estimated cost?'
          : 'Which result would you like to look at first?',
  };
}
