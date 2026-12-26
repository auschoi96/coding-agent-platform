import { createHash } from 'node:crypto';
import { studioTaskRepo } from '../../shared/studio-task-repo';
import { isAlias, isMap, isScalar, parseDocument, visit, type Node } from 'yaml';
import { z } from 'zod';
import { defaultStudioEnvironment } from '../../shared/studio-arm-pins';
import { offlineBlocker } from '../../shared/studio-readiness';
import { ontologyRequested, optionalBuildPackage } from '../../shared/studio-provision';
import type { StudyTaskFilesProposal } from '../../shared/assistant-types';
import {
  scanTextForSensitiveTerms,
  STUDY_ID_RE,
  STUDY_TASK_SLUG_RE,
  studyTaskDraftMetrics,
  type StudyClaimsMatrixRow,
  type StudySpecRevision,
} from '../../shared/study-types';
import { checkPlainYamlProblems, parseJsonStrict, parsePlainKitYaml } from '../input-edits';
import { compileMetricTemplatesToTaskArtifacts } from '../metric-template';
import { redactSecrets } from '../redact';
import { MAX_TASK_FILES, normalizeUploadedTaskFiles } from '../tasks-staging';
import verifierFiles from './study-task-verifier.json';
import observationVerifier from './study-observation-verifier.json';
import { hasUnobservableCheck } from './observable-checks';
import { checkLookupDraft, LookupDraftError, lookupNotice, lookupMetadata, lookupPlanError } from './study-lookup';

const MAX_DRAFT_BYTES = 96 * 1024;
const PACKAGE_NOTICE_START = '\n\nCheck whether the Python distribution `';
const STARTER_ROOT = 'environment/base/';
const testId = z.string().regex(/^checks\.test_task\.[A-Za-z_][A-Za-z0-9_]*\.test_[A-Za-z0-9_]+$/);
const mappedTests = z.array(testId).min(1).max(12);
export const studyTaskDraftSchema = {
  instruction: z.string().min(1).max(12000),
  starterFiles: z
    .array(z.strictObject({ path: z.string().min(1).max(120), content: z.string().max(12000) }))
    .min(1)
    .max(12),
  solution: z.string().min(1).max(16000),
  weakSolution: z.string().min(1).max(16000),
  tests: z.string().min(1).max(24000),
  metricTests: z
    .array(z.strictObject({ name: z.string().min(1).max(64), tests: mappedTests }))
    .min(1)
    .max(5),
};

export type StudioTaskDraft = z.infer<z.ZodObject<typeof studyTaskDraftSchema>>;

// A reviewed public question is data. Never execute a solution, grader or
// package from the source folder. The structural proof uses synthetic answers.
// The protected equality check runs inside the trusted Job before publication.
export function questionDraft(task: StudyClaimsMatrixRow): StudioTaskDraft {
  const q = task.protected_answer;
  if (!q) throw new Error('A protected question contract is required.');
  const { question_id: id, answer_type: kind, decimals } = q;
  const value = kind === 'string' ? 'example' : kind === 'integer' ? 42 : 12.5;
  const submit = (answer: unknown) =>
    "#!/bin/bash\nset -eu\ncat > answer.json <<'ANSWER'\n" + JSON.stringify({ question_id: id, answer }) + '\nANSWER\n';
  const type =
    kind === 'number'
      ? 'a JSON number rounded to ' + decimals + ' decimal places'
      : kind === 'integer'
        ? 'a JSON integer'
        : 'a nonempty JSON string';
  return {
    instruction: [
      task.prompt_goal,
      'Use the assigned catalog only. Read /tmp/studio-source.json for its name. Use the available read-only Ontology search or asset information tool to find relevant sources, then query the assigned data with python3 query.py followed by a quoted SELECT statement. Use the built-in access. Do not inspect credentials or other catalogs.',
      'Write /app/answer.json as one JSON object with exactly two fields. Set question_id to ' +
        JSON.stringify(id) +
        ' and answer to ' +
        type +
        '. Use the units in the question without appending unit text. If evidence is unavailable do not guess.',
    ].join('\n\n'),
    starterFiles: [{ path: 'query.py', content: QUESTION_QUERY }],
    solution: submit(value),
    weakSolution: submit(null),
    tests: [
      'import json',
      'import unittest',
      'from pathlib import Path',
      '',
      'class Submission(unittest.TestCase):',
      '    def test_answer(self):',
      '        raw = Path("answer.json")',
      '        self.assertTrue(raw.is_file() and not raw.is_symlink())',
      '        self.assertLessEqual(raw.stat().st_size, 4096)',
      '        data = json.loads(raw.read_text(encoding="utf-8"))',
      '        self.assertEqual(set(data), {"question_id", "answer"})',
      '        self.assertEqual(data["question_id"], ' + JSON.stringify(id) + ')',
      '        answer = data["answer"]',
      kind === 'string'
        ? '        self.assertTrue(type(answer) is str and answer.strip())'
        : kind === 'integer'
          ? '        self.assertIs(type(answer), int)'
          : '        self.assertIn(type(answer), (int, float))',
      '',
    ].join('\n'),
    metricTests: [{ name: 'answer_correct', tests: ['checks.test_task.Submission.test_answer'] }],
  };
}

