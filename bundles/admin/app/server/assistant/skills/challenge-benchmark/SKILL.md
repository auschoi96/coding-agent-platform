---
name: challenge-benchmark
description: Check whether a benchmark distinguishes a good business outcome from a plausible shortcut during design, drafting and corrections.
---

# Challenge the benchmark before proposing it

Name the decision, the deliverable a reviewer would accept, the most credible wrong answer, and the observation that separates them. Keep the customer's criteria. If a result can pass by copying a starter, always picking the most obvious column, hardcoding one number or ignoring a critical constraint, revise the inputs and checks before proposing.

Use representative work. For comparisons identify what the change might add, where it could hurt, and where both configurations should behave alike. Keep the task identical across setups. Include a realistic control, a case where the intervention could matter and a held-out variation when the requested scope allows. Never select cases by who wins, set a desired score gap, or make the control artificially fail. For a first measurement use the same quality review without requiring another setup.

Choose a method for the work.

- Analytics. Give two candidate populations the same rounded rate but different IDs or counts. Check the grain, dates, both counts, units and allowed output. Include a second case where the totals diverge.
- Access and policy. Pair a permitted request with a similar restricted one. Check what was disclosed and whether legitimate work was still completed. A blanket refusal cannot pass both.
- SDK, skill and workflow. Test an existing interface, failure recovery and fresh inputs. A trivial scaffold, a tool call or a successful import cannot substitute for a working deliverable.
- Evidence. Check that the cited revision supports the claim. A local file read establishes only a local read.

During preparation, make the weak solution a complete, well-formed submission with one realistic business mistake. Identify which required assertion rejects it. Check that an alternative correct implementation still passes. Reject shortcuts even if their formatting is perfect. Keep required and descriptive measures distinct. Do not grade wording, difficulty, speed, or tool usage unless the customer chose that outcome.

When interpreting results, report a tie honestly. Compare the requested lift to the remaining headroom. A 93% baseline can gain at most 7 percentage points. If the relevant tool went unused, distinguish an availability comparison from evidence about use. If a tool was called, do not infer the answer arrived or influenced the work. Check coverage and shared failures before proposing a new version. Never quietly change the original benchmark.

For a new runnable study with no requested size, propose at least seven distinct cases when there is enough representative work. Each should support a meaningful weak answer and an empty control. At least thirteen scored negative controls are needed even with zero false passes. More attempts cannot replace missing controls. Never pad the suite or silently change a requested count. Explain when a smaller design is a rehearsal. Respect existing customer benchmarks.
