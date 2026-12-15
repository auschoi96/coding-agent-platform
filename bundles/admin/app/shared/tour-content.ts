// Canonical plain-language copy, guided tour stops, glossary terms, Getting Started checklist metadata,
// and Assistant tour-guide prompt builder (M2 First-Time Experience).
//
// Shared by BOTH `server/assistant/routes.ts` and `client/src/` so the UI tour, page subtitles, empty states,
// Getting Started checklist, and Kit Assistant never drift apart.
// Style invariant (enforced by `tests/admin/shared/tour-content.test.ts`): plain verbs, short sentences, kit terms defined
// in plain words, and zero internal ticket numbers, milestone labels, or raw `cap-*` internals outside code spans.

export type WelcomeCardId = 'control' | 'cost' | 'safety' | 'evidence';
export type WelcomeIconKey = 'sliders' | 'bar-chart' | 'shield-check' | 'flask-conical';

export interface WelcomeCard {
  id: WelcomeCardId;
  title: string;
  description: string;
  iconKey: WelcomeIconKey;
}

export const WELCOME_CARDS: readonly WelcomeCard[] = [
  {
    id: 'control',
    title: 'Control',
    description:
      'You choose which models developers can use and who may call them, and you can turn a model off for everyone through an approved change, so that one place decides what everyone uses instead of chasing individual laptops.',
    iconKey: 'sliders',
  },
  {
    id: 'cost',
    title: 'Cost you can see',
    description:
      'Each person has a request limit per minute and usage is recorded per person and per coding agent, so that you can see where tokens go before the bill shows you.',
    iconKey: 'bar-chart',
  },
  {
    id: 'safety',
    title: 'Safety',
    description:
      'Developer defaults turn off permission-bypass mode and protect local credential files, and every change to the kit is a proposal a person reads and approves — the chat assistant can read and draft, but cannot approve or apply — so that nothing changes behind your back.',
    iconKey: 'shield-check',
  },
  {
    id: 'evidence',
    title: 'Evidence',
    description:
      'The kit tests coding agents on benchmark tasks taken from your own work and compares each run with an earlier accepted baseline, so that you can tell whether a new model or setting made the agents better or worse.',
    iconKey: 'flask-conical',
  },
] as const;

export type TourStopId =
  | 'value'
  | 'overview'
  | 'fleet'
  | 'models'
  | 'evals'
  | 'benchmarks'
  | 'changes'
  | 'deployments'
  | 'assistant';

export interface TourStop {
  id: TourStopId;
  route: string | null;
  opensDrawer: boolean;
  targetSelector: `[data-tour="${TourStopId}"]`;
  title: string;
  whatItShows: string;
  whyItMatters: string;
  oneThingToDo: string;
  emptyMeans: string;
}