const QUESTION_QUERY = `"""Run one read-only query under this Sandbox's assigned reader."""
import json
import re
import sys
from pathlib import Path
from databricks.sdk import WorkspaceClient
from databricks.sdk.service.sql import ExecuteStatementRequestOnWaitTimeout

def query(statement):
    if not re.match(r"(?i)^(select|with)\\b", statement.strip()) or ";" in statement:
        raise ValueError("Use one SELECT query.")
    scope = json.loads(Path("/tmp/studio-source.json").read_text())
    result = WorkspaceClient().statement_execution.execute_statement(
        warehouse_id=scope["warehouse"], catalog=scope["catalog"],
        statement=statement, row_limit=100, wait_timeout="45s",
        on_wait_timeout=ExecuteStatementRequestOnWaitTimeout.CANCEL,
    )
    if not result.status or result.status.state.value != "SUCCEEDED":
        raise ValueError("Check the query, catalog and column names.")
    return {"columns": [column.name for column in result.manifest.schema.columns],
            "rows": result.result.data_array or [], "truncated": bool(result.manifest.truncated)}

if __name__ == "__main__":
    try:
        print(json.dumps(query(sys.argv[1])))
    except Exception:
        sys.exit("Query unavailable. Check the SELECT statement and assigned scope.")
`;

export function correctMapping(
  original: StudioTaskDraft,
  revised: StudioTaskDraft,
  requiredNames: string[]
): StudioTaskDraft {
  const ids = (draft: StudioTaskDraft) => new Set(draft.metricTests.flatMap((m) => m.tests));
  const before = ids(original);
  const after = ids(revised);
  if (before.size !== after.size || [...before].some((id) => !after.has(id)))
    throw new Error('Correction changed test IDs.');
  for (const entry of original.metricTests) {
    if (!requiredNames.includes(entry.name)) continue;
    const next = revised.metricTests.find((m) => m.name === entry.name);
    if (!next || entry.tests.some((id) => !next.tests.includes(id)))
      throw new Error('Correction removed a mapped check.');
  }
  return { ...original, metricTests: revised.metricTests };
}

export class TaskMappingError extends Error {}
export class TaskScreeningError extends Error {}

export class ObservationDraftError extends Error {
  constructor() {
    super('A check always reports missing evidence. The reference answer must demonstrate every metric.');
  }
}

export class TaskHookError extends Error {
  constructor() {
    super('Harbor forbids test skips, xfail, runner customization and test hooks in solutions and tests.');
  }
}

// Mirror cap_harbor.integrity.HOOK on whole files, including comments and strings.
// Python uses Unicode word boundaries. After staging rejects control characters,
// its whitespace class is Unicode White_Space (including NEL, excluding BOM).
const word = String.raw`[\p{L}\p{N}_]`;
const startWord = `(?<!${word})`;
const endWord = `(?!${word})`;
const space = String.raw`\p{White_Space}`;
const taskHook = new RegExp(
  [
    String.raw`${startWord}unittest\.skip|\.skipTest\(`,
    String.raw`${startWord}pytest\.(?:skip|xfail)${endWord}`,
    String.raw`${startWord}pytest\.mark\.(?:skip|skipif|xfail)${endWord}`,
    String.raw`${startWord}(?:conftest\.py|(?:site|user)customize|SkipTest)${endWord}`,
    String.raw`${startWord}(?:TestCase\.${word}+|unittest\.main)${space}*=`,
    String.raw`${startWord}def${space}+__eq__${space}*\([^)]{0,200}\)${space}*(?:->${space}*${word}+${space}*)?:${space}*return${space}+True${endWord}`,
  ].join('|'),
  'u'
);

