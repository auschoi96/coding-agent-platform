import { expect, it } from 'vitest';
import { interviewQuestion } from '@/lib/interview-question';

const question = 'What result counts as a pass?';
const answers = '- All tests pass (Recommended)\n- Only the new tests pass';

it('extracts the final question and ordered answers, leaving earlier context in details', () => {
  const details = 'The task has two checks.\n\n- Existing tests\n- New tests';
  const text = `${details}\n\n**${question}**\n\n${answers}\n- A reviewer approves the fix\n`;
  expect(interviewQuestion(text)).toEqual({
    question,
    choices: ['All tests pass', 'Only the new tests pass', 'A reviewer approves the fix'],
    details,
    placeholder: 'Describe what a good result looks like…',
  });
});

it('accepts two plain answers up to 100 characters each, excluding the recommendation marker', () => {
  const first = 'a'.repeat(100);
  const second = 'b'.repeat(100);
  expect(interviewQuestion(`${question}\n- ${first} (Recommended)\n- ${second}`, true)).toMatchObject({
    question,
    choices: [first, second],
    details: '',
  });
});

it.each([
  '- All tests pass\n- Some tests pass',
  '- All tests pass\n- Some tests pass (Recommended)',
  '- All tests pass (recommended)\n- Some tests pass',
  '- All tests pass (Recommended) today\n- Some tests pass',
  '- (Recommended)\n- Some tests pass',
  '- All tests pass (Recommended)',
  `${answers} (Recommended)`,
  `${answers}\n- Third\n- Fourth`,
  `${answers}\n\nMore details.`,
  '1. All tests pass (Recommended)\n2. Some tests pass',
  '> - All tests pass (Recommended)\n> - Some tests pass',
  `- ${'a'.repeat(101)} (Recommended)\n- Some tests pass`,
])('keeps an unmatched list in the original question details: %s', (details) => {
  const result = interviewQuestion(`${question}\n\n${details}`);
  expect(result?.choices).toBeUndefined();
  expect(result?.details).toBe(details);
});

it.each([
  '[Open](/changes/example)',
  'Visit https://example.org',
  '![image](image.png)',
  '<b>Pass</b>',
  'Only **new** tests',
  '`tests`',
  '> Example',
  '"Example"',
  '“Example”',
  "Only 'pass' counts",
  '- Nested',
  '1. Numbered',
  '[x] Done',
  'First line\n  second line',
  'First line\u2028second line',
  'Only new tests\n  - Nested',
  'b'.repeat(101),
])('rejects the entire choice set when an answer is not plain and short: %s', (answer) => {
  const details = `- All tests pass (Recommended)\n- ${answer}`;
  expect(interviewQuestion(`${question}\n\n${details}`)).toEqual({ ...interviewQuestion(question), details });
});

it('keeps choices out of formatted questions and preserves unmatched replies with context', () => {
  for (const prompt of ['Which [test](/test) matters?', 'Which **test** matters?', 'Which ![test](test.png)?']) {
    expect(interviewQuestion(`${prompt}\n\n${answers}`)).toEqual({ ...interviewQuestion(prompt), details: answers });
  }
  expect(interviewQuestion(`One check failed.\n\n${question}\n\n${answers}\n  with more detail`)).toBeNull();
});

it('does not pair a list with an example, a distant question or a compound intake request', () => {
  for (const example of [`> ${question}`, `- ${question}`, `Example. ${question}`, `Context\n${question}`]) {
    expect(interviewQuestion(`${example}\n\n${answers}`)).toBeNull();
  }
  const details = `Here are some examples.\n\n${answers}`;
  expect(interviewQuestion(`${question}\n\n${details}`)).toEqual({ ...interviewQuestion(question), details });
  const intake = `What task should we use, and how should we score it?\n\n${answers}`;
  expect(interviewQuestion(intake, true)).toEqual({
    question: 'What task should we use?',
    details: intake,
    placeholder: 'Describe one task or attach a session…',
  });
});