export const TOUR_STOPS: readonly TourStop[] = [
  {
    id: 'value',
    route: '/',
    opensDrawer: false,
    targetSelector: '[data-tour="value"]',
    title: 'Home',
    whatItShows:
      'Whether your coding-agent setup improved real engineering work and at what cost: applied changes beside linked Sandbox eval verdicts, benchmark pass rates by work type, 7-day developer adoption and spend, and session failure clusters.',
    whyItMatters:
      'You can separate controlled Sandbox evidence from observed live-session trends in one place and see which changes helped.',
    oneThingToDo:
      'Check the Change, then effect table after an approved change to see its linked eval verdict and 7-day session trend.',
    emptyMeans:
      'This is empty on a new install because no changes have been deployed and no developer sessions or evaluations have run yet; it fills in after you deploy a change, connect developers, and run your first evaluation.',
  },
  {
    id: 'overview',
    route: '/usage',
    opensDrawer: false,
    targetSelector: '[data-tour="overview"]',
    title: 'Usage — Overview',
    whatItShows:
      'A single-screen health summary: your Getting Started checklist, daily canary test results, gateway request success over the last 24 hours, credential expiration dates, active deployments, and published coding-agent settings.',
    whyItMatters:
      'You can spot gateway errors, expiring software credentials, or agent quality drops in one place without opening separate dashboards.',
    oneThingToDo: 'Work through the Getting Started checklist at the top of the page to finish initial setup in order.',
    emptyMeans:
      'This is empty on a new install because the kit only shows what it has measured in your workspace; it fills in after you connect developers, record credential expiry dates, and run your first evaluation.',
  },
  {
    id: 'fleet',
    route: '/usage?view=fleet',
    opensDrawer: false,
    targetSelector: '[data-tour="fleet"]',
    title: 'Usage — Fleet',
    whatItShows:
      'Which coding-agent programs (harnesses such as Claude Code or Codex) and versions are calling your gateway, along with 7-day session counts and safety flags.',
    whyItMatters:
      'You can verify that developers are routing requests through your workspace gateway and see if sessions hit tool errors, loops, or credential-access warnings.',
    oneThingToDo:
      'Share `docs/developers.md` with one developer and have them start their coding agent with `ug` to confirm their session appears here.',
    emptyMeans:
      'This is empty on a new install because no developer has run a coding agent through the gateway yet; it fills in after you share the developer setup command and wait about 25 minutes for gateway usage records to arrive.',
  },
  {
    id: 'models',
    route: '/catalog',
    opensDrawer: false,
    targetSelector: '[data-tour="models"]',
    title: 'Catalog',
    whatItShows:
      'All four governed parts of your coding-agent setup — Models (with live-versus-repo drift checks, 7-day usage, and a zero-token add-service dialog), Tools, versioned Skills, and Policy — plus who may call each model service and per-part rollback.',
    whyItMatters:
      'You control what appears in developer pickers, which users or groups the gateway allows to send requests, whether live workspace routing matches your saved files, and how to roll back a single part safely.',
    oneThingToDo:
      'Check that your developer group is granted access to the coding model services and confirm live routing matches your saved model files.',
    emptyMeans:
      'This is empty on a new install because usage counters, custom tools, and custom skills start at zero before anything is added or called; it fills in after you grant model access and developers begin calling models through the gateway.',
  },
  {
    id: 'evals',
    route: '/evals',
    opensDrawer: false,
    targetSelector: '[data-tour="evals"]',
    title: 'Evals',
    whatItShows:
      'Test runs that measure how well coding agents solve real tasks in isolated Databricks Sandboxes, compared against your accepted baseline run with plain labels (Better, Safe, Worse, or Broken), plus integrity and code-quality checks.',
    whyItMatters:
      'Instead of guessing whether a model upgrade or prompt setting helped, you get reproducible pass rates, cost comparisons, and reward-hack checks before rolling changes out.',
    oneThingToDo:
      'Once your first clean evaluation finishes, click Promote to Baseline to propose accepting it as the baseline for future comparisons.',
    emptyMeans:
      'This is empty on a new install because no evaluation jobs have run or been compared yet; it fills in after you run a test suite and accept a clean run as your baseline.',
  },
  {
    id: 'benchmarks',
    route: '/evals?view=benchmarks&tab=create',
    opensDrawer: false,
    targetSelector: '[data-tour="benchmarks"]',
    title: 'Evals — Benchmarks',
    whatItShows:
      'A step-by-step wizard that turns real coding sessions from your own work into repeatable, graded benchmark tasks, previews token cost before running, and drafts a change set to adopt passing tasks.',
    whyItMatters:
      'Generic public benchmarks rarely match your repositories — tasks built from your own engineering work make evaluation verdicts meaningful for your team.',
    oneThingToDo:
      'Upload a coding session file or pick a traced workspace session in Step 1 to register your first benchmark example.',
    emptyMeans:
      'This is empty on a new install because your workspace starts with zero custom examples until you choose tasks from your own work; it fills in after you upload or ingest your first coding session.',
  },
  {
    id: 'changes',
    route: '/changes?view=change-sets',
    opensDrawer: false,
    targetSelector: '[data-tour="changes"]',
    title: 'Changes — Change sets',
    whatItShows:
      'Proposed changes to your kit settings or release under Changes — each with an exact plan of what would change — plus the chronological audit log of approvals, applies, and recorded credential expiry dates.',
    whyItMatters:
      'Nothing in the kit changes behind your back: every update is written down as a change set, planned first, and applied only after an approver signs off as themselves.',
    oneThingToDo:
      'Open any drafted change set to read its plain-language plan summary before clicking Approve and Apply.',
    emptyMeans:
      'This is empty on a new install because no post-install changes have been proposed yet; it fills in after you draft a change from Catalog, Evals, an upgrade notebook run, or the Assistant.',
  },
  {
    id: 'deployments',
    route: '/changes?view=deployments',
    opensDrawer: false,
    targetSelector: '[data-tour="deployments"]',
    title: 'Changes — Deployments',
    whatItShows:
      'The live workspace install record, active release code, deployed workspace bundles, and recent approval and deployment runs.',
    whyItMatters:
      'You can verify at a glance which release and settings digest are currently running and confirm every workspace bundle deployed cleanly.',
    oneThingToDo: 'Confirm the workspace install status reads `finished` and all deployed bundles report healthy.',
    emptyMeans:
      'This is empty on a new install because automated pipeline history only appears for teams deploying from Git and CI; it fills in after you finish the workspace install notebook or apply your first change set.',
  },
  {
    id: 'assistant',
    route: null,
    opensDrawer: true,
    targetSelector: '[data-tour="assistant"]',
    title: 'Search or ask',
    whatItShows:
      'Quick navigation across Home, Usage, Catalog, Evals, and Changes, plus an in-app chat assistant that reads live kit status as you, explains any page or verdict in plain words, and can draft change proposals as click-to-confirm cards.',
    whyItMatters:
      'You can jump to any page, ask questions, or draft routine configuration changes in plain English while keeping full human control — the assistant never approves or applies anything.',
    oneThingToDo:
      'Try asking `"What should I do first?"` or `"Check gateway health and upcoming secret expiries"` in the chat box.',
    emptyMeans:
      'This is empty on a new install because each admin starts with a fresh private conversation history; it fills in after you send your first question.',
  },
] as const;

export interface CardPlainCopy {
  title: string;
  subtitle: string;
  emptyState: string;
  note?: string;
}

export interface PagePlainCopyEntry {
  title: string;
  subtitle: string;
  emptyState: string;
}

export interface OverviewPagePlainCopy extends PagePlainCopyEntry {
  cards: {
    nightlyCanary: CardPlainCopy;
    gateway24h: CardPlainCopy;
    scheduledProbes: CardPlainCopy;
    servicePrincipalSecrets: CardPlainCopy;
    evalsNow: CardPlainCopy;
    latestDeploys: CardPlainCopy;
    publishedConfig: CardPlainCopy;
    openInDatabricks: CardPlainCopy;
  };
}

export interface FleetPagePlainCopy extends PagePlainCopyEntry {
  versionsEmptyState: string;
  sessionsEmptyState: string;
  configRefreshNote: string;
}

export interface ModelsPagePlainCopy extends PagePlainCopyEntry {
  servicesSubtitle: string;
  servicesEmptyState: string;
  servicesErrorHint: string;
  usageEmptyState: string;
}

export interface EvalsPagePlainCopy extends PagePlainCopyEntry {
  jobsEmptyState: string;
  baselineExplainer: string;
}

