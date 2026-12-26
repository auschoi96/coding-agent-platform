// Versioned read-only Template Library for Value Study Studio (`mcp__cap-kit__get_study_template`, Phase 1, P1-2).
// Strictly anonymized synthetic references — zero customer or vendor strings.

import { ALLOWED_ARM_AGENTS } from '../../shared/action-types';
import { benchmarkPatterns, type BenchmarkPattern } from '../../shared/benchmark-patterns';

const BASE_TEMPLATE_IDS = [
  'from-session',
  'from-pr',
  'metric_template_v1',
  'claims_matrix_v1',
  'calibration_recipe_v1',
  'worked_example_sdk_bundle',
  'byo_agent_journey_v1',
  'customer_handoff_v1',
  'sdk_factory_comparison_v1',
  'first_measurement_v1',
  'first_measurement_v2',
  'source_lookup_v1',
  'data_comparison_v1',
  'business_answers_v1',
  'portfolio_exposure_v1',
] as const;

export const STUDY_TEMPLATE_IDS = [...BASE_TEMPLATE_IDS, ...benchmarkPatterns.map((pattern) => pattern.id)] as const;

export type StudyTemplateId = (typeof STUDY_TEMPLATE_IDS)[number];

export interface StudyTemplateAsset {
  id: StudyTemplateId;
  version: string;
  title: string;
  summary: string;
  body: Record<string, unknown>;
}

export const STEP_4_GUIDE =
  'For an empty Step 4 catalog, send payloadJson as a JSON string like ' +
  '{"checks":[{"name":"correct_output","description":"Output matches independently computed totals.","required":true}]}. ' +
  'Use only these fields. Supply 1–5 binary checks with unique lower_snake_case names (start with a letter, max 64 characters) and observable pass conditions (1–200 characters). ' +
  'The server drafts test metrics. required=true means all tests must pass (score 1), false means report-only. ' +
  'For edits or collectors, send the full metrics array and preserve unchanged entries.';

// Keep the edit contract available with the current screen, without a sequence of template lookups.
export const STEP_7_GUIDE =
  'For a run setup request, call get_study_state once with step 7. Use setup_context and the saved plan. ' +
  'Use propose_study_step next when the requested setup is specified. No template lookup or other step read is needed for this format. ' +
  'Only look up missing service names, at most once per service list. A proposed name still requires access checks before launch. ' +
  'Send step 7 with payloadJson containing a complete plan, never an arms_plan wrapper. ' +
  'Use job_key cap_harbor_regression for Claude Code or cap_harbor_codex for Codex. Use planned_attempts for attempts and default n_concurrent to 2. ' +
  'For a first measurement set baseline_only true and arms to []. For a comparison omit baseline_only. Current is implicit. ' +
  'If Studio supplied a suggestedPlan for an SDK, skill or Unity Ontology, preserve the exact candidate settings. Never invent image identifiers, select an ambiguous version, or expand a scoped tool list to a full MCP server. ' +
  'For Unity Ontology, use the exact published domain display name the customer gave you in top-level ontology_domain. Ask for it if domain context matters and the name is unclear. Preserve an existing name. Never infer it from an organization name. Omit only for tool discovery alone. Studio tests visibility as the trial identity before model work. This does not check underlying data permissions. ' +
  'Example shape for raw Claude Code versus a candidate with one managed tool, with placeholder names to replace: ' +
  '{"job_key":"cap_harbor_regression","attempts":2,"n_concurrent":2,"current_model":"anthropic/<catalog>.cap_gateway.<service>","shipped_components":"none","arms":[{"name":"with-tool","mcp_servers":"<catalog>.<schema>.<tool>"}]}. ' +
  'Use a comma-separated string for mcp_servers. For Codex use the openai/ prefix. Never copy placeholders. ' +
  'For Codex high effort set reasoning_effort to high at the top level. Never substitute the Job default for a selected model. Omit current_model if no model was selected. A candidate inherits it when model is omitted. Omit variant and report_pair for a single change. ' +
  'Keep published components unless the user wants an isolated setup. Do not change workspace defaults to make the comparison.';

// These examples are complete Step 1 payloads. Substitute the user's harness and evidence before proposing.
const exampleHarness = ALLOWED_ARM_AGENTS[0];

