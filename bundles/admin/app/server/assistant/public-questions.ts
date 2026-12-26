import { z } from 'zod';
import { validProtectedAnswer, type ProtectedAnswer } from '../../shared/study-types';
import { buildStudyDocumentPrompt, parseStudyDocument } from './study-document';

// Only public inputs cross this boundary. Never let a question, an assistant
// turn or a tool result choose the reference table, readers or a SQL statement.
export const questionSet = z
  .strictObject({
    version: z.literal(1),
    total: z.int().positive().max(256),
    questions: z
      .array(
        z.strictObject({
          prompt: z.string().trim().min(1).max(440),
          protected_answer: z.custom<ProtectedAnswer>(validProtectedAnswer),
        })
      )
      .min(7)
      .max(25),
  })
  .refine(
    ({ total, questions }) =>
      total >= questions.length &&
      new Set(questions.map((q) => q.protected_answer.question_id)).size === questions.length
  );

export type QuestionSet = z.infer<typeof questionSet>;

export function questionContext(source: QuestionSet, terms: string[]) {
  const text = source.questions.map((q, index) => `${index + 1}. ${q.prompt}`).join('\n');
  return (
    '\n\nThe customer selected ' +
    source.questions.length +
    ' original questions from ' +
    source.total +
    ' eligible items. This is a matched comparison on live data. Use the data comparison template, mode compare, kind data and verification live_workspace. ' +
    'Derive the business outcome from the work. Use only answer_correct, a required comparison to the protected answer at the reviewed precision. ' +
    'Studio will bind the original wording and primary cases. Do not retype the source or request reference answers. ' +
    'For a quick first look use one fresh attempt per question per setup unless two were requested. Treat data parity as unverified and state what the score cannot establish.\n' +
    buildStudyDocumentPrompt(parseStudyDocument({ name: 'questions.txt', text }), terms, false)
  );
}

/** Keep the agent's business decision. Pin work and scoring to the reviewed import. */
export function bindQuestions(raw: unknown, source: QuestionSet) {
  const proposal = z
    .object({
      mode: z.literal('compare'),
      harness: z.enum(['codex', 'claude-code']),
      execution: z.object({ kind: z.literal('data'), verification: z.literal('live_workspace') }),
      attempts: z.int().min(1).max(2).default(1),
      evidence: z.string().trim().min(1),
      business_outcome: z.record(z.string(), z.unknown()),
    })
    .safeParse(raw);
  if (!proposal.success)
    throw new Error(
      'Use mode compare and a business_outcome for the selected data questions with live_workspace verification and one or two attempts.'
    );
  const tasks = source.questions.map((q, index) => ({
    slug: 'question-' + String(index + 1).padStart(2, '0'),
    work: 'Business question',
    goal: q.prompt,
    checks: ['answer_correct'],
  }));
  return {
    ...proposal.data,
    business_outcome: { ...proposal.data.business_outcome, primary_cases: tasks.map((t) => t.slug) },
    tasks,
    checks: [
      {
        name: 'answer_correct',
        required: true,
        description: 'The submitted answer matches the protected reference for the original question.',
        verify:
          'Check the exact question and type. Compare integers and trimmed text exactly and decimals within half a unit of the requested precision.',
        fail: 'Reject an incorrect value, a wrong question ID, a malformed answer or a missing submission.',
      },
    ],
  };
}