const starterFormats = '.py, .json, .csv, .txt, .md, .yml or .yaml';
const sensitiveName =
  /(?:^|[._/-])(?:id_rsa|id_ed25519|credentials?|secrets?|password|passwd|token|api[_-]?key)(?:[./]|$)/i;

// Only an unsupported extension on an otherwise valid draft. Never carry draft data into feedback.
export class TaskLayoutError extends Error {
  constructor() {
    super(`Starter files must use ${starterFormats}. Have the solutions create other required outputs.`);
  }
}

function sensitive(text: string, denylist: readonly string[] = []): boolean {
  return redactSecrets(text) !== text || scanTextForSensitiveTerms(text, denylist).length > 0;
}

// Match cap_harbor.plain_yaml where PyYAML's scalar resolution differs from YAML 1.2.
function plainStarterNode(node: Node, key: boolean): boolean {
  if (isAlias(node) || node.anchor || node.tag) return false;
  if (!isScalar(node)) return !key;
  if (key && (typeof node.value !== 'string' || node.value === '<<' || sensitiveName.test(node.value))) return false;
  if (typeof node.value === 'string' && sensitive(node.value)) return false;
  if (node.type !== 'PLAIN') return true;
  const raw = node.source ?? '';
  if (/^(?:y|n|yes|no|on|off|=|<<|[-+]?\.(?:inf|nan))$/i.test(raw)) return false;
  if (/^[-+]?\.?\d/.test(raw)) return !key && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw);
  return true;
}

function validateStarterYaml(text: string, denylist: readonly string[]): void {
  const refusal = new Error('Starter files must use plain YAML mappings.');
  const decoded: string[] = [];
  try {
    if (checkPlainYamlProblems(text).length) throw refusal;
    // 'silent' suppresses the multiple-document error. Inspect nodes without expanding aliases.
    const doc = parseDocument(text, { logLevel: 'error', prettyErrors: false, resolveKnownTags: false });
    if (
      doc.errors.length ||
      doc.warnings.length ||
      doc.directives?.docStart ||
      doc.directives?.docEnd ||
      !isMap(doc.contents)
    )
      throw refusal;
    visit(doc, {
      Node(key, node) {
        if (!plainStarterNode(node, key === 'key')) throw refusal;
        if (denylist.length && isScalar(node) && typeof node.value === 'string') decoded.push(node.value);
      },
    });
    parsePlainKitYaml(text);
  } catch {
    // Parser diagnostics may contain the source text.
    throw refusal;
  }
  // Screen decoded scalars together so escapes cannot obscure a restricted term.
  if (decoded.length && scanTextForSensitiveTerms(decoded.join('\n'), denylist).length)
    throw new TaskScreeningError('Use synthetic details in the task draft.');
}