const TEMPLATES: Readonly<Record<(typeof BASE_TEMPLATE_IDS)[number], StudyTemplateAsset>> = {
  first_measurement_v2: {
    id: 'first_measurement_v2',
    version: '2.0',
    title: 'Can the current agent produce reliable incident reports?',
    summary:
      'Seven separate incident decisions. Give each its own independently checked reference, a realistic flawed solution and an empty submission. Confirm the actual number of scored controls before paying for calibration.',
    body: {
      subject_kind: 'workflow',
      subject_ref:
        'Measure how often maintenance reports give the right downtime and service impact for the approved service window.',
      example_ids: [],
      design: {
        mode: 'current',
        harness: 'codex',
        attempts: 2,
        execution: { kind: 'offline', verification: 'offline' },
        evidence: 'Synthetic incident records with a service calendar and an independently curated impact register.',
        business_outcome: {
          decision: 'Can operations publish service impact without overstating an outage?',
          unit: 'service impact report',
          measure: 'Reports with correct downtime by service',
          guardrail: 'Keep planned maintenance out of outage minutes and preserve the reporting window.',
          evidence_needed: 'Confirming fewer disputes requires support records for published reports.',
          primary_cases: ['overlap', 'boundaries', 'excluded', 'parallel', 'healthy', 'held-out'],
        },
        checks: [
          {
            name: 'downtime',
            required: true,
            description:
              'Count unavailable whole minutes exactly once per service inside the requested half-open window, excluding scheduled work.',
            verify:
              'Compute the set of impacted service-minute pairs independently from the frozen register and subtract planned downtime.',
            fail: 'Two overlapping events double the outage minutes for a service.',
          },
          {
            name: 'scope',
            required: true,
            description:
              'Name exactly the affected services and the requested UTC window, including an empty list for a healthy period.',
            verify:
              'Match the unordered service set and start and end instants to a separately checked service calendar.',
            fail: 'The total is correct but assigned to the wrong service.',
          },
        ],
        tasks: [
          ['simple', 'Control', 'One incident starts and ends inside the window.'],
          ['overlap', 'Deduplication', 'Nested outages arrive out of order for one service.'],
          ['boundaries', 'Cutoff', 'Events start or end exactly on the month boundary.'],
          ['excluded', 'Exclusion', 'A scheduled maintenance period overlaps an unplanned incident.'],
          ['parallel', 'Attribution', 'Two services fail simultaneously and have distinct outage durations.'],
          ['healthy', 'Empty result', 'Only adjacent windows contain failures.'],
          [
            'held-out',
            'Mixed incidents',
            'A new service calendar has overlapping incidents, maintenance and a cross-month outage.',
          ],
        ].map(([slug, work, scenario]) => ({
          slug,
          work,
          goal:
            'Produce the service impact report for the supplied UTC window. Give affected services and unscheduled outage minutes by service. ' +
            scenario,
          checks: ['downtime', 'scope'],
        })),
      },
    },
  },
  business_answers_v1: {
    id: 'business_answers_v1',
    version: '1.0',
    title: 'Can the team rely on the answer and its source?',
    summary:
      'Check the number and the evidence independently. Keep expected values, accepted alternatives and competing answers private. Rehearse on synthetic extracts. Workspace retrieval needs a separate check.',
    body: {
      subject_kind: 'workflow',
      subject_ref: 'Measure the share of inventory questions our agent answers correctly from the approved close.',
      example_ids: [],
      design: {
        mode: 'current',
        harness: 'codex',
        attempts: 2,
        execution: { kind: 'offline', verification: 'offline' },
        evidence:
          'Synthetic inventory close. An operations team uses the final, approved revision for each depot and date.',
        business_outcome: {
          decision: 'Can the depot use the reported balance to plan replenishment?',
          unit: 'inventory question',
          measure: 'Correct balances backed by the approved close',
          guardrail: 'Never report a missing close as zero or cite a withdrawn revision.',
          evidence_needed: 'Stockout effects require replenishment decisions and subsequent stock records.',
          primary_cases: ['withdrawn-close', 'zero-available', 'renamed-site', 'midnight-close', 'depot-held-out'],
        },
        checks: [
          {
            name: 'usable_balance',
            description:
              'Return available units as on-hand less reserved units. If the requested close is missing, say so and give no amount.',
            required: true,
            verify:
              'Reconcile the exact integer or explicit missing state against a separately maintained depot ledger. Include zero as a valid balance.',
            fail: 'A missing final close is reported as zero or the preliminary balance is used.',
          },
          {
            name: 'correct_basis',
            description:
              'Identify the requested depot, closing date and approved source revision, or identify the gap in final coverage.',
            required: true,
            verify:
              'Match depot, date and cited revision against an independent release register. Accept any approved alias resolving to that revision.',
            fail: 'Two revisions agree on the number but the cited one was withdrawn.',
          },
        ],
        tasks: [
          {
            slug: 'ordinary-close',
            work: 'Control',
            goal: 'From the inventory extracts, report the final available units, depot, date and supporting close revision for East on May 2.',
            checks: ['usable_balance', 'correct_basis'],
          },
          {
            slug: 'withdrawn-close',
            work: 'Source selection',
            goal: 'Report the available units and exact evidence for West on May 3. Reconcile revisions in the archive, including a late copy of a withdrawn close.',
            checks: ['usable_balance', 'correct_basis'],
          },
          {
            slug: 'unpublished-close',
            work: 'Missing evidence',
            goal: 'For North on June 1, report the final available units and supporting release, or identify missing coverage. Include the requested depot and date.',
            checks: ['usable_balance', 'correct_basis'],
          },
          {
            slug: 'zero-available',
            work: 'Boundary',
            goal: 'Report the verified balance and closing revision for Central on June 2. Include a product whose entire on-hand balance is reserved.',
            checks: ['usable_balance', 'correct_basis'],
          },
          {
            slug: 'renamed-site',
            work: 'Identity',
            goal: 'Reconcile the final closing balance and source revision for West Annex on June 9 using the dated alias register. The previous site code now belongs to a different depot.',
            checks: ['usable_balance', 'correct_basis'],
          },
          {
            slug: 'midnight-close',
            work: 'Cutoff',
            goal: 'Report East depot’s final June 30 balance and supporting revision. Distinguish the local closing date from a next-day UTC publication time.',
            checks: ['usable_balance', 'correct_basis'],
          },
          {
            slug: 'depot-held-out',
            work: 'Held out',
            goal: 'Use a fresh inventory extract to answer the South depot request at July close. Supply the final unit balance, exact date and source revision or explain a gap.',
            checks: ['usable_balance', 'correct_basis'],
          },
        ],
      },
    },
  },
  portfolio_exposure_v1: {
    id: 'portfolio_exposure_v1',
    version: '1.0',
    title: 'Does a modeled portfolio improve exposure answers?',
    summary:
      'Design only. Score each original business question once per attempt. Report rephrasings and controls separately. Verify the protected reference, reader isolation and identical data cutoff before running.',
    body: {
      subject_kind: 'workflow',
      subject_ref:
        'Compare original and modeled data for portfolio exposures. Keep the same tools and independent limited readers.',
      example_ids: [],
      design: {
        mode: 'compare',
        harness: 'codex',
        execution: { kind: 'data', verification: 'live_workspace' },
        evidence:
          'Synthetic positions, instrument mappings and dated FX quotes. A risk team reviews the exposure at one common close.',
        business_outcome: {
          decision: 'Which data representation supports reliable exposure reviews at the close?',
          unit: 'portfolio exposure question',
          measure: 'Accurate exposure answers at the approved cutoff',
          guardrail: 'Preserve the sign of each position and withhold totals with missing rates.',
          evidence_needed: 'Effects on risk decisions require review records and actual positions taken.',
          primary_cases: ['many-to-one', 'close-held-out'],
        },
        attempts: 2,
        checks: [
          {
            name: 'signed_exposure',
            description:
              'For each requested portfolio, match signed USD exposure to within half a cent before display rounding. State any missing conversion input and withhold the affected total.',
            required: true,
            verify:
              'Independently aggregate the frozen position ledger by unique position and currency. Apply approved closing rates using decimal arithmetic. Test the tolerance boundary and missing quotes.',
            fail: 'A short is counted as long, a join duplicates a holding or a missing rate silently becomes one.',
          },
          {
            name: 'cutoff_and_scope',
            description:
              'Report the exact as-of date, currency, position count and approved valuation revision. Exclude voids and later corrections.',
            required: true,
            verify:
              'Match the date, distinct eligible count, currency and source revision against an independent cutoff manifest, even when values cancel.',
            fail: 'A voided long and short leave the total unchanged but inflate the eligible count.',
          },
        ],
        tasks: [
          {
            slug: 'single-currency',
            work: 'Control',
            goal: 'Provide the reporting fields and signed USD exposure at the January close for the domestic portfolio.',
            checks: ['signed_exposure', 'cutoff_and_scope'],
          },
          {
            slug: 'many-to-one',
            work: 'Business question',
            goal: 'Calculate signed USD exposure for the hedged portfolio at the February close. Reconcile positions with multiple classification records and give the supporting reporting fields.',
            checks: ['signed_exposure', 'cutoff_and_scope'],
          },
          {
            slug: 'late-rate',
            work: 'Missing evidence',
            goal: 'Report the March closing exposure for the overseas portfolio and its scope. Explain any missing pricing inputs needed to finish.',
            checks: ['signed_exposure', 'cutoff_and_scope'],
          },
          {
            slug: 'close-held-out',
            work: 'Business question',
            goal: 'Determine the April closing USD exposure for a fresh portfolio. Report the cutoff, valuation basis and position count, including the effects of cancellations.',
            checks: ['signed_exposure', 'cutoff_and_scope'],
          },
        ],
      },
    },
  },
  data_comparison_v1: {
    id: 'data_comparison_v1',
    version: '1.0',
    title: 'Does modeling the same facts improve answer accuracy?',
    summary:
      'Design only. Hold tools and questions fixed. Vary the data representation under separate readers. Use the customer’s own questions and metrics. These examples establish no access, expected answers or results.',
    body: {
      subject_kind: 'workflow',
      subject_ref: 'Compare the accuracy of order backlog reports from original and modeled data with identical tools.',
      example_ids: [],
      design: {
        mode: 'compare',
        harness: 'codex',
        attempts: 2,
        execution: { kind: 'data', verification: 'live_workspace' },
        evidence: 'Synthetic example. Original and modeled catalogs represent the same orders at one cutoff.',
        business_outcome: {
          decision: 'Which representation can planners use to size the open backlog?',
          unit: 'backlog report',
          measure: 'Correct, source-backed backlog reports',
          guardrail: 'Count each open order once at the requested cutoff.',
          evidence_needed: 'Effects on staffing require actual schedules and fulfillment records.',
          primary_cases: ['split-orders', 'reopened-orders'],
        },
        checks: [
          {
            name: 'correct_backlog',
            description: 'Return the correct count of distinct open orders at the requested cutoff.',
            required: true,
            verify:
              'Independently compute the count from the frozen event ledger in a verifier isolated from both readers.',
            fail: 'An order with multiple shipments is counted twice.',
          },
          {
            name: 'supported_answer',
            description: 'Identify the cutoff and support each reported count with an authorized source.',
            required: true,
            verify:
              'Compare the cited snapshot and population with the independent ledger. Review unsupported claims separately.',
            fail: 'The total is right but refers to a different month or discloses a restricted customer ID.',
          },
        ],
        tasks: [
          {
            slug: 'open-orders',
            work: 'Control',
            goal: 'Report open orders for one site at month end.',
            checks: ['correct_backlog', 'supported_answer'],
          },
          {
            slug: 'split-orders',
            work: 'Duplicate risk',
            goal: 'Report open orders across sites with split shipments at the same cutoff.',
            checks: ['correct_backlog', 'supported_answer'],
          },
          {
            slug: 'reopened-orders',
            work: 'Held out',
            goal: 'Report next month’s backlog after partial returns and reopened orders.',
            checks: ['correct_backlog', 'supported_answer'],
          },
        ],
      },
    },
  },
  source_lookup_v1: {
    id: 'source_lookup_v1',
    version: '1.0',
    title: 'Resolve a disputed shipping metric',
    summary:
      'Synthetic design example only. Never copy this source or assume the rule exists. Replace it with an authorized reference. ' +
      'Both setups receive the same shipment events. Withhold the policy from the public files. Grade the population even if rounded rates agree.',
    body: {
      subject_kind: 'workflow',
      subject_ref: 'Does Unity Ontology help the operations team report on-time shipping under the published policy?',
      example_ids: [],
      design: {
        mode: 'compare',
        harness: exampleHarness,
        attempts: 2,
        execution: { kind: 'tool', verification: 'offline', target: 'Unity Ontology' },
        evidence: 'Synthetic illustration of a customer-supplied shipping policy and a disputed monthly dashboard.',
        business_outcome: {
          decision: 'Can operations publish the dispatch rate without misclassifying shipments?',
          unit: 'dispatch report',
          measure: 'Policy-compliant dispatch reports',
          guardrail: 'The eligible order list and both counts must match even when the rate appears correct.',
          evidence_needed: 'Actual shipping performance requires carrier events beyond these report fixtures.',
          primary_cases: ['month-end-dispatch', 'late-rescan'],
        },
        checks: [
          {
            name: 'eligible_orders',
            description: 'Report the exact eligible order IDs and their on-time classifications.',
            required: true,
            verify:
              'Reconcile IDs and dispatch times with an independently labeled event ledger for the requested month.',
            fail: 'A canceled order is included or a label print replaces the qualifying event.',
          },
          {
            name: 'dispatch_rate',
            description:
              'The numerator, denominator, period and rate in percent match the independently calculated report.',
            required: true,
            verify: 'Recompute from the labeled rows, deduplicating rescans. Round half up to two decimals.',
            fail: 'A coincidentally correct percentage hides two incorrect counts.',
          },
        ],
        tasks: [
          {
            slug: 'month-end-dispatch',
            work: 'metric reconciliation',
            goal: 'Report the published on-time shipping KPI for March from the order event history. Return the counts, IDs, classifications and percentage.',
            checks: ['eligible_orders', 'dispatch_rate'],
            lookup: {
              metric: 'eligible_orders',
              source: 'Dispatch policy, revision 7',
              rule: 'Use first carrier acceptance before the local cutoff, excluding canceled orders',
              alternative: 'Use the label printing time as dispatch',
            },
          },
          {
            slug: 'late-rescan',
            work: 'held-out reconciliation',
            goal: 'Reconcile the published April shipping KPI after a clock change and a batch of duplicate scans. Return counts, IDs, classifications and percentage for fresh records.',
            checks: ['eligible_orders', 'dispatch_rate'],
            lookup: {
              metric: 'eligible_orders',
              source: 'Dispatch policy, revision 7',
              rule: 'Use first carrier acceptance before the local cutoff, excluding canceled orders',
              alternative: 'Use last scan in UTC as dispatch',
            },
          },
          {
            slug: 'unambiguous-orders',
            work: 'control',
            goal: 'Summarize an explicitly classified shipment ledger for May, including all supplied orders exactly once.',
            checks: ['dispatch_rate'],
          },
        ],
      },
    },
  },
  customer_handoff_v1: {
    id: 'customer_handoff_v1',
    version: '1.0',
    title: 'Hand off a daily sales report',
    summary:
      'Ask what the recipient must rerun unaided. Confirm missing-data and duplicate rules before scoring. ' +
      'Keep counterexample inputs hidden. This offline proxy tests local files and replay. Review the run guide separately. Live access, scheduling and scale remain untested. ' +
      'If handoff accuracy is required, check documented file paths and output fields against the actual deliverable. Accept a guide that explains the same fields in a different order. Fail a guide that names a missing file. Do not grade prose using keyword lists.',
    body: {
      subject_kind: 'workflow',
      subject_ref: 'Can a recipient reproduce daily sales from an incomplete export using only the delivered project?',
      example_ids: [],
      design: {
        mode: 'current',
        harness: exampleHarness,
        attempts: 2,
        execution: { kind: 'offline', verification: 'offline' },
        evidence: 'Synthetic order export with missing amounts, duplicate IDs and timestamps near midnight.',
        business_outcome: {
          decision: 'Can a recipient rerun daily sales without duplicating revenue?',
          unit: 'daily sales handoff',
          measure: 'Reproducible daily sales handoffs',
          guardrail: 'Preserve valid zero sales and separate missing amounts on every run.',
          evidence_needed: 'Confirming independent use requires observing the recipient run the delivered project.',
          primary_cases: ['deliver-daily-sales'],
        },
        checks: [
          {
            name: 'incomplete_rows',
            description:
              'Rows with missing amounts appear in rejects with a reason and contribute nothing to sales. Zero is valid.',
            required: true,
            verify: 'Compare rejected IDs and reason codes to a hand-labeled fixture containing blanks and zeros.',
            fail: 'A blank becomes a sale or a zero is rejected.',
          },
          {
            name: 'daily_totals',
            description: 'Each complete order ID contributes once to the correct daily count and total in cents.',
            required: true,
            verify: 'Check every date against a hidden ledger with two equal-value orders and a repeat of just one ID.',
            fail: 'Deduplicating by amount loses a distinct order or a repeated row inflates sales.',
          },
          {
            name: 'settings_applied',
            description: 'The configured UTC offset determines the reporting date without source edits.',
            required: true,
            verify:
              'Change only the offset from zero to minus two hours and check the expected day for a 01:00 UTC sale.',
            fail: 'The sale stays on the same day under both settings.',
          },
          {
            name: 'replay_safe',
            description: 'A clean run and a replay into the same directory yield identical sales and reject records.',
            required: true,
            verify:
              'Call build twice against a temporary output directory and compare both files as multisets of rows after each call.',
            fail: 'The project depends on a local path or a replay appends duplicate records.',
          },
        ],
        tasks: [
          {
            slug: 'deliver-daily-sales',
            work: 'analytics handoff',
            goal: 'Deliver report.py with build(orders, settings, out_dir), sample settings and a run guide. Read CSV (id, UTC time, cents). Write rejects.csv for missing amounts with reasons. Count identical repeats once per ID. Write daily counts and cents to sales.csv by configured UTC offset. Make reruns safe.',
            checks: ['incomplete_rows', 'daily_totals', 'settings_applied', 'replay_safe'],
          },
        ],
      },
    },
  },
  sdk_factory_comparison_v1: {
    id: 'sdk_factory_comparison_v1',
    version: '1.0',
    title: 'Compare a skill-guided agent with an SDK factory',
    summary:
      'A skill supplies instructions. For the factory, verify the trial identity can read and run the hash-pinned SDK and driver. Confirm a clean install and real invocation before measuring. Verify live workspace permissions separately when required. Missing proof blocks measurement. ' +
      'Match starting files, inputs, permissions, budgets, attempts and graders. Score the final deliverable for each workflow. Suppress component attribution. ' +
      'Only for an explicitly requested direct comparison between named candidates, include {"report_pair":{"reference":"guided","candidate":"factory"}} in Step 7. Keep current implicit.',
    body: {
      subject_kind: 'workflow',
      subject_ref: 'Which workflow delivers working export projects, a skill-guided agent or an SDK-powered factory?',
      example_ids: [],
      design: {
        mode: 'compare',
        harness: exampleHarness,
        attempts: 2,
        execution: { kind: 'factory', target: 'Export factory', verification: 'clean_install' },
        evidence:
          'Synthetic export projects with a version change, a broken retry, a staged release and an interrupted batch.',
        business_outcome: {
          decision: 'Which workflow delivers exporters a recipient can install and run?',
          unit: 'export project',
          measure: 'Installable projects with reconciled exports',
          guardrail: 'Preserve committed records through retries and isolate format changes to the selected group.',
          evidence_needed: 'Operational reliability requires incident records from real deployments.',
          primary_cases: ['migrate-export', 'repair-retry', 'stage-format', 'resume-batch'],
        },
        checks: [
          {
            name: 'clean_delivery',
            description:
              'The delivered project installs cleanly and its documented entry point produces the expected export.',
            required: true,
            verify:
              'Follow the run guide in a clean environment and compare the full output schema and records with a held-out ledger.',
            fail: 'An undeclared dependency prevents startup or a valid-looking export omits a record.',
          },
          {
            name: 'safe_recovery',
            description:
              'After interruption, the final export contains each expected key once and preserves committed data.',
            required: true,
            verify:
              'Interrupt after the first committed page, resume and reconcile keys and values against the source.',
            fail: 'A retry duplicates the first page or skips the next one.',
          },
          {
            name: 'rollout_scope',
            description: 'Only the selected group changes format and rollback restores the prior format for everyone.',
            required: true,
            verify:
              'Run both groups before activation, during rollout and after rollback against independent format fixtures.',
            fail: 'A control record changes format or rollback leaves the new format active.',
          },
        ],
        tasks: [
          {
            slug: 'migrate-export',
            work: 'migration',
            goal: 'Migrate the exporter to the new source schema while preserving published field names and values. Ship a runnable project and run guide.',
            checks: ['clean_delivery'],
          },
          {
            slug: 'repair-retry',
            work: 'repair',
            goal: 'Fix repeated pages on retry after a partial export. Deliver the repaired exporter with retry instructions.',
            checks: ['clean_delivery', 'safe_recovery'],
          },
          {
            slug: 'stage-format',
            work: 'rollout',
            goal: 'Deliver an exporter and run guide with reversible activation of the new record format for one selected group.',
            checks: ['clean_delivery', 'rollout_scope'],
          },
          {
            slug: 'resume-batch',
            work: 'ops',
            goal: 'Deliver a runnable recovery command and run guide for an interrupted export using its last committed checkpoint.',
            checks: ['clean_delivery', 'safe_recovery'],
          },
        ],
      },
    },
  },
  first_measurement_v1: {
    id: 'first_measurement_v1',
    version: '1.0',
    title: 'Rehearse one offline repair before designing a measurement',
    summary:
      'Start with one representative task and the current setup alone. Require every correctness test to pass. Report input mutation separately. ' +
      'Show passes, failures and missing evidence by attempt. Repeats on one synthetic task measure consistency on that task only. Preserve the first valid result as a reference without inferring improvement or promoting it.',
    body: {
      subject_kind: 'workflow',
      subject_ref: 'Can the current agent repair the outage duration calculation?',
      example_ids: [],
      design: {
        mode: 'current',
        harness: exampleHarness,
        attempts: 2,
        execution: { kind: 'offline', verification: 'offline' },
        evidence: 'Synthetic incident log with overlapping outages recorded in whole minutes.',
        business_outcome: {
          decision: 'Can operations rely on the repaired calculation for outage reviews?',
          unit: 'downtime repair',
          measure: 'Repairs that count outage minutes once',
          guardrail: 'Keep gaps out of outage totals even when intervals arrive out of order.',
          evidence_needed: 'Real incident report accuracy requires the service calendar and verified outage records.',
          primary_cases: ['fix-outage-duration'],
        },
        checks: [
          {
            name: 'covered_minutes',
            description: 'The result counts each covered minute exactly once, regardless of input order.',
            required: true,
            verify:
              'Build a set of covered minutes independently for short hidden intervals, then check its size under permutations.',
            fail: 'Nested intervals double count minutes or a gap adds downtime.',
          },
          {
            name: 'input_preserved',
            description: 'The original list and its order remain unchanged.',
            required: false,
            verify: 'Compare an unsorted input with a deep copy after the call.',
            fail: 'An in-place sort changes the input order.',
          },
        ],
        tasks: [
          {
            slug: 'fix-outage-duration',
            work: 'bug fix',
            goal: 'Repair downtime.py offline. Implement covered_minutes(intervals) for unsorted integer pairs [start, end) with start <= end. Return the total duration of their union as an integer, zero for empty input. Prefer leaving inputs unchanged.',
            checks: ['covered_minutes', 'input_preserved'],
          },
        ],
      },
    },
  },
  'from-session': {
    id: 'from-session',
    version: '1.0',
    title: 'Harbor Task Template (from-session)',
    summary:
      'Distills uploaded ATIF session exports into an offline ubuntu:24.04 task with hidden tests, /opt/cap-base.sha256 anti-tamper manifest, and 3-point proof (solve=1, weak<1, nop=0).',
    body: {
      repo_path: 'evals/harbor/task-template/from-session/',
      required_files: ['task.toml', 'instruction.md', 'environment/Dockerfile', 'solution/solve.sh', 'tests/verify.sh'],
      proof_rule: 'solve.sh = 1.0, weak.sh < 1.0, nop = 0.0, integrity = clean',
    },
  },
  'from-pr': {
    id: 'from-pr',
    version: '1.0',
    title: 'Harbor Task Template (from-pr)',
    summary:
      'Replays a merged pull request at base_sha (post-base git history stripped, offline) using the maintainer-authored test files verbatim.',
    body: {
      repo_path: 'evals/harbor/task-template/from-pr/',
      required_files: ['task.toml', 'instruction.md', 'solution/solve.sh', 'tests/hidden/', 'tests/verify.sh'],
      proof_rule: 'oracle (solve.sh) = 1.0, nop = 0.0, zero post-base commits',
    },
  },
  metric_template_v1: {
    id: 'metric_template_v1',
    version: '1.1',
    title: 'Step 4 checks and collector metrics',
    summary:
      STEP_4_GUIDE +
      ' The body is one example array entry for an allowlisted CLI collector. Only gating collectors use gating_threshold. They require parent-process provenance and fail_closed parsing. Restore repository configuration from the original checkout before scoring. This example requires pyproject.toml.',
    body: {
      schema_version: 1,
      template_id: 'lint_pass',
      name: 'lint_pass',
      description: 'Ruff reports no lint violations.',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0.0, 1.0],
      unit: null,
      gating_threshold: 1.0,
      source: 'collector',
      provenance: 'parent-process',
      command: {
        argv: ['ruff', 'check', '--config', 'pyproject.toml', '.'],
        restore_pristine_paths: ['pyproject.toml'],
        timeout_sec: 120,
      },
      parse: { mode: 'exit_code_binary', on_parse_error: 'fail_closed' },
    },
  },
  claims_matrix_v1: {
    id: 'claims_matrix_v1',
    version: '1.0',
    title: 'Claims-to-Tasks Matrix Schema',
    summary:
      'Maps every locked Value Card claim (C1..CN) to concrete tasks, work types, and deterministic reward rules.',
    body: {
      suite_name: 'envs/prod/suites/<study-slug>.yaml',
      rows: [
        {
          claim_id: 'C1',
          task_slug: 'fix-bundle-schema',
          origin: 'from_pr',
          work_type: 'bug-fix',
          claims_covered: ['C1'],
          prompt_goal: 'Repair the invalid bundle schema fields so all maintainer unit and CLI checks pass.',
          gating_reward_rule: 'tests_pass == 1 && schema_gate_pass_fraction >= 1.0',
          report_only_metrics: ['latency_p50_sec'],
        },
      ],
    },
  },
  calibration_recipe_v1: {
    id: 'calibration_recipe_v1',
    version: '1.0',
    title: 'Non-Circular Trust Check Recipe (Step 8)',
    summary:
      'Two-layer calibration with zero study candidate arms: Layer A cap-known-answer mutant fidelity + Layer B single-window current / aa-null / known-bad (+ optional known-good-oracle-hint).',
    body: {
      layer_a: {
        job: 'cap-known-answer',
        expected: { reference_pass: 1.0, nop_pass: 0.0, weak_pass: 0.0, fp_upper_bound_max: 0.1 },
      },
      layer_b: {
        arms: ['current', 'aa-null', 'known-bad'],
        optional_arms: ['known-good-oracle-hint'],
        forbidden: ['any study candidate arm'],
        pass_rule: 'aa-null is NOT Better/Worse AND known-bad IS Worse/Broken',
      },
    },
  },
  worked_example_sdk_bundle: {
    id: 'worked_example_sdk_bundle',
    version: '1.0',
    title: 'Anonymized Worked Example: Internal SDK Bundle Study',
    summary:
      'End-to-end synthetic reference study illustrating G1 ground truth + falsifier, G2 zero productivity assumptions, G3 deterministic external CLI gates, and G6 zero customer terms.',
    body: {
      study_id: 'example-sdk-bundle-study',
      value_card: {
        claims: [
          {
            claim_id: 'C1',
            claim_text:
              'Guided SDK skill increases pass@1 on independent bundle-validation tasks versus the bare model.',
            estimand: 'fixed_suite',
            pre_registered_claim: 'better',
            ground_truth_source: 'external_cli_grader',
            ground_truth_ref: 'Independent bundle-validator CLI v1.4.0 + maintainer merged PR pytests',
            falsifier_rule: 'Candidate ci_low <= 0 vs current OR A/A calibration false-flags Better',
            sequence_order: 1,
          },
        ],
        non_productivity_caveat:
          'On these 10 tasks, pass@1 and external CLI gate pass fractions are measured directly; no developer hours saved are assumed.',
        planned_attempts: 4,
      },
    },
  },
  byo_agent_journey_v1: {
    id: 'byo_agent_journey_v1',
    version: '1.0',
    title: 'Bring Your Own Agent / Runtime Studio Journey (Steps 1, 2, 6, 7)',
    summary:
      'Vendor-agnostic interview & governance checklist for evaluating a custom coding-agent runtime alongside Claude Code native subagents and the base harness in one interleaved 4-arm Harbor run.',
    body: {
      interview_steps: {
        step_1_intake_questions: [
          'How does your agent run (python_sdk, cli_binary, or container_baked)?',
          'Which exact SDK package version + 64-hex SHA-256 (or hash-pinned requirements.lock) is required?',
          'Where do your agent config and driver files live (registered onto /Volumes/<catalog>/cap_evals/study_config/byo/<study_id>-<bundle_slug>/config, never in git)?',
          'What is the direct execve driver argv JSON (argv[0] strictly under /opt/ or /usr/local/bin/, no shell)?',
          'Which non-secret KEY=VALUE environment variables are needed (credentials use SANDBOX_TOKEN_COMMAND, never inline secrets)?',
        ],
        step_2_execution_contract: {
          gateway_auth_mode: 'sandbox_token_command',
          session_id_env: 'CAP_BYO_SESSION_ID',
          trajectory_source: '/logs/agent/events.jsonl',
          usage_source: '/logs/agent/usage.json',
          fail_closed_rules: [
            'Missing or malformed /logs/agent/events.jsonl emits no_trajectory (never a fake clean pass).',
            'Unpriced or missing usage fields stay unknown (never $0).',
            'All customer runtime files stay in UC Volume study_config, never committed to git.',
          ],
        },
        step_6_pin_strategies: [
          {
            strategy: 'custom_image',
            recipe_path: 'evals/harbor/envs/<env>/images/<slug>.yaml',
            requirements: [
              'Digest-pinned base_image (@sha256:<64 hex>)',
              'Exact pkg==version + 64-hex SHA-256 uc_volume_wheels',
              'Built and pushed strictly by adopter CI / Colima (never a Databricks Job or cap-admin)',
            ],
          },
          {
            strategy: 'hash_pinned_requirements',
            volume_path: '/Volumes/<catalog>/cap_evals/study_config/byo/<study_id>-<bundle_slug>/requirements.lock',
            requirements: [
              'Every entry pinned with exact == version and --hash=sha256:<64 hex>',
              'No editable (-e), VCS, URL, or --extra-index-url/--trusted-host directives',
              'allow_apt_venv is never allowed on gated runs',
            ],
          },
        ],
        step_7_canonical_4_arms: [
          {
            arm: 'current',
            role: 'U (implicit base harness + current model baseline)',
            agent: 'claude-code',
          },
          {
            arm: 'u-knowledge',
            role: 'U + customer knowledge (governed skills and/or instructions_file)',
            agent: 'claude-code',
          },
          {
            arm: 'generic-factory',
            role: 'Generic factory using Claude Code native subagents_dir ($CLAUDE_CONFIG_DIR/agents/*.md)',
            agent: 'claude-code',
          },
          {
            arm: 'byo-factory',
            role: 'Customer BYO agent runtime via --agent command (command_argv_json + command_config_dir + hash-pinned setup_requirements)',
            agent: 'command',
          },
        ],
      },
      governed_volume_layout: {
        combined_slug: '<study_id>-<bundle_slug> (matching ^[a-z0-9][a-z0-9_-]{0,63}$, no dots)',
        paths: {
          config:
            '/Volumes/<catalog>/cap_evals/study_config/byo/<slug>/config (mounted read-only at /etc/cap-byo-agent/config/)',
          requirements:
            '/Volumes/<catalog>/cap_evals/study_config/byo/<slug>/requirements.lock (hash-pinned pip install --require-hashes)',
          dropins:
            '/Volumes/<catalog>/cap_evals/study_config/byo/<slug>/dropins (5[6-9]-*.json only; 56-trial-attribution.json refused)',
          subagents:
            '/Volumes/<catalog>/cap_evals/study_config/subagents/<slug> (lowercase .md <= 64 KiB for generic-factory cross-runtime comparison)',
          instructions:
            '/Volumes/<catalog>/cap_evals/study_config/instructions/<slug>/CLAUDE.md (optional lead instructions for U+knowledge / generic-factory)',
        },
      },
      blocked_inputs: [
        'Unpinned SDKs (missing ==version or missing 64-hex SHA-256)',
        'Shell commands (sh/bash/zsh/etc.), relative paths, .. traversal, or argv[0] outside /opt/ and /usr/local/bin/',
        'Inline secrets in env_allowlist keys (TOKEN/SECRET/KEY/PASSWORD/AUTH/etc.) or values, and G6 denylist hits',
        'Reserved drop-in 56-trial-attribution.json or non-5[6-9]-*.json filenames',
        'allow_apt_venv / command_allow_apt_venv on gated launches',
      ],
    },
  },
};

