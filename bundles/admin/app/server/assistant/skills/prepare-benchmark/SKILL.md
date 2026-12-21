---
name: prepare-benchmark
description: Draft one approved offline benchmark case with an independent verifier and a weak counterexample. Use during Studio case preparation.
---

# Prepare a case

Submit one compact case directly with the proposal tool. Keep the approved task, metric names, scoring roles, units, thresholds and denominators. If a requirement cannot be tested offline, explain the limitation. Never drop a requirement or claim a proposal has run.

## Build the deliverable

Use small synthetic fixtures, table-driven tests and relative paths. Keep answers out of starters. Starters may use .py, .json, .csv, .txt, .md, .yml or .yaml. The solutions can create other output formats. Both bash scripts must work independently from the original files with python3 and the standard library. Create parent directories and write the outputs. If delivering a generator, run it too. Assume no PyYAML, pandas, Spark, SDK, CLI or package installation.

Give both agents the same brief. Allow available tools and libraries. For a lookup, supply the underlying records, question and output format. Keep the reference definition in the verifier. Never invent an organization-specific policy or assume a synthetic definition exists in Unity Ontology. For an SDK used as a build aid, require an independently testable output. Importing the SDK alone cannot establish success.

## Check the result

Read existing deliverables inside independent unittest methods. Never regenerate them, invoke a shell, import the solution, access a service, install packages or rely on another test. Assert that required outputs exist and are valid before parsing them. A missing file must fail a required assertion without breaking test discovery. The reference must pass all tests. Empty output and a plausible weak solution must each fail a required assertion. Use a specific counterexample such as a missing customer despite a correct total.

Harbor forbids skips, expected failures, runner overrides and test hooks anywhere in tests or solutions, including comments. Never disable checks. Use a dedicated test ID per report-only observation. Only when the evidence needed for an optional measure is genuinely absent, use `from cap_observation import MissingObservation` and `raise MissingObservation("no evidence")` inside the test. A measured zero or incorrect result needs a normal assertion. Never use this signal for required checks, invalid fixtures or IDs shared with another metric.

For every report-only measure, trace three submissions through the check. What concrete artifact lets the correct reference earn 1? What plausible error earns 0? What absence makes the observation unavailable? The reference must never take the unavailable branch. If evidence depends on a source, ask for a small declarative request with the selected input and filters. Recompute from the selected fixture using trusted verifier logic. Compare both the selected source and the delivered result against the approved definition. Never execute submitted code or accept a source label alone.

Use fresh inputs for held-out work. Check record identities and multiplicity before totals. Include offsetting errors where relevant. For rates test both counts, units, rounding and the empty denominator. For decisions check withheld and returned items. Exercise replay and alternate inputs within the locked contract.

## Check a handoff

Check file and field identifiers against the contract and delivered files. Accept equivalent wording and ordering. “Replay” and “replaying” describe the same action. Avoid word lists and matching every word in a line to a column name. Require exact prose only when the approved brief does.

For verifiable rules in a guide, specify a small JSON block with keys, types and allowed values. Parse just that block. Compare its values to independent expectations and delivered facts. Reject false statements, omissions and duplicate required keys. Test behavior independently. Walk through a second correct solution with different phrasing and a plausible wrong one. Both correct solutions should pass. Fix accidental wording constraints before proposing.

## Check a bundle

Require the actual `databricks.yml` and referenced files. Specify the subset the offline verifier can parse. Use plain YAML mappings, simple lists, spaces and unique text keys. Quote dates and ambiguous strings such as "on". Avoid Compose filenames, directives, document markers, tags, anchors, aliases and merges.

```yaml
bundle:
  name: sample
include:
  - resources/report.job.yml
```

Check parsed structure, includes and entry paths against the delivered tree. Resolve paths relative to the declaring file and keep them inside the project. Reject missing entries and unsupported syntax. A local structure check cannot prove deployment. A correction must preserve all business rules. The user reviews files before Sandbox proof.