export interface BenchmarksPagePlainCopy extends PagePlainCopyEntry {
  sessionsEmptyState: string;
  generationEmptyState: string;
  runsEmptyState: string;
}

export interface ChangesPagePlainCopy extends PagePlainCopyEntry {
  timelineSubtitle: string;
  timelineNote: string;
  secretsSubtitle: string;
  secretsEmptyState: string;
}

export interface ChangeSetHowStep {
  id: 'draft' | 'plan' | 'approve' | 'apply' | 'check';
  title: string;
  who: string;
  summary: string;
}

export type ChangeSetNextStepKey =
  | 'drafted'
  | 'planning'
  | 'planned'
  | 'approval_expired'
  | 'approved_older'
  | 'approved'
  | 'applying'
  | 'applied'
  | 'failed'
  | 'plan_expired'
  | 'not_approvable'
  | 'stale'
  | 'unreadable'
  | 'upgrade';

export interface StartChangeSetGuidedRow {
  id: 'models' | 'harnesses' | 'mcp' | 'skills' | 'benchmarks' | 'evals';
  title: string;
  to: string;
  summary: string;
}

export interface StartChangeSetOutsideRow {
  id: 'upgrade' | 'outside';
  title: string;
  summary: string;
  linkLabel?: string;
  linkTo?: string;
}

export interface StartChangeSetCopy {
  buttonLabel: string;
  emptyStateTitle: string;
  emptyStateBody: string;
  dialogTitle: string;
  dialogSubtitle: string;
  permissionNotice: string;
  guidedHeading: string;
  otherHeading: string;
  outsideHeading: string;
  rows: readonly StartChangeSetGuidedRow[];
  assistantRow: {
    title: string;
    availableSummary: string;
    buttonLabel: string;
    prefillPrompt: string;
    unavailableSummary: string;
    manualLine: string;
  };
  outsideRows: readonly StartChangeSetOutsideRow[];
}

export interface ChangeSetsPagePlainCopy extends PagePlainCopyEntry {
  panelSubtitle: string;
  howItWorks: {
    title: string;
    subtitle: string;
    showLabel: string;
    hideLabel: string;
    steps: readonly ChangeSetHowStep[];
  };
  startChangeSet: StartChangeSetCopy;
  nextStepLabel: string;
  upgradeExtraNote: string;
  nextStep: Record<ChangeSetNextStepKey, string>;
}

export interface DeploymentsPagePlainCopy extends PagePlainCopyEntry {
  bundlesEmptyState: string;
}

export interface ValuePagePlainCopy extends PagePlainCopyEntry {
  headline: {
    label: string;
    emptyTitle: string;
    emptyBody: string;
    emptyCtaLabel: string;
  };
}

export interface PagePlainCopyMap {
  value: ValuePagePlainCopy;
  overview: OverviewPagePlainCopy;
  fleet: FleetPagePlainCopy;
  models: ModelsPagePlainCopy;
  evals: EvalsPagePlainCopy;
  benchmarks: BenchmarksPagePlainCopy;
  changes: ChangesPagePlainCopy;
  changeSets: ChangeSetsPagePlainCopy;
  deployments: DeploymentsPagePlainCopy;
}

