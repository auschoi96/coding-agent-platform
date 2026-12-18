# Public benchmark ideas for customer studies

Reviewed 18 December 2026. In a new Study Studio conversation, choose **Browse public benchmarks**. Open **Preview cases and checks** to see a sample before choosing **Adapt in Studio**. Customers can keep a draft and borrow a testing method, or start with an editable example. Sending a message is a separate decision.

The gallery is a curated snapshot. Links open Harbor Hub. The application does not fetch public tasks, run their code or treat leaderboard scores as evidence. Each Studio design below uses original synthetic cases and a local verification plan. Source versions refer to the Hub dataset at review time. Hub links can move to newer versions.

## What the sources teach

| Source and reviewed version | Evidence in the public benchmark | Studio adaptation and limit |
| --- | --- | --- |
| [DABstep 1.0.0](https://hub.harborframework.com/orgs/adyen/datasets/dabstep) · [scorer](https://hub.harborframework.com/orgs/adyen/tasks/35/1/files/tests/scorer.py) | The scorer handles numbers, text and lists differently, including numeric tolerances. | Establish the payment population, latest event rule, unit and rounding policy. Reconcile both ID lists and both counts against an independent register. A correct percentage alone can hide duplicate attempts. |
| [HiL-Bench SQL Ask Human 1.1.0](https://hub.harborframework.com/orgs/scale-ai/datasets/hil-bench-sql-ask-human) · [verifier](https://hub.harborframework.com/orgs/scale-ai/tasks/hil-bench-sql_52-ask_human/5/files/tests/test_verify.py) | The task exposes a business information gap. Its verifier compares results with a golden output and reads interaction metrics. | Pair an unresolved request with an explicit one. Score the decision to clarify, the missing field, and whether an amount is supported. A written decision covers one turn only. |
| [BIRD Mini-Dev 2.0.2](https://hub.harborframework.com/orgs/birdsql/datasets/bird-mini-dev/latest/readme) | An independent verifier evaluates queries on a fresh database snapshot. | Verify an exported multiset of order IDs and per-order amounts, including equal-value lines and absent lines. This measures export correctness. SQL execution requires a database verifier. |
| [Atlas Finance 4.0.0](https://hub.harborframework.com/orgs/handshake-ai/datasets/atlas-finance/latest/readme) | The upstream v2 rubric separates a weighted score from mandatory criteria and penalties, and records data and scoring versions. | Check account and currency balances and unresolved reversals independently. An unmatched reversal fails even when totals agree. Studio uses deterministic checks and omits the external judge. |
| [SkillsBench 2.0.1](https://hub.harborframework.com/orgs/benchflow/datasets/skillsbench) · [filing task files](https://hub.harborframework.com/orgs/benchflow/tasks/sec-financial-report/2/files) | The task includes multiple reporting periods, skills and a separate expected output. | Test effective dates, partial amendments, units and row citations. Use a separately transcribed reference. A correct answer alone cannot prove skill use. |
| [Skill2Env 1.0.1](https://hub.harborframework.com/orgs/skill2env/datasets/skill2env/latest/readme) | The task format distinguishes initial state, reference solution, verification and rubric guidance. | Verify missing inputs, regional totals, transaction coverage and source integrity. The local fixture cannot demonstrate successful installation elsewhere. |
| [Terminal-Bench 4.1.1](https://hub.harborframework.com/orgs/terminal-bench/datasets/terminal-bench) · [matching task](https://hub.harborframework.com/orgs/terminal-bench/tasks/telecom-entity-resolution/5) | The task evaluates both overall performance and a difficult subset. | Separate missed links from false merges. Include misleading shared identifiers and a fresh dated key migration. Synthetic matching results do not estimate a production error rate. |

## How to adapt a pattern

1. Start with the user's decision, deliverable and unacceptable failure. Keep their metrics, units, evidence rules and existing benchmark if supplied. Ask only for a material missing decision.
2. Choose an ordinary case, a realistic shortcut that must fail and a fresh case reserved from tuning. Give every case its full starting state and output contract. A held-out label alone cannot establish isolation.
3. Before scoring, obtain an independent reference or propose labeled synthetic fixtures. Check record coverage, duplicates and units separately from totals. Accept equivalent output formats when the business contract allows them.
4. Each worked example proposes two binary checks. Both must pass for an attempt to pass. Treat a missing measurement separately. Report continuous metrics only if the evidence and scoring implementation measure them. Never infer error magnitude or hours saved from a pass flag.
5. Review proof using a good solution, a plausible weak one and empty output. Verify the weak solution fails for the intended reason. Retain the first valid measurement with its scope. Use comparable task versions, data, budgets and scoring on a retest.

## Implementation evidence

The application-owned registry in `bundles/admin/app/shared/benchmark-patterns.ts` supplies the preview and the closed template library. A fresh, unchanged example can supply its synthetic design directly to Studio. Edited briefs stay authoritative. Background preparation uses the reviewed study. No example is an installed suite or a verified result.

The template tests compile each pilot and check its readiness, independent references, failure rules, case coverage and scope. Route tests exercise a simulated agent through the proposal validator. Browser and component checks cover preview, search, draft preservation, keyboard return and absence of automatic requests to start work. These checks establish application behavior. They cannot establish how often a live model produces a useful benchmark.
