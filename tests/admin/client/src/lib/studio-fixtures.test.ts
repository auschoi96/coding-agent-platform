import { expect, it } from 'vitest';
import { inspectFixture, suggestedFixture } from '@/lib/studio-fixtures';

const path = 'environment/base/events.csv';
const data = [
  'cohort,service,region,route,units',
  'a,CALL,NA,north,10',
  'a,CALL,EU,south,5',
  'b,TEXT,APAC,north,9',
  'a,CALL,EU,south,3',
  'other,EU,south,32',
  'test,NA,north,22',
];

it.each(['\n', '\r\n'])('proposes a categorical insertion without changing other fields or %j endings', (eol) => {
  const file = { path, content: data.join(eol) + eol };
  const suggestion = { index: 1, column: 'service', value: 'CALL' };
  expect(inspectFixture(file)).toEqual([
    { line: 6, width: 4, expected: 5, suggestion },
    { line: 7, width: 4, expected: 5, suggestion },
  ]);
  const content = suggestedFixture(file);
  expect(content).toBe([...data.slice(0, 5), 'other,CALL,EU,south,32', 'test,CALL,NA,north,22'].join(eol) + eol);
  expect(inspectFixture({ path, content })).toEqual([]);
  expect(suggestedFixture({ path, content })).toBe(content);
});

it.each([
  ['quoted field', data.join('\n').replace('EU', '"EU,local"')],
  ['multiline field', data.join('\n').replace('EU', '"EU\nlocal"')],
  ['duplicate names', data.join('\n').replace('units', 'region')],
  ['no evidence', data.slice(0, 2).join('\n')],
  ['not a table', 'plain text\ntext,has,a,comma\n'],
  ['valid rows', data.slice(0, 5).join('\n')],
])('ignores %s', (_label, content) => {
  expect(inspectFixture({ path, content })).toEqual([]);
  expect(suggestedFixture({ path, content })).toBe(content);
});

it.each([
  ['an identifier', data.join('\n').replace('service', 'customer_id')],
  ['a policy field', data.join('\n').replace('service', 'permission')],
  ...['visibility', 'isPrivate', 'opt_out', 'consentStatus', 'category_id', 'accessRole'].map((key) => [
    key,
    data.join('\n').replace('service', key),
  ]),
  ['a tied category', data.join('\n').replace('CALL', 'TEXT')],
  ['a missing pair', [...data.slice(0, 5), 'c,EU,22'].join('\n')],
  ['an extra value', [...data.slice(0, 5), 'c,CALL,EU,west,4,5'].join('\n')],
  ['a new route', [...data.slice(0, 5), 'c,EU,west,1'].join('\n')],
])('reports %s without silently filling it', (_label, content) => {
  const issues = inspectFixture({ path, content });
  expect(issues.length).toBeGreaterThan(0);
  expect(issues.every((issue) => issue.suggestion === undefined)).toBe(true);
  expect(suggestedFixture({ path, content })).toBe(content);
});

it('leaves instructions and grader files alone', () => {
  for (const name of ['instruction.md', 'tests/hidden/checks/example.csv', 'solution/solve.sh']) {
    expect(inspectFixture({ path: name, content: data.join('\n') })).toEqual([]);
  }
});