export const PAGE_PLAIN_COPY: PagePlainCopyMap = {
  value: {
    title: 'Home',
    subtitle: 'Did your coding-agent harness improve real engineering work — and at what cost?',
    emptyState: 'No measured engineering outcome yet.',
    headline: {
      label: 'Engineering value',
      emptyTitle: 'No measured engineering outcome yet.',
      emptyBody:
        "Build a benchmark from your team's own tasks and compare a run against an accepted baseline. Once a gated run finishes, this card shows the pass-rate change, trial count, and est. list cost per solved task.",
      emptyCtaLabel: 'Create benchmark',
    },
  },
  overview: {
    title: 'Usage — Overview',
    subtitle:
      'At-a-glance health for your coding-agent gateway, daily canary tests, software credential expirations, deployments, and published developer settings.',
    emptyState:
      'Most cards start empty right after install because nothing has run yet. Follow the Getting Started checklist above to connect developers, add a benchmark task, and accept your first baseline.',
    cards: {
      nightlyCanary: {
        title: 'Nightly canary',
        subtitle:
          'A daily test on default tasks that tells you early if your coding agents got worse (off until you turn it on, because it spends model tokens).',
        emptyState:
          'No nightly canary test ran in the last 7 days. On a new install the nightly canary stays off until you enable it so it never spends tokens unexpectedly.',
      },
      gateway24h: {
        title: 'Gateway, last 24 hours',
        subtitle:
          'Share of model requests through your workspace front door that succeeded over the last 24 hours (excluding permission denials and rate-limit waits).',
        emptyState:
          'No gateway traffic in the last 24 hours yet. Requests appear about 25 minutes after a developer starts a coding agent with `ug`.',
      },
      scheduledProbes: {
        title: 'Scheduled probes',
        subtitle:
          'Small scheduled health checks that confirm the gateway still answers. Installs run from inside Databricks schedule none; teams running from Git and CI turn these on.',
        emptyState:
          'No scheduled probes in the last 30 days. This is expected when you installed from inside Databricks without external CI probes.',
      },
      servicePrincipalSecrets: {
        title: 'Service-principal secrets',
        subtitle:
          'Expiration dates for the software identities (service principals) that deploy the kit and run tests — rotate each before it expires. Only IDs and dates are stored here, never secret values.',
        emptyState:
          'No service-principal secret expiration date recorded yet. Record each credential expiration date when you create or rotate it (see `docs/admin-playbook.md` section "Rotating secrets") so this card warns you before anything expires.',
      },
      evalsNow: {
        title: 'Evaluations right now',
        subtitle:
          'Evaluation job runs over the last 7 days and any flagged agent trials waiting for a person to review.',
        emptyState: 'No evaluation jobs ran in the last 7 days.',
      },
      latestDeploys: {
        title: 'Latest deploys',
        subtitle:
          'Active release code, current settings digest, and the latest approved change set applied to this workspace.',
        emptyState:
          'No deployments recorded yet. Once your install or first approved change set finishes applying, it appears here.',
      },
      publishedConfig: {
        title: 'Published coding-agent settings',
        subtitle:
          'Which coding agents (harnesses) and model lists `ug configure` hands to developers when they sign in.',
        emptyState:
          'No coding-agent configuration is published in this workspace yet. Finish applying your install to publish developer settings.',
        note: 'Updated settings reach developer machines automatically via MDM (daily) or the kit updater (every 15 minutes); on non-MDM laptops the next ug launch picks them up.',
      },
      openInDatabricks: {
        title: 'Open in Databricks',
        subtitle: 'Jump straight to the workspace dashboards, usage query room, and evaluation review queues.',
        emptyState: 'Workspace links appear here once the telemetry and evaluation bundles finish deploying.',
      },
    },
  },
  fleet: {
    title: 'Usage — Fleet',
    subtitle:
      'Which coding-agent programs (harnesses) and versions are calling your gateway, plus daily session counts and safety flags over the last 7 days.',
    emptyState:
      'No coding-agent traffic yet. Share the developer onboarding page generated by your install (`developers-<env>.md`) so developers can sign in with `ug`.',
    versionsEmptyState:
      'No gateway traffic in the last 7 days. Once a developer runs a coding agent with `ug`, its harness name and version show up here (about 25 minutes behind live traffic).',
    sessionsEmptyState:
      'No coding-agent sessions in the last 7 days. Sessions fill in after developers use `ug` and workspace trace records arrive.',
    configRefreshNote:
      'Settings changes reach a developer machine the next time they run `ug configure`, not automatically on launch.',
  },
  models: {
    title: 'Catalog',
    subtitle:
      'Governed model services with live-versus-repo drift checks, Unity Catalog tools, versioned skills, harness policy, who may call them, and per-part rollback.',
    emptyState:
      'No coding-agent configuration is published yet. Apply your workspace install or pending change set to publish model lists.',
    servicesSubtitle:
      'Live Unity Catalog routing beside saved repository routing, per-user rate limits, fallback models, and who holds permission to call each gateway model service.',
    servicesEmptyState:
      'No gateway model services are visible yet. Check Changes (Deployments) to confirm the workspace install completed and granted read access to this app.',
    servicesErrorHint:
      'Check Changes (Deployments) to confirm the workspace install completed and granted read access to this app.',
    usageEmptyState:
      'No model service was called in the last 7 days. Token and request counts appear after developers start using `ug`.',
  },
  evals: {
    title: 'Evals',
    subtitle:
      'Agent test runs compared against an accepted baseline run (Better, Safe, Worse, or Broken), alongside reward-hack scans, human review queues, and code quality checks.',
    emptyState:
      'No evaluation run has been compared yet. Add benchmark tasks from your own work on Evals (Benchmarks), run an evaluation, and promote a clean run as your baseline so future changes have a trusted reference point.',
    jobsEmptyState:
      'No evaluation jobs ran in the last 7 days. Start a benchmark task run or trigger an evaluation suite to populate this table.',
    baselineExplainer:
      'A baseline is an earlier clean test run that an approver accepted. Each new evaluation compares pass rates and token cost against that baseline to show whether a change made your coding agents better or worse.',
  },
  benchmarks: {
    title: 'Evals — Benchmarks',
    subtitle:
      'Build repeatable evaluation tasks from real coding sessions in your own repositories, preview token cost before running, and propose adopting verified tasks as a change set.',
    emptyState:
      'No benchmark examples registered yet. Upload a session file or select a traced workspace session in Step 1 to add your first example.',
    sessionsEmptyState:
      'No traced workspace sessions are visible to your account yet. Upload a local session file in Step 1, or have a developer run a session through `ug` first.',
    generationEmptyState:
      'No task-generation run selected yet. Start a generation in Step 3 or choose a recent run from the table below.',
    runsEmptyState:
      'No benchmark intake or generation runs yet. Register an example in Step 1 to start building your benchmark suite.',
  },
  changes: {
    title: 'Changes',
    subtitle:
      'Chronological history of installs, applied change sets, human approvals, published settings, and recorded service-principal secret expiration dates.',
    emptyState:
      'Nothing recorded yet. Approvals, applied change sets, and recorded credential expiration dates appear here as you manage the kit.',
    timelineSubtitle:
      'Installs, applied change sets, human approvals, recorded credential expiration dates, and the latest published developer settings.',
    timelineNote:
      'Direct workspace permission or settings edits made outside change sets do not appear in this timeline.',
    secretsSubtitle:
      'Every recorded expiration date for the kit software identities (service principals). Watch the newest entry per identity and rotate credentials before they expire.',
    secretsEmptyState:
      'No service-principal secret expiration date recorded yet. Record each credential expiration date at creation or rotation time (see `docs/admin-playbook.md` section "Rotating secrets") so the kit alerts you ahead of expiry.',
  },
  changeSets: {
    title: 'Changes — Change sets',
    subtitle:
      'Proposed updates to kit settings, model access, benchmarks, baselines, or releases — each with an exact plan that an approver reviews before anything changes.',
    emptyState:
      'No change sets drafted yet. Draft a proposal from Catalog (models, tools, skills, or access), Evals (adopt a task or promote a baseline), an upgrade notebook run, or the Assistant.',
    panelSubtitle:
      'A change set writes down a proposed change and runs a dry-run plan first. Open any change set to read its plain-language impact summary, approve it as yourself, and apply it.',
    howItWorks: {
      title: 'How a change set works',
      subtitle: 'Every change to the kit goes through five steps so you see the exact changes before anything moves.',
      showLabel: 'Show steps',
      hideLabel: 'Hide steps',
      steps: [
        {
          id: 'draft',
          title: 'Draft',
          who: 'You (from Catalog, Evals, the upgrade notebook, or the Assistant)',
          summary:
            'You propose one or more changes to the kit. The app writes your proposal as files in a draft change set. Next: open the draft and click Plan.',
        },
        {
          id: 'plan',
          title: 'Plan',
          who: '`cap-ci` (service account)',
          summary:
            'You click Plan. The service account `cap-ci` runs a dry run and changes nothing. It builds the list of changes (the envelope) and its fingerprint. Next: read the list of changes before you click Approve plan.',
        },
        {
          id: 'approve',
          title: 'Approve',
          who: 'You (as yourself)',
          summary:
            'You review the list of changes and click Approve plan. The kit records your own signature on that exact list and its fingerprint. No one else can sign for you—not the assistant, not an agent, and not another admin. Next: click Apply.',
        },
        {
          id: 'apply',
          title: 'Apply',
          who: '`cap-ci` (service account)',
          summary:
            'You click Apply. The service account `cap-ci` runs the approved list stage by stage (`core`, `admin`, `terraform`, `telemetry`, `evals`). It stops if anything outside your approved list appears. Next: wait for Apply to finish, then Check.',
        },
        {
          id: 'check',
          title: 'Check',
          who: '`cap-ci` re-checks as it goes, and you can confirm',
          summary:
            'After each stage, `cap-ci` plans that stage again and records the result in the Job run. Next: nothing more to do. Open the Changes log for the record.',
        },
      ],
    },
    startChangeSet: {
      buttonLabel: 'Start a change',
      emptyStateTitle: 'No change sets drafted yet.',
      emptyStateBody:
        'Every kit change starts as a draft so you can inspect the exact plan before anything moves. Click Start a change to pick what you want to change.',
      dialogTitle: 'What do you want to change?',
      dialogSubtitle:
        'Pick what you want to change. This dialog changes nothing by itself—it takes you to the right screen so you can review live settings first.',
      permissionNotice:
        'Anyone with app access can inspect these pages. Drafting, approving, and applying a change set requires membership in the workspace approvers group.',
      guidedHeading: 'Guided forms in this app',
      otherHeading: 'Other kit settings',
      outsideHeading: 'Changes that start outside this app',
      rows: [
        {
          id: 'models',
          title: 'Models',
          to: '/catalog',
          summary:
            'Add, turn off, restore, or roll back a model service. Next: open Catalog (Models), then click Add model, or open a service to click Turn off or Roll back to an earlier version.',
        },
        {
          id: 'harnesses',
          title: 'Harnesses, model lists & access',
          to: '/catalog?tab=harnesses',
          summary:
            'Choose who may use models, which harnesses and models are on, edit harness settings, or offer a `system.ai` model. Next: open Catalog (Policy), then click Edit model access, Edit harnesses, Edit models, Edit settings, or Offer system.ai model.',
        },
        {
          id: 'mcp',
          title: 'Tools (MCP)',
          to: '/catalog?tab=mcp',
          summary:
            'Add, turn off, or roll back a workspace MCP server. Next: open Catalog (Tools), then click Add tool, Kill MCP server, or Roll back.',
        },
        {
          id: 'skills',
          title: 'Skills',
          to: '/catalog?tab=skills',
          summary:
            'Upload a new skill version or change which skills are on for developers. Next: open Catalog (Skills), then upload files or click Edit enabled skills.',
        },
        {
          id: 'benchmarks',
          title: 'Benchmarks',
          to: '/evals?view=benchmarks&tab=create',
          summary:
            'Adopt a proved benchmark task from your own work into the eval suite. Next: open Evals (Benchmarks), finish a verified task, and click Draft Change in Databricks.',
        },
        {
          id: 'evals',
          title: 'Evals',
          to: '/evals',
          summary:
            'Make a passed evaluation run the new comparison baseline. Next: open Evals, pick a passed run, and click Promote to Baseline.',
        },
      ],
      assistantRow: {
        title: 'Anything else, or not sure',
        availableSummary:
          'Turn eval launches from the app on or off, change rate limits, model prices, eval suites, smart defaults, or ask if you are unsure where a setting lives. The Assistant builds a preview card and changes nothing until you confirm it. Next: click Ask the assistant to help me draft it, review the preview card, and confirm to draft the change set.',
        buttonLabel: 'Ask the assistant to help me draft it',
        prefillPrompt:
          'Help me draft a change set for a kit setting (for example: turn eval launches from the app on or off, rate limits, model prices, eval suites, or smart defaults). Ask me what I want to change first, show a preview card, and do not draft anything until I confirm.',
        unavailableSummary:
          "The assistant isn't available to you here, so draft it by hand: turning eval launches from the app on or off, rate limits, model prices, eval suites, or smart defaults. Next: draft the change by hand (below), then return to Changes to click Plan.",
        manualLine:
          'By hand: use the `kit-admin` skill in your coding agent, or run the `cap-draft-change` Job (for a `kit.yaml` setting, `action` = `edit_inputs`; see `docs/admin-playbook.md`).',
      },
      outsideRows: [
        {
          id: 'upgrade',
          title: 'Upgrade the kit release',
          summary:
            "Release upgrades update the kit code itself and run in the workspace bootstrap notebook, not from this app. Next: in your workspace, open the bootstrap notebook (`cap-bootstrap-<release>`), set `mode` to `upgrade` and `release` to the new release's anchor, click Run all, then come back here to approve and apply the upgrade it drafts.",
          linkLabel: 'Check installed release',
          linkTo: '/changes?view=deployments',
        },
        {
          id: 'outside',
          title: 'Account, metastore, device policy, or custom code',
          summary:
            'Workspace-outside settings and custom code changes are prepared outside the app. Next: follow `docs/admin-playbook.md` or run `kit-admin` in your coding agent.',
        },
      ],
    },
    nextStepLabel: 'What happens next',
    upgradeExtraNote: 'This change set updates the kit release itself.',
    nextStep: {
      drafted:
        'You have a draft. Nothing has changed in the workspace yet. Next: click Plan so `cap-ci` builds the list of changes.',
      planning:
        'The service account `cap-ci` is running a dry run now. Nothing changes during Plan. Next: wait for Plan to finish, then review the list of changes.',
      planned:
        'You are signing this list of changes. Nothing changes in the workspace until you click Apply. Next: read the list of changes below, then click Approve plan.',
      approved:
        'You signed the list of changes. Nothing has changed in the workspace yet. Next: click Apply so `cap-ci` runs your approved list.',
      applying:
        'The service account `cap-ci` is running your approved list stage by stage (`core`, `admin`, `terraform`, `telemetry`, `evals`). The page may blink when the app restarts at the `admin` stage. Next: wait for Apply to finish, then open the Changes log for the record.',
      applied: 'Your approved changes are live in this workspace. Next: open the Changes log for the record.',
      failed:
        'The last apply run failed. Next: inspect the failed run logs, then redraft this change set with updated inputs and run Plan again before applying.',
      plan_expired:
        'This plan is older than 24 hours, so the kit will not let you Approve or Apply it. Next: click Plan to build a fresh list of changes.',
      not_approvable:
        'This plan failed or found problems, so the kit will not let you Approve it. Next: read the error below, fix the draft, and click Plan again.',
      approval_expired:
        'The earlier approval expired after 24 hours. Next: click Plan to build a fresh list of changes, then approve it again.',
      approved_older:
        'Your earlier approval signed an older list of changes. Next: review the newer list below, then click Approve plan before you Apply.',
      stale:
        'Another change was applied after this draft was created, so its base is out of date. Next: return to All change sets and start a fresh draft from the current settings.',
      unreadable:
        'The app could not read the files in this change set. Next: return to All change sets and recreate the draft.',
      upgrade:
        'The deploy job still runs an earlier release, so this page cannot run Plan yet. Next: plan it in the bootstrap notebook to update the deploy job, then return to All change sets.',
    },
  },
  deployments: {
    title: 'Changes — Deployments',
    subtitle:
      'Live workspace install health, active release anchor and settings digest, deployed workspace bundles, and recent deployment runs.',
    emptyState:
      'No automated CI deployment runs recorded. For installs managed inside Databricks, check the Workspace install record card at the top of this page.',
    bundlesEmptyState:
      'No deployed bundle state found yet. Run the install notebook or apply your pending change set to deploy the kit bundles.',
  },
};

