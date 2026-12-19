import type { StudyTaskFilesProposal } from '../../shared/assistant-types';
import type { StudioDraftPreview } from '../../shared/studio-operations';
import type { StudySpecRevision } from '../../shared/study-types';
import { normalizeUploadedTaskFiles } from '../tasks-staging';
import { exclusiveObservationTests, TaskHookError, validateReusableDraft } from './study-task-files';
import standard from './study-task-verifier.json';
import observations from './study-observation-verifier.json';

const checks = 'tests/hidden/checks/test_task.py';
const conditional = /^( +)(?:self\.skipTest|raise unittest\.SkipTest)\(('[^'\\\r\n]+'|"[^"\\\r\n]+")\) *$/;
const imported = 'from cap_observation import MissingObservation';

/** A preview of an entirely new package. Original storage, assertions and
 * mappings remain untouched. Only simple, conditional, literal missing-data
 * branches can be proposed. No rejected code is executed or sent to a model. */
export function proposeObservationCopy(
  study: StudySpecRevision,
  proposal: StudyTaskFilesProposal,
  denylist: readonly string[]
): Pick<StudioDraftPreview, 'replacement' | 'files'> {
  const original = new Map(proposal.files.map((f) => [f.path, f.content]));
  const source = original.get(checks);
  if (
    !source ||
    original.size !== proposal.files.length ||
    Object.entries(standard).some(([p, c]) => original.get(p) !== c) ||
    /\r|\t|\\\n|'{3}|"{3}|\b(?:MissingObservation|cap_observation)\b/.test(source)
  )
    throw new TaskHookError();
  const lines = source.split('\n');
  const eligible = exclusiveObservationTests(study, proposal.taskSlug, original.get('tests/metrics.json') ?? '');
  // Accept only the simple top-level unittest layout emitted by Studio. A
  // helper or an ambiguous owner is never rewritten to signal an absence.
  let suite: string | undefined;
  let method: string | undefined;
  const changes: NonNullable<StudioDraftPreview['replacement']>['changes'] = [];
  const tests = lines
    .map((line, i) => {
      if (/^\S/.test(line) && !line.startsWith('#')) {
        suite = /^class (\w+)\(unittest\.TestCase\): *$/.exec(line)?.[1];
        method = undefined;
      } else if (/^ {1,4}[^ #]/.test(line)) {
        method = /^ {4}def (test_\w+)\(self\): *$/.exec(line)?.[1];
      }
      const match = conditional.exec(line);
      if (!match) return line;
      const [, indent, reason] = match;
      const parent = lines[i - 1] ?? '';
      if (
        indent.length < 8 ||
        indent.length > 80 ||
        indent.length % 4 ||
        !parent.startsWith(indent.slice(4) + 'if ') ||
        !parent.trimEnd().endsWith(':')
      )
        throw new TaskHookError();
      // Inconsistent control inputs are not an absent observation. Surface
      // the failed precondition. A broken reference must fail proof.
      const invalidControl =
        !suite &&
        !method &&
        line.trimStart().startsWith('raise unittest.SkipTest(') &&
        /\breview\b/i.test(reason) &&
        /\b(?:incomplete|disagree)\b/i.test(reason);
      if (!invalidControl && (!suite || !method || !eligible.has('checks.test_task.' + suite + '.' + method)))
        throw new TaskHookError();
      if (
        !invalidControl &&
        !/\b(absent|unknown|missing|unavailable|unobserved|unreported|unmeasured|no|not|without|unobservable|inapplicable|undefined|empty|cannot)\b/i.test(
          reason
        )
      )
        throw new TaskHookError();
      const after = invalidControl
        ? indent + 'raise AssertionError(' + reason + ')'
        : indent + imported + '\n' + indent + 'raise MissingObservation(' + reason + ')';
      changes.push({ line: i + 1, condition: parent, before: line, after });
      return after;
    })
    .join('\n');
  if (!changes.length || changes.length > 24) throw new TaskHookError();
  // An assertion-only correction has no dependency on the optional
  // observation runner. Preserve the standard pair just as compilation does.
  const usesObservations = changes.some((change) => change.after.trimStart().startsWith(imported));
  const files = proposal.files.map(({ path, content }) => ({
    path,
    content:
      path === checks
        ? tests
        : usesObservations && (path === 'tests/run_tests.py' || path === 'tests/verify.sh')
          ? observations[path]
          : content,
  }));
  // A replacement must pass every check for a new draft. Recompilation
  // requires byte parity across all other paths, including the metric map.
  validateReusableDraft(study, { ...proposal, files }, denylist);
  const normalized = normalizeUploadedTaskFiles(files.map((f) => ({ path: f.path, bytes: Buffer.from(f.content) })));
  return { files, replacement: { changes, proposedChecksum: normalized.taskChecksum } };
}
