# Recovering checks with unavailable evidence

An interrupted fourteen-case preparation left thirteen saved packages. Ten contained conditional
test skips that Harbor rejects before proof. Retrying the missing case alone would have left those
ten unverifiable.

The recovery preview rebuilt all thirteen packages from local, read-only snapshots of the plan
and saved files. Three were unchanged. Ten proposals changed the verifier pair and the test module.
Comparison of the Python syntax trees retained 61 test IDs, the conditions, and the existing assertions.
Of 25 conditional branches, 23 reported missing observations in distinct report-only tests and two
raised assertions for inconsistent inputs. All thirteen packages passed the static scan and Harbor lint.
These checks establish structure. A human still needs to decide whether the conditions express the
intended business rule.

## What the controls check

- The server tests exercise the real compiler, checksum checks and operation journal with synthetic
  files. They cover a changed source, a different owner, a partially saved copy, concurrent retries,
  conflicting files, and explicit reuse and verification.
- In a Databricks Sandbox, a synthetic inventory fixture exercised the shipped verifier scripts.
  A correct balance of 14 passed. A weak balance of 17 and an empty answer failed a required
  assertion. With a correct balance, missing lineage produced an absence marker and no numeric
  lineage score. A wrong source label produced a measured zero. A real numeric zero could pass.
  Incomplete required checks, shared IDs, a missing continuous observation, and loader, subtest
  and cleanup errors could not establish a successful proof. No model was called.
- In the final control run a broken balance check omitted the balance score. A completed check
  on an incorrect balance recorded zero. Trial ingestion tests exercise the gate's counting
  rule for ordinary agents as well as the oracle and empty controls. A required grader error
  leaves diagnostic evidence and an invalid reward. A valid report-only absence preserves the
  required result. The existing integrity and solution-timeout rules still apply.
- The offline proof and installation tests exercise the same separation with synthetic
  reports. They check the full trusted pair, metric ownership, missing and conflicting evidence,
  unchanged legacy tasks, and rejection before writing a proven receipt.
- The Chromium test uses mock services. It checks the thirteen reviewed references, the remaining
  draft request, reloads, interruption and the separate confirmation before verification.

No saved study package was executed for this check. The controls do not establish that a model will
complete the missing case, that the recovered business rules pass proof, or that a tool improves an
agent's performance.