export interface GlossaryEntry {
  term: string;
  meaning: string;
  whereYouMeetIt: string;
}

export const GLOSSARY_TERMS: Readonly<Record<string, GlossaryEntry>> = {
  harness: {
    term: 'Coding agent / harness',
    meaning: 'A program that writes code with a model, such as Claude Code or Codex. The kit calls them harnesses.',
    whereYouMeetIt: 'Everywhere',
  },
  ug: {
    term: '`ug`',
    meaning:
      'Short for Unity Gateway: the command developers run to start a coding agent signed in through your workspace.',
    whereYouMeetIt: 'Developer setup, Usage',
  },
  gateway: {
    term: 'Gateway',
    meaning:
      'The front door in your workspace that every model request goes through. It applies rate limits and records usage.',
    whereYouMeetIt: 'Catalog, Usage',
  },
  model_service: {
    term: 'Model service',
    meaning: 'A named entry in the gateway that coding agents call, with its own rate limits and fallback model.',
    whereYouMeetIt: 'Catalog',
  },
  kit_catalog: {
    term: 'Kit catalog',
    meaning: 'The Unity Catalog catalog where the kit stores its tables, files, and settings.',
    whereYouMeetIt: 'Install, Sidebar',
  },
  release: {
    term: 'Release',
    meaning: 'One sealed copy of the kit distributed as a zip file and named by a short code.',
    whereYouMeetIt: 'Install, Changes',
  },
  anchor: {
    term: 'Anchor',
    meaning: 'The 64-character SHA-256 code on the release page that proves a zip file is the authentic release.',
    whereYouMeetIt: 'Install, Upgrades',
  },
  bootstrap_notebook: {
    term: 'Bootstrap notebook',
    meaning: 'The Databricks notebook that runs the setup and upgrade steps only a workspace admin can perform.',
    whereYouMeetIt: 'Install, Upgrades',
  },
  service_principal: {
    term: 'Service principal',
    meaning:
      'An identity for software rather than a person. The kit uses four: one deploys changes, one runs health probes, one orchestrates evaluations, and one runs isolated test trials.',
    whereYouMeetIt: 'Usage, Changes',
  },
  command_center: {
    term: 'Command Center',
    meaning: 'This web app (`cap-admin`): Home, Usage, Catalog, Evals, and Changes.',
    whereYouMeetIt: 'Everywhere',
  },
  assistant: {
    term: 'Assistant',
    meaning:
      'The chat drawer in the Command Center. It answers questions and drafts change proposals, but it cannot approve or apply changes.',
    whereYouMeetIt: 'Top bar (`Search or ask`)',
  },
  change_set: {
    term: 'Change set',
    meaning:
      'A proposed change to the kit settings or release, written down so a person can read exactly what would change before approving it.',
    whereYouMeetIt: 'Changes',
  },
  plan: {
    term: 'Plan',
    meaning: 'The exact list of workspace updates applying a change set would make, shown before anything happens.',
    whereYouMeetIt: 'Changes',
  },
  approver: {
    term: 'Approver',
    meaning: 'A person in the workspace approvers group. Only a human approver can approve or apply a change set.',
    whereYouMeetIt: 'Changes',
  },
  confirm_word: {
    term: 'Confirm word',
    meaning:
      'A specific phrase printed by the install notebook that you type into its `confirm` box to accept one exact action (a plain "yes" never counts).',
    whereYouMeetIt: 'Install, Upgrades',
  },
  policy_tier: {
    term: 'Policy tier',
    meaning: 'A ready-made safety profile for developer machines; "Standard" is the default.',
    whereYouMeetIt: 'Developer setup',
  },
  trace_table: {
    term: 'Trace table',
    meaning:
      'The Databricks table that records gateway requests, including prompts and responses — treat it as sensitive.',
    whereYouMeetIt: 'Install, Evals',
  },
  eval_and_trial: {
    term: 'Test (eval) and trial',
    meaning:
      'An evaluation measures how well a coding agent solves real tasks; a trial is one agent attempt on one task inside an isolated Databricks Sandbox.',
    whereYouMeetIt: 'Evals',
  },
  benchmark: {
    term: 'Benchmark',
    meaning: 'The collection of repeatable coding tasks taken from your own work and used to test agents.',
    whereYouMeetIt: 'Evals',
  },
  baseline: {
    term: 'Baseline',
    meaning:
      'An earlier clean test run that you accepted. New runs are compared against it to produce verdicts such as Better, Safe, Worse, or Broken.',
    whereYouMeetIt: 'Evals',
  },
  canary: {
    term: 'Canary',
    meaning:
      'A nightly test on default tasks that warns you early if coding agents got worse. It stays off until you turn it on because it spends model tokens.',
    whereYouMeetIt: 'Usage',
  },
  probe: {
    term: 'Probe',
    meaning:
      'A small scheduled request that checks the gateway still answers (used by Git and CI setups; in-workspace installs run none by default).',
    whereYouMeetIt: 'Usage',
  },
};