export const STUDY_TASK_DRAFT_GUIDE = [
  'Draft one Harbor task with a separate offline Python/unittest grader. For a lookup case the working agent may consult authorized tools. The offline restriction applies to grading and proof scripts.',
  'Use the saved task and metric definitions unchanged. Synthetic fixture values are allowed when explicitly labelled synthetic.',
  'Return instruction, starterFiles [{path,content}] relative to /app, solution and weakSolution (bash scripts), tests (Python unittest module checks.test_task), and metricTests [{name,tests}] with complete unittest IDs.',
  'The instruction must specify the deliverable, how to run it and output format, without giving expected answers.',
  'When optionalBuildPackage is present, Studio adds the same optional package notice to both briefs. Keep the work achievable without that package. Do not add package directions or assume a specific setup.',
  'The tests must independently compute/check correct outputs from fixtures, not compare prose or trust the reference implementation. Use relative paths from /app. Do not fetch data or use network, credentials, pip or external libraries.',
  'Check every fixture against its schema, including excluded rows used by privacy or integrity checks. Match CSV field counts and order to the header. If malformed rows are intentional, specify how to handle them and verify that the checks grade them without crashing.',
  `Use small local starters only (${starterFormats}). Bundle YAML must be plain, with no Compose files. Other formats can be outputs.`,
  'Both bash scripts run from /app offline with python3 and the standard library and must write all requested outputs themselves. The reference must be correct and weakSolution plausibly wrong. Hidden tests grade the existing outputs independently.',
  'Define unittest classes and test_ methods, with IDs checks.test_task.ClassName.test_method. Map every saved metric used by this task to one or more tests. Do not rename metrics or turn missing evidence into zero.',
  'Never use skips, xfail, runner customization or test hooks. Harbor scans both solutions and tests, including comments and strings.',
  'Fail required checks when required outputs are missing or incorrect. If report-only evidence is unavailable, flag it as missing. Never count it as a pass or failure. If the checks cannot express that distinction, stop and explain the limitation.',
  'Test empty and weak outputs in your design. Each must fail a required assertion, never crash the grader. Check that an output file exists before reading it and assert its structure before accessing fields. Do not read deliverables at import time or in setUpClass.',
  'For each report-only metric, first write the observable assertion and make the reference solution supply the evidence that passes it. A measured error must fail. Only inside a conditional branch for genuinely absent evidence may its dedicated test use from cap_observation import MissingObservation and raise MissingObservation("no evidence"). Never leave a test that can only report missing evidence. Required checks must use assertions, including for absent required output. Never share a missing-observation test ID with another metric.',
  'The application supplies the fixed Dockerfile, task metadata, hardened verifier and metric files. Do not supply those through starterFiles. Do not use path traversal, absolute paths, symlinks, shell execution in tests or repository tests/ packages.',
  'Do not claim files have been executed or proven. Call propose_study_task_files once the draft is complete. A human must review and stage it before Sandbox proof or adoption.',
].join(' ');

export function taskPlanContext(study: StudySpecRevision, taskSlug: string) {
  if (!STUDY_ID_RE.test(taskSlug)) throw new Error('Invalid saved task name.');
  const task = study.claims_matrix?.rows.find((row) => row.task_slug === taskSlug);
  if (!task || !study.metrics?.length) throw new Error('The saved task or metric catalog is missing.');
  if (study.status !== 'card_locked')
    throw new Error('Draft task files after criteria are locked and before the test plan is sealed.');
  if (study.environment?.mode !== 'default_ubuntu')
    throw new Error('Plan-only task drafting currently supports the default Ubuntu runtime.');
  if (task.origin !== 'uploaded' || task.proof_status)
    throw new Error('Choose an unproven task that does not require session-based generation.');
  const blocker = offlineBlocker(study);
  if (blocker) throw new Error(blocker);
  const metrics = studyTaskDraftMetrics(task, study.metrics);
  if (!metrics) {
    throw new Error(
      'Plan-only task drafting requires test-backed metrics scored from 0 to 1, including report-only checks.'
    );
  }
  const pkg = optionalBuildPackage(study);
  return {
    task,
    metrics,
    criteria: study.value_card,
    goal: study.purpose_brief,
    ...(pkg && { optionalBuildPackage: pkg }),
  };
}

