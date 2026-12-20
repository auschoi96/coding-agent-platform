# Publishing a large benchmark installation

An apply planned 14 evaluation Job updates. It completed deployment and its replan, then raised
`OSError: Argument list too long` while publishing the inputs. The install record still pointed to the
previous snapshot. The temporary folder contained a complete, readable manifest and every expected file.
The failing code performed a directory rename after verification. No command-line argument expansion
occurs in that function.

## Recovery evidence

The approved tree contained 733 payload files and 353 directories. Its manifest matched the digest in
the approved plan. Reconstructing the change against the 502 preceding files gave 215 task files,
14 proof receipts and two suite files. Verification matched the original proof IDs and the checksums
of the installed packages, including the expected proof status in each task's metadata.

With explicit owner approval, the operator created the missing objects through the Files API, verified
the complete listing and every byte, then uploaded the manifest with overwrite disabled. The normal
recovery notebook invoked the deployment Job for the original change and plan. Its approval and input
checks passed, the fresh plans were empty, and it reused the verified snapshot. Studio reported
14 proven tasks in the installed suite. The default suite remained unchanged.

## Regression checks

- `tests/ops/test_deploy_apply.py` exercises a 733-file upload with directory renames forbidden, bounded
  concurrent uploads, delayed visibility, interrupted publication, a lost acknowledgement, an existing
  manifest, conflicting data, extra files and links. The previous record remains intact on failure.
- `tests/admin/server/assistant/studio-discovery.test.ts` checks proof discovery for 14, 25 and 26 tasks.
  Discovery remains bounded and verifies each receipt against its installed files.
- `tests/admin/shared/studio-readiness.test.ts` distinguishes unavailable counts, an incomplete set of
  verified tasks and a complete suite.

The recovery used the real Files API and the original production deployer. Local tests exercise the new
writer with simulated storage. The release upgrade itself reuses an existing snapshot.