export const FIRST_TIMER_STARTER_PROMPTS = [
  'Give me a tour',
  'What can I do here?',
  'What should I do first?',
] as const;

export const OPERATIONAL_STARTER_PROMPTS = [
  'Check kit install status and recent approvals',
  'Summarize recent Harbor eval runs and any gate regressions',
  'Check gateway health and upcoming secret expiries',
] as const;

export const ASSISTANT_EMPTY_STATE_LEAD =
  'Ask what any page or verdict means in plain words, check setup and gateway health, or ask to draft a proposed change set for human review.';

export const TOUR_UI_COPY = {
  welcomeBadge: 'Welcome to the Command Center',
  welcomeTitle: 'Govern coding agents in one place',
  welcomeSubtitle:
    'Review what the kit gives your workspace, or take a short 8-stop guided tour of each Command Center surface.',
  startTourButton: 'Start the tour',
  skipWelcomeButton: 'Skip for now',
  skipButton: 'Skip',
  backButton: 'Back',
  nextButton: 'Next',
  finishButton: 'Done',
  closeAriaLabel: 'Close tour',
  whatItShowsLabel: 'What it shows',
  whyItMattersLabel: 'Why it matters',
  oneThingToDoLabel: 'One thing to try',
  emptyMeansLabel: 'On a new install',
} as const;