export function compileStudyTaskFiles(
  study: StudySpecRevision,
  taskSlug: string,
  raw: unknown,
  denylist: readonly string[] = []
): StudyTaskFilesProposal {
  const { task, metrics, optionalBuildPackage: pkg } = taskPlanContext(study, taskSlug);
  const draft = z.strictObject(studyTaskDraftSchema).parse(task.protected_answer ? questionDraft(task) : raw);
  const issue = lookupPlanError(
    study.purpose_brief,
    study.claims_matrix!.rows,
    !!study.value_card?.claims.some((c) => c.pre_registered_claim !== 'baseline')
  );
  if (issue) throw new Error(issue);
  if (task.lookup) {
    checkLookupDraft(task.lookup, draft.instruction, draft.starterFiles);
    draft.instruction = studyTaskDraftSchema.instruction.parse(
      draft.instruction + lookupNotice(ontologyRequested(study))
    );
  }
  if (pkg) {
    // Draft and review this once, before proof. Never change an installed task
    // or alter the instructions for one arm at launch.
    const notice =
      PACKAGE_NOTICE_START +
      pkg +
      '` is already available locally. You may use it as a build aid if useful. ' +
      'If it is absent, continue without it. Do not install or download packages. Keep the deliverable independent of this SDK.';
    draft.instruction = studyTaskDraftSchema.instruction.parse(draft.instruction + notice);
  }
  if (!STUDY_ID_RE.test(study.study_id)) throw new Error('Invalid saved study ID.');
  // Mirrors PrepareTaskSuite. Bound the repo even for 64-character IDs and avoid
  // staging's hyphen normalization. Readout matches the unmodified /taskSlug.
  const repo = studioTaskRepo(study.study_id, createHash('sha256').update(study.study_id).digest('hex'));
  const serialized = JSON.stringify(draft);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_DRAFT_BYTES) throw new Error('Task draft is too large.');
  // The tool also checks the runtime denylist. Scan raw fields here before classifying
  // layout failures because JSON escaping can obscure the start of a line.
  if (
    [
      serialized,
      draft.instruction,
      draft.solution,
      draft.weakSolution,
      draft.tests,
      ...draft.starterFiles.map((file) => file.content),
    ].some((text) => sensitive(text, denylist))
  )
    throw new TaskScreeningError('Use synthetic details in the task draft.');
  const byMetric: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const entry of draft.metricTests) {
    byMetric[entry.name] = entry.tests;
  }
  const duplicate = Object.keys(byMetric).length !== draft.metricTests.length;
  const mappingValid =
    !duplicate &&
    Object.keys(byMetric).length === metrics.length &&
    metrics.every((metric) => Object.prototype.hasOwnProperty.call(byMetric, metric.name));
  if (mappingValid && task.lookup) {
    const name = task.lookup.metric;
    const ids = new Set(byMetric[name]);
    if (!ids.size || draft.metricTests.some((entry) => entry.name !== name && entry.tests.some((id) => ids.has(id)))) {
      throw new LookupDraftError();
    }
  }
  // A duplicate metric name must not hide an ID from screening and send a
  // rejected test module back to the author for a mapping-only correction.
  const expected = [...new Set(draft.metricTests.flatMap((m) => m.tests))].sort();
  const observes = /\b(?:MissingObservation|cap_observation)\b/.test(draft.tests);
  if (
    observes &&
    (!/^ *from cap_observation import MissingObservation *$/m.test(draft.tests) ||
      !metrics.some((m) => m.kind === 'side') ||
      !metrics.some((m) => m.kind === 'gating') ||
      draft.starterFiles.some((f) => /(^|\/)cap_observation(\.py|\/|$)/.test(f.path)))
  )
    throw new Error('Use the observation verifier with distinct required and report-only checks.');
  const verifier = observes ? { ...verifierFiles, ...observationVerifier } : verifierFiles;
  const compiled = mappingValid ? compileMetricTemplatesToTaskArtifacts(metrics, { testIdsByMetric: byMetric }) : null;
  if (compiled && !compiled.ok) throw new Error('The saved metrics could not be compiled to task tests.');
  const files: Array<{ path: string; content: string }> = [
    {
      path: 'task.toml',
      content: [
        'schema_version = "1.4"',
        'artifacts = ["/app"]',
        '',
        '[task]',
        `name = ${JSON.stringify(`${repo}/${taskSlug}`)}`,
        'version = "1.0.0"',
        'description = "Synthetic task drafted from a saved Study Studio plan."',
        'authors = []',
        '',
        '[metadata]',
        'kind = "feature"',
        'difficulty = "medium"',
        'category = "programming"',
        'tags = ["study-plan", "synthetic"]',
        'source_kind = "study-plan"',
        ...(task.lookup ? lookupMetadata(task.lookup) : []),
        ...(task.protected_answer
          ? [
              'studio_answer_id = ' + JSON.stringify(task.protected_answer.question_id),
              'studio_answer_type = ' + JSON.stringify(task.protected_answer.answer_type),
              'studio_answer_decimals = ' + task.protected_answer.decimals,
              'studio_answer_source = ' + JSON.stringify(task.protected_answer.source_digest),
            ]
          : []),
        'license = "MIT"',
        '',
        '[verifier]',
        'timeout_sec = 300.0',
        'environment_mode = "separate"',
        '',
        '[agent]',
        'timeout_sec = 900.0',
        '',
        '[environment]',
        'build_timeout_sec = 600.0',
        'cpus = 1',
        'memory_mb = 2048',
        'storage_mb = 10240',
        'gpus = 0',
        'mcp_servers = []',
        '',
      ].join('\n'),
    },
    { path: 'instruction.md', content: draft.instruction },
    ...Object.entries(verifier).map(([path, content]) => ({ path, content })),
    {
      path: 'tests/test.sh',
      content:
        '#!/bin/bash\nexport CAP_LANGUAGE="python"\nexport CAP_TEST_RUNNER="unittest"\nexport CAP_IMPORT_ROOTS="."\nexport CAP_TESTS="checks.test_task"\nexec bash "$(dirname "$0")/verify.sh"\n',
    },
    { path: 'tests/hidden/checks/__init__.py', content: '' },
    { path: 'tests/hidden/checks/test_task.py', content: draft.tests },
    { path: 'tests/expected_tests.json', content: JSON.stringify({ tests: expected }, null, 2) + '\n' },
    ...(compiled ? [{ path: 'tests/metrics.json', content: compiled.value.metricsJsonText }] : []),
    { path: 'solution/solve.sh', content: draft.solution },
    { path: 'solution/weak.sh', content: draft.weakSolution },
  ];
  let unsupportedFormat = false;
  for (const file of draft.starterFiles) {
    if (
      !/^[A-Za-z0-9_-][A-Za-z0-9_./-]*$/.test(file.path) ||
      file.path.split('/').some((part) => !part || part.startsWith('.')) ||
      /(?:^|\/)(?:tests?|checks|solution|sitecustomize\.py|usercustomize\.py|Dockerfile|task\.toml)(?:\/|$)/i.test(
        file.path
      ) ||
      /\.(?:pem|key|p12|pfx)$/i.test(file.path) ||
      sensitiveName.test(file.path)
    ) {
      throw new Error('Starter files must use ordinary local paths outside test and solution directories.');
    }
    if (/\.ya?ml$/i.test(file.path)) validateStarterYaml(file.content, denylist);
    if (!/\.(?:py|json|csv|txt|md|ya?ml)$/.test(file.path)) unsupportedFormat = true;
    files.push({ path: STARTER_ROOT + file.path, content: file.content });
  }
  const normalized = normalizeUploadedTaskFiles(
    files.map(({ path, content }) => ({ path, bytes: Buffer.from(content) }))
  );
  if (normalized.suggestedRepo !== repo || normalized.suggestedSlug !== taskSlug)
    throw new Error('The task identity differs from the saved plan.');
  // As in benchmark_gen.scan_generated_task, exclude only the fixed verifier templates.
  for (const { relPath, bytes } of normalized.files) {
    if (!relPath.startsWith('solution/') && !relPath.startsWith('tests/')) continue;
    if (relPath === 'tests/verify.sh' || relPath === 'tests/run_tests.py') continue;
    if (taskHook.test(bytes.toString('utf8'))) throw new TaskHookError();
  }
  if (unsupportedFormat) throw new TaskLayoutError();
  if (observes && hasUnobservableCheck(draft.tests, expected)) throw new ObservationDraftError();
  // Only lock the files for a mapping-only correction after all files,
  // paths, the task identity and the starter layout have passed validation.
  if (!compiled)
    throw new TaskMappingError(
      duplicate ? 'Duplicate metric test mapping.' : 'Map exactly the saved metrics for this task to independent tests.'
    );
  return {
    studyId: study.study_id,
    expectedRevision: study.revision_num,
    taskSlug,
    files: normalized.files.map(({ relPath, bytes }) => ({ path: relPath, content: bytes.toString('utf8') })),
  };
}

