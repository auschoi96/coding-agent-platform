---
name: prepare-benchmark
description: Draft one approved offline benchmark case with an independent verifier and a weak counterexample. Use during Studio case preparation.
---

# Prepare a case

Submit one compact, self-contained case directly with the proposal tool. Use tiny synthetic fixtures and table-driven tests. Supply only necessary inputs under relative paths. Starters may use .py, .json, .csv, .txt, .md, .yml or .yaml. Keep answers out of starters. Both solutions must create or update all requested files, including any other output formats.

Write each bash script to work independently from the original files. Use `python3` with standard modules such as pathlib, json and csv. Create parent directories and write the outputs before exiting. If delivering a generator, run it too. Assume no PyYAML, pandas, Spark, SDK, CLI or package installation in the solutions or verifier.

In hidden unittest checks, read the existing deliverables from relative paths. Never regenerate them, execute shell commands, import the solution or depend on another test. Check for missing files inside test methods so a missing output fails its check without blocking discovery.

Test the handoff facts that the recipient needs. Check literal file and field identifiers against the contract and the delivered files. Never score prose by matching a list of accepted words. "Replay" and "replaying" describe the same action. Do not compare every word on a line to a set of column names. Accept explanations, formatting and reordered lists wherever the contract allows.

When the guide must carry verifiable rules, specify a small JSON example inside the guide. Describe the keys, types and allowed values in the brief without giving the answer. Parse just that block. Compare its values to independent expectations. For example, check the declared output columns against the published schema and a recovery policy against expected behavior. Keep behavioral tests independent. A false statement, a missing field and a duplicated required key must each fail. Only require exact prose or layout when the saved brief explicitly requires it.

Before returning tests, walk through a second correct solution with different phrasing and a plausible wrong one. The two correct solutions must pass the same checks. Fix accidental wording constraints before proposing. Never claim a walk-through is an executed test.

Use fresh inputs for held-out work. Check record identities and multiplicity before totals. Include an offsetting error that preserves the headline where relevant. For rates check both counts, units, rounding and the empty denominator. For decisions check what was withheld as well as what was returned. Keep these checks within the locked contract.

For a Databricks bundle, require the actual `databricks.yml` and referenced local files. Use plain YAML mappings, simple lists, spaces and unique text keys. Quote ambiguous strings such as dates and "on". Avoid Compose filenames, directives, document markers, tags, anchors, aliases and merges. State the exact subset the offline verifier can parse and give a valid example such as

```yaml
bundle:
  name: sample
include:
  - resources/report.job.yml
```

Check parsed structure, local includes and entry paths against the delivered tree. Resolve references relative to the declaring file and keep them inside the project. Reject missing entries and unsupported syntax. Grade the requested behavior independently of formatting or the tool used. Never claim a local structure check proves deployment.

Give both agents the same brief. Mention that available tools and libraries may be used if appropriate. Keep the answer and scoring rules hidden from the agent. When measuring a lookup, provide the underlying records, the question and the output format. Keep the independent reference definition in the verifier only. Never invent an organization-specific policy or assume that a synthetic definition exists in Unity Ontology. When testing an SDK as a build aid, require an output that can be checked away from the build machine. Never require a particular import as a substitute for correct behavior.

Use the saved task, applicable metric names and locked success criteria exactly. Keep starter files, reference output and hidden inputs separate. Compute expected values from independent fixtures. Use a plausible weak answer that fails for the specific reason the customer cares about, such as a missing customer despite a correct grand total. Ensure empty output fails. Require evidence for each applicable check. Exercise replay and alternate inputs when the contract requires them.

Never run customer commands, contact services or install packages from a verifier. Do not turn an installation requirement into a file-existence test. If offline verification cannot represent the requested work, explain what is missing without claiming the case was built. For a correction, fix mechanical test identifiers or packaging only. Never change scoring, drop an inconvenient case or relax a requirement. An approved draft still needs independent verification.
