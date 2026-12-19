# Correcting one failed Studio test

## What went wrong

One of fourteen cases failed its proof. Returning to Studio restored the submission IDs but dropped the
individual outcomes. The recovery instructions pointed to the manual editor, where neither starter data
nor reference examples were editable. Changing an unrelated file in that editor could also break the
association between the case and its saved proof.

In a local replay, three synthetic CSV rows lacked a field. A disclosure check read a missing value and
raised an exception for both the reference and weak answers. Correcting only the data in a private copy
allowed all five reference checks to complete. The weak and empty submissions failed required assertions.
A separate Sandbox proof is required for any new copy. This exercise measures the test itself and
establishes no result about a coding agent.

## Evidence and limits

- `tests/admin/server/studio-proof.test.ts` exercises scoped Job and child identities, both Jobs failure
  codes, the exact failed marker, ambiguous responses and exclusion of diagnostic text. The test uses
  simulated Jobs responses. A failed Job alone cannot unlock correction.
- `tests/admin/server/studio-batch-recovery.test.ts` follows a fourteen-case study through a correction,
  concurrent requests, process restart and verification. It preserves the thirteen other receipts and
  checks that the original bytes, locked design and verifier definitions stay unchanged.
- `tests/admin/server/studio-operations.test.ts` covers lost submissions and requests that stopped before
  dispatch. Reads can discover a receipt. A subsequent explicit action records the recovered reference
  so a later visit does not rely on its position in the recent Jobs list.
- `tests/admin/server/tasks-staging.test.ts` checks the in-place editing and metric compilation restrictions
  on Studio packages. Ordinary uploaded tasks remain editable.
- `tests/admin/client/src/components/studio/PrepareTaskSuite.test.tsx` checks restoration during and after
  verification, a stale read after saving, a refused edit and the next installation preview. The client
  cannot turn an unconfirmed result into permission to resubmit a test.
- `tests/admin/client/src/lib/studio-fixtures.test.ts` covers simple CSV width hints. A suggestion is an
  editable hypothesis for synthetic categories. The user must still validate its meaning. Quoted records
  and unfamiliar headers do not get automatic field insertions.
- Offline Chromium checks used synthetic responses on desktop and two narrow viewports. They exercised
  keyboard and touch interaction, dropped responses, stale reads, navigation and explicit verification.
  They did not submit a real Job, approve a change, or measure business value.

The daily staging cleanup still applies. The operation history stores identifiers and checksums. It
cannot reconstruct expired file contents.