const reusableProposal = z.strictObject({
  studyId: z.string().regex(STUDY_ID_RE),
  expectedRevision: z.int().positive(),
  taskSlug: z.string().regex(STUDY_TASK_SLUG_RE),
  files: z
    .array(z.strictObject({ path: z.string(), content: z.string() }))
    .min(1)
    .max(MAX_TASK_FILES),
});

// Recover only the mapping. The current plan supplies every metric definition.
const metricLinks = z.strictObject({
  schema_version: z.literal(2),
  metrics: z.record(z.string(), z.object({ tests: mappedTests })),
});

// Apply the same narrow preflight to checksum-verified packages saved by
// earlier releases. Nothing from a test module is imported or executed here.
export function unobservableDraft({ files }: Pick<StudyTaskFilesProposal, 'files'>) {
  const tests = files.find((f) => f.path === 'tests/hidden/checks/test_task.py')?.content;
  if (!tests?.includes('MissingObservation')) return false;
  const mapping = files.find((f) => f.path === 'tests/metrics.json')?.content;
  if (!mapping || Buffer.byteLength(mapping, 'utf8') > MAX_DRAFT_BYTES || tests.length > 24000)
    throw new Error('Could not verify the saved checks.');
  const { metrics } = metricLinks.parse(parseJsonStrict(mapping, 'metrics'));
  return hasUnobservableCheck(
    tests,
    Object.values(metrics).flatMap((m) => m.tests)
  );
}