export const GETTING_STARTED_UI_COPY = {
  title: 'Getting Started',
  subtitle:
    'Work through initial setup in order. Completed steps collapse automatically, and you can re-check setup anytime from the account menu.',
  source: 'Workspace install record and kit tables, read as you',
  dismissButton: 'Dismiss checklist',
  recheckButton: 'Re-check',
  allDoneNote: 'All 7 initial setup steps are complete.',
  uncheckedBadge: 'Not verified yet',
} as const;

export function formatChecklistProgress(completedCount: number, totalCount: number): string {
  return `${completedCount} of ${totalCount} complete`;
}

export function formatCompletedToggle(completedCount: number): string {
  return `Completed (${completedCount})`;
}

export function formatTourStepIndicator(stepNumber: number, totalSteps: number): string {
  return `${stepNumber} / ${totalSteps}`;
}

export const HELP_MENU_UI_COPY = {
  buttonAriaLabel: 'Help and tour menu',
  buttonTitle: 'Help, tour, and glossary',
  menuLabel: 'Help & onboarding',
  replayTourLabel: 'Replay tour',
  replayTourSub: 'Re-open the welcome cards and 8-stop walkthrough',
  recheckSetupLabel: 'Re-check setup',
  recheckSetupSub: 'Refresh the 7-step Getting Started checklist',
  glossaryLabel: 'Glossary',
  glossarySub: 'Plain-language definitions of kit terms',
  glossaryDialogTitle: 'Plain-language glossary',
  glossaryDialogSubtitle: 'Quick definitions of terms used across the Command Center and setup guides.',
  glossaryWherePrefix: 'Where you meet it:',
  glossaryCloseButton: 'Close glossary',
} as const;