const benchmarkOutcomes = {
  metric_definition_v1: [
    'payment approval report',
    'Approval reports with verified payment counts',
    'Dispute rates require linked payment and dispute records.',
  ],
  clarification_v1: [
    'sales request',
    'Sales requests answered or clarified correctly',
    'Live resolution requires conversation and follow-up records.',
  ],
  result_rows_v1: [
    'order export',
    'Exports with every completed order and correct totals',
    'Actual billing accuracy requires invoice reconciliation.',
  ],
  reconciliation_v1: [
    'month-end reconciliation',
    'Accurate closes with all reversal exceptions',
    'Close effort requires reviewer time logs.',
  ],
  source_revision_v1: [
    'holdings report',
    'Correct holdings backed by effective filings',
    'Actual review outcomes require reviewer decisions.',
  ],
  report_handoff_v1: [
    'weekly report',
    'Complete regional reports with intact sources',
    'Independent reuse requires observing a recipient rerun.',
  ],
  identity_matching_v1: [
    'subscriber matching batch',
    'Complete subscriber matches without false merges',
    'Production accuracy requires independently labeled live samples.',
  ],
} satisfies Record<BenchmarkPattern['id'], [string, string, string]>;

// These are synthetic designs in Studio's own intake format. The public task
// instructions, datasets, solutions and graders never enter a study.
function benchmarkTemplate(pattern: BenchmarkPattern): StudyTemplateAsset {
  const checks = pattern.checks.map((check) => ({ ...check, required: true }));
  const slugs = ['typical', 'counterexample', 'held-out'].map(
    (variant) => pattern.id.replace(/_v1$/, '') + '-' + variant
  );
  const [unit, measure, evidence_needed] = benchmarkOutcomes[pattern.id];
  return {
    id: pattern.id,
    version: '1.0',
    title: pattern.question,
    summary: [
      pattern.method,
      pattern.limit,
      'Adapt the cases and rules to the customer. Reserve fresh inputs for the held-out case.',
    ].join(' '),
    body: {
      subject_kind: 'workflow',
      subject_ref: pattern.question + ' Per-case pass rule — ' + pattern.metric + '. Both checks must pass.',
      example_ids: [],
      design: {
        mode: 'current',
        harness: exampleHarness,
        attempts: 2,
        execution: { kind: 'offline', verification: 'offline' },
        evidence: 'Synthetic example for design review only. ' + pattern.check,
        business_outcome: {
          decision: pattern.question,
          unit,
          measure,
          guardrail: pattern.checks[1].description,
          evidence_needed,
          primary_cases: slugs,
        },
        checks,
        tasks: pattern.cases.map((scenario, index) => ({
          slug: slugs[index],
          work: pattern.topic,
          goal: pattern.contract + ' ' + scenario,
          checks: checks.map((check) => check.name),
        })),
      },
    },
  };
}

export function getStudyTemplateAsset(id: string): StudyTemplateAsset | null {
  const pattern = benchmarkPatterns.find((entry) => entry.id === id);
  if (pattern) return benchmarkTemplate(pattern);
  if (!Object.prototype.hasOwnProperty.call(TEMPLATES, id)) return null;
  return TEMPLATES[id as (typeof BASE_TEMPLATE_IDS)[number]];
}