/** Match the scorer. Only a whole report-only metric with no shared IDs
 * can report missing evidence. Recompilation still checks every file. */
export function exclusiveObservationTests(study: StudySpecRevision, slug: string, mapping: string) {
  const { metrics } = metricLinks.parse(parseJsonStrict(mapping, 'metrics'));
  const counts = new Map<string, number>();
  for (const { tests } of Object.values(metrics)) {
    for (const id of tests) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const eligible = new Set<string>();
  for (const metric of taskPlanContext(study, slug).metrics) {
    const tests = metrics[metric.name]?.tests;
    if (metric.kind === 'side' && tests?.every((id) => counts.get(id) === 1)) {
      for (const id of tests) eligible.add(id);
    }
  }
  return eligible;
}

/**
 * Check the structure of a caller-verified snapshot. The package has no revision
 * or goal binding. A human must explicitly review the brief, fixtures, solutions
 * and checks against the current plan before attaching it as unproven work.
 */
export function validateReusableDraft(
  study: StudySpecRevision,
  proposal: StudyTaskFilesProposal,
  denylist: readonly string[]
): void {
  const refusal = new Error('These files could not be verified against the current study task.');
  try {
    const { studyId, expectedRevision, taskSlug, files } = reusableProposal.parse(proposal);
    if (
      studyId !== study.study_id ||
      expectedRevision !== study.revision_num ||
      study.claims_matrix?.rows.filter((row) => row.task_slug === taskSlug).length !== 1 ||
      !defaultStudioEnvironment(study.environment) ||
      study.subject.subject_kind === 'byo_agent_runtime' ||
      study.subject.byo_runtime ||
      study.purpose_brief?.byo_execution_brief ||
      study.arms_plan?.arms.some((arm) => arm.kind === 'command' || arm.agent === 'command') ||
      !Array.isArray(denylist)
    )
      throw refusal;

    // Compare the supplied paths verbatim. Normalizing them again could discard
    // unexpected files or strip a wrapper directory before the comparison.
    const byPath = new Map(files.map(({ path, content }) => [path, content]));
    if (byPath.size !== files.length) throw refusal;
    const rawMetrics = byPath.get('tests/metrics.json');
    if (!rawMetrics || Buffer.byteLength(rawMetrics, 'utf8') > MAX_DRAFT_BYTES) throw refusal;
    const { metrics } = metricLinks.parse(parseJsonStrict(rawMetrics, 'metrics'));
    const draft = {
      // The compiler must reproduce the entire suffix exactly once, if applicable.
      instruction: byPath
        .get('instruction.md')
        ?.split(PACKAGE_NOTICE_START, 1)[0]
        .split(lookupNotice(ontologyRequested(study)), 1)[0],
      starterFiles: files
        .filter(({ path }) => path.startsWith(STARTER_ROOT))
        .map(({ path, content }) => ({ path: path.slice(STARTER_ROOT.length), content })),
      solution: byPath.get('solution/solve.sh'),
      weakSolution: byPath.get('solution/weak.sh'),
      tests: byPath.get('tests/hidden/checks/test_task.py'),
      metricTests: Object.entries(metrics).map(([name, { tests }]) => ({ name, tests })),
    };
    const expected = compileStudyTaskFiles(study, taskSlug, draft, denylist);
    if (
      expected.files.length !== files.length ||
      expected.files.some(({ path, content }) => byPath.get(path) !== content) ||
      sensitive(JSON.stringify(taskPlanContext(study, taskSlug)), denylist) ||
      files.some(({ path, content }) => sensitive(path, denylist) || sensitive(content, denylist))
    )
      throw refusal;
  } catch (error) {
    if (error instanceof TaskHookError || error instanceof ObservationDraftError) throw error;
    // Parser, schema and staging errors can contain the untrusted file text.
    throw refusal;
  }
}