/** Shown wherever in-app eval launch is off (Harnesses & policy, Measure it first). The manual way always shows. */
export const EVAL_LAUNCH_OFF_COPY = {
  lead: 'To turn it on, draft a change set that sets `bundles.admin.allow_eval_launch` to "true". Two ways:',
  assistantLabel: 'Ask the assistant to draft it',
  assistantPrompt:
    'Draft a change set that sets bundles.admin.allow_eval_launch to "true" in kit.yaml. Change nothing else.',
  manual:
    'By hand: run the `kit-admin` skill in your coding agent, or run the `cap-draft-change` Job with `action` = `edit_inputs` (see `docs/admin-playbook.md`).',
  after:
    "Either way, it's a normal change set: Plan, Approve, Apply. The launch caps ($25 a launch, $30 a day by default) stay in force.",
} as const;

export type GettingStartedItemId =
  | 'install_healthy'
  | 'model_access_set'
  | 'first_benchmark_added'
  | 'baseline_accepted'
  | 'developer_connected'
  | 'assistant_tried'
  | 'secret_expiry_recorded';

export type GettingStartedActionKind = 'route' | 'assistant';

export interface GettingStartedItemMeta {
  id: GettingStartedItemId;
  title: string;
  whyItMatters: string;
  actionLabel: string;
  actionPath: string;
  actionKind: GettingStartedActionKind;
}

export interface GettingStartedItemStatus {
  id: GettingStartedItemId;
  done: boolean;
  detail: string;
  checked: boolean;
}

export interface GettingStartedResponse {
  items: GettingStartedItemStatus[];
  completedCount: number;
  totalCount: 7;
  allDone: boolean;
  checkedAt: string;
}

export const GETTING_STARTED_ITEMS_META: readonly GettingStartedItemMeta[] = [
  {
    id: 'install_healthy',
    title: 'Install is healthy',
    whyItMatters:
      'Confirms the workspace install finished cleanly and the Command Center is running the expected release.',
    actionLabel: 'Open Changes (Deployments)',
    actionPath: '/changes?view=deployments',
    actionKind: 'route',
  },
  {
    id: 'model_access_set',
    title: 'Model access is set',
    whyItMatters:
      'Grants your developers or engineering groups permission to call the gateway coding models so `ug` works when they sign in.',
    actionLabel: 'Open Catalog',
    actionPath: '/catalog',
    actionKind: 'route',
  },
  {
    id: 'first_benchmark_added',
    title: 'First benchmark task added',
    whyItMatters:
      'Turns a real coding session from your own repositories into a repeatable test task so evaluations measure your actual work.',
    actionLabel: 'Open Evals (Benchmarks)',
    actionPath: '/evals?view=benchmarks&tab=create',
    actionKind: 'route',
  },
  {
    id: 'baseline_accepted',
    title: 'A baseline is accepted',
    whyItMatters:
      'Sets a trusted reference run so future model or configuration changes can be judged Better, Safe, Worse, or Broken.',
    actionLabel: 'Open Evals',
    actionPath: '/evals',
    actionKind: 'route',
  },
  {
    id: 'developer_connected',
    title: 'A developer ran a coding agent',
    whyItMatters:
      'Proves end-to-end routing through your workspace gateway with rate limits and usage tracking active.',
    actionLabel: 'Open Usage (Fleet)',
    actionPath: '/usage?view=fleet',
    actionKind: 'route',
  },
  {
    id: 'assistant_tried',
    title: 'Tried the Command Center assistant',
    whyItMatters:
      'Gives you a plain-language guide that can inspect kit status and draft proposed changes for human review.',
    actionLabel: 'Ask the Assistant',
    actionPath: '/',
    actionKind: 'assistant',
  },
  {
    id: 'secret_expiry_recorded',
    title: 'Service-principal secret expiry recorded',
    whyItMatters:
      'Lets the Command Center warn you ahead of time before a deployment or evaluation credential expires.',
    actionLabel: 'Open Changes',
    actionPath: '/changes',
    actionKind: 'route',
  },
] as const;

/**
 * Renders the concise plain-language Command Center tour and page guide from `WELCOME_CARDS`,
 * `TOUR_STOPS`, and `GETTING_STARTED_ITEMS_META` for `buildAssistantSystemPrompt()` so the
 * Assistant and the UI tour share a single source of truth.
 */
export function buildTourGuidePromptSection(): string {
  const cardLines = WELCOME_CARDS.map((card) => `  - ${card.title}: ${card.description}`);
  const stopLines = TOUR_STOPS.map((stop) => {
    const locationLabel = stop.route ? `\`${stop.route}\`` : 'Search or ask / Assistant drawer';
    return (
      `  - ${stop.title} (${locationLabel}): ${stop.whatItShows} ` +
      `Why it matters: ${stop.whyItMatters} ` +
      `First action: ${stop.oneThingToDo} ` +
      `${stop.emptyMeans}`
    );
  });
  const checklistOrder = GETTING_STARTED_ITEMS_META.map((item, idx) => `${idx + 1}. ${item.title}`).join('; ');

  return [
    'First-time admin guide & Command Center tour (shared single source of truth with the UI tour):',
    '- Assume a newcomer may not know kit terms yet: define gateway, harness, benchmark, baseline, change set, approver, canary, and probe in plain words at first use, and explain calmly why pages are empty on a fresh install.',
    '- Tour & safety boundary: the assistant never starts a tour by itself and never approves or applies changes. If the user wants the interactive UI spotlight tour, tell them they can click "Replay tour" in the top-right account menu at any time, and offer a clear conversational walkthrough right here.',
    '- Command Center navigation: five top-level pages — Home (`/`), Usage (`/usage`), Catalog (`/catalog`), Evals (`/evals`), and Changes (`/changes`).',
    '- What the kit gives an admin:',
    ...cardLines,
    '- Command Center surfaces:',
    ...stopLines,
    `- Recommended first-time setup order (Getting Started checklist): ${checklistOrder}.`,
  ].join('\n');
}
