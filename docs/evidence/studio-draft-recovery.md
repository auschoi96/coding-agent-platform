# Recovering a study after an interrupted save

## Reproduction

A long preparation request saved eleven cases. The app lost authorization
before it could confirm the twelfth save. A continuation finished two more
cases, so the latest operation was ready but the overall study still lacked
one of fourteen planned cases. No proof had started. The old interface only
offered a review of the plan. A workspace migration also left the saved
files in staging, separate from the new study's activity.

## What the user can do

Open the saved design in Studio. Review and lock its criteria if it is still a
draft. Studio checks the current user's staged packages first. For matching
cases, inspect the earlier instructions, fixtures, solutions, checks and
metric definitions. A package can pass structural checks even when its
business rule needs revision. Compare the files to the current goals before
choosing which tests to reuse.

The confirmation names the cases that require new model calls. Keep the tab
open between cases. Reopening the page reads saved activity and lets you resume.
An incomplete search requires an explicit choice. If a connection fails during
an upload, check the recorded files before deciding whether to request a fresh
draft. An earlier draft may already have incurred model charges.

Verification requires a separate decision. A saved draft carries no positive
proof, approval, launch or business measurement. Review the verified suite
and its installation plan before proceeding to setup and launch.

## Checks and limits

- The route tests use the real compiler and journal with in-memory storage,
  a controlled clock and simulated model and Job responses. They exercise
  the fourteen-case sequence, two simultaneous clicks, changed permissions,
  a lost upload acknowledgment, incomplete directories, stale revisions,
  legacy names and ambiguous proof dispatch.
- The client tests cover the design lock, changing studies, leaving Studio,
  reloads, stale reads, and keeping prior work visible through a pause.
  A continuation needs the exact approved selection and a fresh receipt.
  A replay cannot authorize another model turn.
- A browser simulation at 1440 and 390 pixels used synthetic inventory
  tasks. It exercised the recovery of thirteen saved tests, one missing draft,
  review, proof progress, missing verification evidence and the proposed
  installation. It also checked that a changed checksum blocked installation.
- These tests establish recovery behavior under the simulated conditions.
  They do not establish the quality of new model output, a real proof pass
  for any recovered package, a completed live evaluation or a business gain.
