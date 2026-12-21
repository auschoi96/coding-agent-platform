import { describe, expect, it } from 'vitest';
import { hasUnobservableCheck } from '@app/server/assistant/observable-checks';

const id = 'checks.test_task.Report.test_detail';
const imported = 'from cap_observation import MissingObservation';
const absent = 'raise MissingObservation("no evidence")';
const suite = 'class Report(unittest.TestCase):';
const method = '    def test_detail(self):';

describe('hasUnobservableCheck', () => {
  it('finds a mapped placeholder after a required check with a module-level import', () => {
    const tests = `${imported}
${suite}
    def test_total(self):
        self.assertEqual(self.total, 4)

${method}
        ${absent}`;
    const total = 'checks.test_task.Report.test_total';
    expect(hasUnobservableCheck(tests, [total, id])).toBe(true);
    expect(hasUnobservableCheck(tests, [total])).toBe(false);
  });

  it('finds a local import and unconditional absence after comments, docstrings and setup', () => {
    const tests = `${suite}
    """Checks for the report."""
${method}  # optional
        """Check the detail.
        if evidence: return
        """
        # Don't count a missing observation as zero.

        ${imported}
        message = "no # evidence; return"
        raise MissingObservation(
            message  # reason
        )`;
    expect(hasUnobservableCheck(tests, [id])).toBe(true);
  });

  it.each([
    absent,
    `${imported}; ${absent}`,
    'import cap_observation; raise cap_observation.MissingObservation()',
    'pass; raise MissingObservation',
    'raise MissingObservation("unavailable") from None',
    'raise (MissingObservation("no evidence"))',
    'raise (MissingObservation)("no evidence") from err',
    'reason: str = "missing"; raise MissingObservation(reason)',
    'reason = "no "; reason += "count"; raise MissingObservation(reason)',
    'global source; raise MissingObservation(source)',
    'unused = 3; del unused; raise MissingObservation("none")',
    'raise (\n            # no branch\n            MissingObservation("missing")\n        )',
  ])('handles a one-line method with %s', (body) => {
    const tests = `class  Report ( TestCase ) :\r\n\tdef  test_detail ( self ) -> None :  ${body}  # reason`;
    expect(hasUnobservableCheck(tests, [id])).toBe(true);
  });

  it('handles a typed local and unconditional raise in a multiline method', () => {
    expect(
      hasUnobservableCheck(
        [imported, suite, method, '        reason: str = "missing"', '        raise MissingObservation(reason)'].join(
          '\n'
        ),
        [id]
      )
    ).toBe(true);
  });

  it('keeps checking after updates, deletes and a scope declaration in a mapped body', () => {
    const tests = [
      suite,
      method,
      '        ' + imported,
      '        global evidence',
      '        temp = 0',
      '        del temp',
      '        reason = "missing "',
      '        reason += "count"',
      '        raise MissingObservation(reason)',
    ].join('\n');
    expect(hasUnobservableCheck(tests, [id])).toBe(true);
  });

  it('allows common indentation and continued imports in a snippet', () => {
    const tests = `
      from cap_observation import (
          MissingObservation,
      )
      class Report :
        def test_detail ( self ) :
          raise   MissingObservation ( "no evidence" )`;
    expect(hasUnobservableCheck(tests, [id])).toBe(true);
  });

  it.each([
    'if not result:\n    raise MissingObservation()',
    `if (\n    not result\n):\n    ${imported}\n    ${absent}\nself.check()`,
    `if not result: ${imported}; ${absent}`,
    `if result:\n    return\n${absent}`,
    `if result: return\n${absent}`,
    `return self.check()\n${absent}`,
    `try:\n    ${absent}\nexcept MissingObservation:\n    self.check()`,
    `def observe():\n    ${absent}\nself.check()`,
    'raise MissingObservation() if missing else AssertionError()',
    'raise MissingObservationError()',
    'raise ValueError() from MissingObservation()',
    'raise Other(MissingObservation())',
    `# ${absent}\nself.assertTrue(result)`,
    `example = '${absent}'\nself.assertEqual(example, result)`,
    String.raw`example = 'don\'t; raise MissingObservation() #'`,
    `r'''Example:\n${absent}\n'''\nself.check()`,
  ])('leaves conditional, ambiguous or quoted code to proof for %s', (body) => {
    const tests = [imported, suite, method, ...body.split('\n').map((line) => '        ' + line)].join('\n');
    expect(hasUnobservableCheck(tests, [id])).toBe(false);
  });

  it('checks the last definition of the method and class, including decorated members', () => {
    const unavailable = suite + '\n' + method + ' ' + absent;
    const valid = '\n' + method + ' self.assertTrue(self.detail)';
    expect(hasUnobservableCheck(unavailable + valid, [id])).toBe(false);
    expect(hasUnobservableCheck(unavailable + '\n' + suite + valid, [id])).toBe(false);
    expect(hasUnobservableCheck(suite + valid + '\n    @example\n' + method + ' ' + absent, [id])).toBe(true);
  });

  it('ignores entire example classes in strings and methods in nested or unmapped classes', () => {
    const tests = `example = """
${suite}
${method} ${absent}
"""
${suite}
    class Inner:
        def test_detail(self): ${absent}
${method} self.assertTrue(self.detail)
    def test_detail_extra(self): ${absent}
class Other(unittest.TestCase):
${method} ${absent}`;
    expect(hasUnobservableCheck(tests, [id, 'other.test_task.Other.test_detail'])).toBe(false);
    expect(hasUnobservableCheck(tests, ['checks.test_task.Other.test_detail'])).toBe(true);
    expect(hasUnobservableCheck(tests, [])).toBe(false);
  });
});
