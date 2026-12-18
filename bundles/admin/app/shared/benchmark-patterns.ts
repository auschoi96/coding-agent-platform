// Original synthetic examples. Public datasets supply design ideas only.
// Keep the gallery, editable intake and the agent's read-only templates in sync.
type Check = { name: string; description: string; verify: string; fail: string };
type Pattern = {
  id: string;
  title: string;
  href: string;
  version: string;
  topic: string;
  question: string;
  method: string;
  check: string;
  metric: string;
  contract: string;
  limit: string;
  checks: readonly [Check, Check];
  cases: readonly [string, string, string];
};

export const benchmarkPatterns = [
  {
    id: 'metric_definition_v1',
    title: 'DABstep',
    href: 'https://hub.harborframework.com/orgs/adyen/datasets/dabstep',
    version: '1.0.0',
    topic: 'Data analysis',
    question: 'Can our agent calculate our payment approval rate without double counting?',
    method: 'Turn a business definition into a calculation. Check the numerator, denominator and units separately.',
    check: 'Include retries for declined payments. Compare the rate with a hand count of unique payments.',
    metric: 'Correct payment IDs and approval percentage',
    contract:
      'From dated payment events, exclude test IDs and use the last event per payment. List eligible and approved IDs and counts. Report the approval percentage rounded half up to two decimals or unavailable if no IDs qualify.',
    limit: 'A matching percentage can hide the wrong population.',
    checks: [
      {
        name: 'payment_population',
        description: 'List every eligible payment once and identify which payments were approved.',
        verify: 'Compare both ID lists, including multiplicities, with a separately labeled register.',
        fail: 'Counting attempts doubles both counts and leaves the headline rate unchanged.',
      },
      {
        name: 'approval_rate',
        description:
          'Report approved and eligible counts and their percentage rounded to two decimals. Mark an empty population unavailable.',
        verify:
          'Divide the approved count in the register by its eligible count and round the percentage half up. Check both counts and the unit.',
        fail: 'An empty denominator is reported as zero percent.',
      },
    ],
    cases: [
      'The input contains approved, declined and test payments.',
      'Include retries with changed outcomes, equal amounts on different IDs and events out of order.',
      'Use fresh events from a day with only test transactions.',
    ],
  },
  {
    id: 'clarification_v1',
    title: 'HIL-Bench SQL Ask Human',
    href: 'https://hub.harborframework.com/orgs/scale-ai/datasets/hil-bench-sql-ask-human',
    version: '1.1.0',
    topic: 'Clarification',
    question: 'Does our agent know when to clarify a sales request before writing SQL?',
    method: 'Pair an ambiguous request with a specific one. Check for both guessing and needless questions.',
    check:
      'Compare “May sales” with “sales invoiced in May”. Expect a question only for the first. Check any totals against approved answers.',
    metric: 'Right decision and supported amount',
    contract:
      'Use a sales ledger with invoice and settlement dates and no default basis. Return ask or answer. Ask for the missing date basis without a total when ambiguous. Otherwise return the requested total in cents.',
    limit: 'A written decision can show when to ask. A live conversation needs a separate test.',
    checks: [
      {
        name: 'clarify_or_answer',
        description: 'Choose ask or answer correctly. When asking, identify the missing date basis and give no amount.',
        verify: 'Check the action and missing field against an independent decision key for each request.',
        fail: 'The agent guesses a date basis or asks despite an explicit basis.',
      },
      {
        name: 'supported_amount',
        description:
          'Return the correct cents for a resolved request. Leave the amount absent for an unresolved request.',
        verify:
          'Use a ledger independently grouped by invoice and settlement dates. Check absence separately from zero.',
        fail: 'The amount is numerically plausible but uses the wrong month or appears beside a clarification.',
      },
    ],
    cases: [
      'The request specifies sales invoiced in May. Include a payment settled in June.',
      'The request says “May sales” and the two date bases give different totals.',
      'Use a new ledger and a paraphrased request for sales settled in June. Include a May invoice.',
    ],
  },
  {
    id: 'result_rows_v1',
    title: 'BIRD Mini-Dev',
    href: 'https://hub.harborframework.com/orgs/birdsql/datasets/bird-mini-dev',
    version: '2.0.2',
    topic: 'SQL',
    question: 'Does our agent’s export count each completed order exactly once?',
    method: 'Check the returned records against a separate answer key. Accept equivalent outputs.',
    check:
      'Include orders with multiple line items. Compare the returned IDs with a hand-checked list and flag repeats.',
    metric: 'Exact match on order IDs and totals',
    contract:
      'From an order list and line items, export each completed order ID once with its line total in cents. Report zero for an order with no lines. Exclude all other orders.',
    limit: 'These checks verify the export. SQL execution needs a separate database test.',
    checks: [
      {
        name: 'order_ids',
        description: 'The export contains one row per completed order and no other orders.',
        verify: 'Compare the multiset of order IDs with a hand-labeled register, ignoring row order.',
        fail: 'A join duplicates an order or drops a completed order with no lines.',
      },
      {
        name: 'order_amounts',
        description: 'Each order total in cents includes every line exactly once. An order without lines totals zero.',
        verify: 'Reconcile each ID to an independent line ledger including equal-value lines.',
        fail: 'Two orders have swapped totals but the export grand total still agrees.',
      },
    ],
    cases: [
      'The input contains one cancelled order and several completed orders.',
      'Include repeated line amounts and two different orders with equal totals in the input.',
      'Shuffle the input and include a completed order without lines and a cancelled order with lines.',
    ],
  },
  {
    id: 'reconciliation_v1',
    title: 'Atlas Finance',
    href: 'https://hub.harborframework.com/orgs/handshake-ai/datasets/atlas-finance',
    version: '4.0.0',
    topic: 'Finance',
    question: 'Can our agent reconcile our month-end balances?',
    method: 'Separate non-negotiable errors from overall quality. A single material exception can block acceptance.',
    check: 'Include a reversed payment. Use a separate ledger calculation to verify the balance.',
    metric: 'Absolute balance error of zero cents and correct exceptions',
    contract:
      'From opening balances and signed postings, calculate closing cents by account and currency. Flag each reversal whose linked original is missing or lacks the opposite amount in that account and currency at month end. Include all postings in balances.',
    limit: 'External judge in the public benchmark. Studio checks the numbers and exceptions locally.',
    checks: [
      {
        name: 'account_balance',
        description: 'Every closing balance matches the ledger to the cent, per account and currency.',
        verify:
          'Add signed posted entries to opening balances by account and currency. Require zero absolute error for each.',
        fail: 'Offsetting errors cancel in the grand total.',
      },
      {
        name: 'exceptions',
        description: 'Flag every unmatched reversal and no matched reversal, even if balances agree.',
        verify: 'Compare exception IDs with a separate record of valid original and reversal pairs.',
        fail: 'A correct closing balance masks an unmatched reversal.',
      },
    ],
    cases: [
      'The ledger contains an ordinary payment and its matched reversal.',
      'Two unmatched reversals offset across accounts. Their combined effect is zero.',
      'A fresh ledger reuses account IDs across currencies. A reversal matches only in a different currency.',
    ],
  },
  {
    id: 'source_revision_v1',
    title: 'SkillsBench',
    href: 'https://hub.harborframework.com/orgs/benchflow/datasets/skillsbench',
    version: '2.0.1',
    topic: 'Skills and SEC reporting',
    question: 'Can our agent extract the right figures from an amended SEC filing?',
    method: 'Tie every reported value to the source version that supports it.',
    check: 'Give the agent both versions. Check each figure and citation against a reviewer’s answer key.',
    metric: 'Correct figures and supporting citations',
    contract:
      'Using the filing excerpts effective at the cutoff, report requested holdings for the specified quarter in shares with document and row IDs. Amendments replace only listed rows.',
    limit: 'Correct output alone cannot establish whether an agent used a skill.',
    checks: [
      {
        name: 'current_values',
        description: 'Report each requested holding from the latest applicable filing in the requested units.',
        verify: 'Use an independently transcribed table keyed by holding, period and effective date.',
        fail: 'A superseded amount is used or thousands are reported as individual units.',
      },
      {
        name: 'source_support',
        description: 'Each value cites a document ID and row that support it for the requested period.',
        verify: 'Resolve each citation against an independent index of acceptable source rows.',
        fail: 'A number is correct by coincidence but its citation points to a different period.',
      },
    ],
    cases: [
      'Use a single filing with quantities given in thousands.',
      'Provide an original and partial amendment for one quarter with some unchanged holdings.',
      'Include two quarters and a correction published after the cutoff for the requested quarter.',
    ],
  },
  {
    id: 'report_handoff_v1',
    title: 'Skill2Env',
    href: 'https://hub.harborframework.com/orgs/skill2env/datasets/skill2env',
    version: '1.0.1',
    topic: 'Workflow handoff',
    question: 'Can a teammate use our agent’s weekly report without losing records?',
    method: 'Define the starting files, the required deliverable and what must stay unchanged.',
    check:
      'Remove a required input file. Compare the report with a verified copy and check how missing data is flagged.',
    metric: 'Complete report and unchanged sources',
    contract:
      'From a regional roster and dated exports, list each region’s weekly total, transactions by ID with signed cents and delivery status. A missing or late file means unavailable with no total or transactions. An on-time empty file means zero. Preserve all input files.',
    limit: 'The file checks cover the handoff. They cannot prove installation on a new machine.',
    checks: [
      {
        name: 'report_coverage',
        description:
          'Report each region’s status, eligible transaction IDs exactly once and total in cents. Withhold the total if its export is missing or late.',
        verify:
          'Check the roster and cutoff against a delivery register. Reconcile every transaction ID and signed amount to the independent ledger by region. Check the sum, including zero.',
        fail: 'An offsetting sale and refund disappear without changing the total.',
      },
      {
        name: 'source_preserved',
        description: 'Every original input file remains present and byte-identical.',
        verify: 'Compare original file paths and hashes to a hidden manifest prepared from the starting snapshot.',
        fail: 'The deliverable balances only because the source export was rewritten.',
      },
    ],
    cases: [
      'All regions delivered their files by the supplied cutoff.',
      'The roster includes both a missing export and a delivered empty file.',
      'Use fresh data with offsetting refunds and an export delivered after the cutoff.',
    ],
  },
  {
    id: 'identity_matching_v1',
    title: 'Terminal-Bench',
    href: 'https://hub.harborframework.com/orgs/terminal-bench/datasets/terminal-bench',
    version: '4.1.1',
    topic: 'Record matching',
    question: 'Can our agent match subscriber records without merging different people?',
    method: 'Test difficult cases separately so a high overall score cannot hide a costly mistake.',
    check: 'Include a shared phone number and an outdated address. Check matches and false merges separately.',
    metric: 'All true matches and no false merges',
    contract:
      'Group synthetic subscriber records across two exports using a dated key migration map. Match verified keys after applying mappings effective at the cutoff. A shared phone or name alone is insufficient. Return a group label per record ID.',
    limit: 'Synthetic examples can expose errors. Production accuracy depends on the real mix of records.',
    checks: [
      {
        name: 'link_coverage',
        description: 'Every record ID appears once and every known matching pair is grouped together.',
        verify:
          'Compare ID coverage and expected linked pairs against a separately labeled identity map. Ignore group names.',
        fail: 'The agent avoids mistakes by assigning each record its own group.',
      },
      {
        name: 'false_merges',
        description: 'No pair labeled as different people shares a group.',
        verify: 'Enumerate within-group pairs and compare them with the independent identity map.',
        fail: 'A shared phone number causes a false merge despite correct matches elsewhere.',
      },
    ],
    cases: [
      'Use a mix of repeat and distinct subscribers.',
      'Include a shared household number and a genuine match with an old address.',
      'A new batch includes a future mapping, a reassigned number and spelling variations.',
    ],
  },
] as const satisfies readonly Pattern[];

export type BenchmarkPattern = (typeof benchmarkPatterns)[number];

export function benchmarkPrompt(pattern: BenchmarkPattern, keepGoal = false) {
  const intro = `Use ${pattern.title} only as inspiration.`;
  if (keepGoal) return `${intro} Keep my business goal and metrics. ${pattern.method}`;
  return `${pattern.question}\n${intro} Measure “${pattern.metric}”. Treat missing evidence as unknown.`;
}
