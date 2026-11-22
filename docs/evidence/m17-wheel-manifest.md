# M17: the eval wheel builds from a release (manifest mode), 2026-11-21

`evals/harbor/build_wheel.py` lists the wheel's files with git, so it can't run in a release, which has no `.git`. cap-deploy
(M17 PR-2a) will deploy from a release, and PR-0 will build the release in CI. The wheel's version hashes each file's path, executable
bit and bytes. An unzipped release can lose the bits, and a lost bit gives every eval Job a new wheel.

## What changed
- **One source of modes, git's.**
  - In a checkout, the mode now comes from the index (`git ls-files -s`), not the filesystem. A checkout with `core.fileMode=false`
    can have wrong bits while `git status` is clean. The bytes still come from the working tree, so a release builds the same wheel as
    a *clean* checkout of its commit. A checkout also refuses an unresolved merge and a file whose folder leads outside it.
  - In a release (no `.git`, a root `MANIFEST`), the mode comes from `MANIFEST`.
- **`MANIFEST`**: one line per file the commit tracks, `<git mode> <sha256> <path>\n`, sorted by path, UTF-8, no timestamps.
  - `build_wheel.py --write-manifest <file> [--commit <rev>]` writes it from the commit's objects (`git ls-tree`, `git cat-file`), so the
    index and working tree can't reach it. It prints the commit's full SHA, which the release archives.
  - It lists every tracked file. The wheel's roots and filters apply when a release is built, since a release carries bundles and
    infra too.
  - It refuses a symlink (120000), a submodule (160000), a path that isn't UTF-8 or holds a control character, and a tracked root
    `MANIFEST`.
- **Reading a release:**
  - First, every line is checked: field count, mode, a lowercase SHA-256, a plain relative path (no absolute path, and no empty, `.`
    or `..` part), strict path order.
  - Then each file the wheel ships must resolve inside the release, be a regular file and match its SHA-256.
  - A file the release has and `MANIFEST` doesn't list isn't shipped.
  - A release never calls git, so a repository around it can't change the result.
- The docstring no longer says untracked files ship (the code lists tracked files only, `ls-files --cached`). "Byte for byte" now carries
  the qualifier "with the same zlib", because the version doesn't depend on zlib but the compressed bytes do.

## Proof
- **Same wheel at `de123b0` (main before this change), macOS `/usr/bin/python3` 3.9.6.** Three builds of the same tree, each with
  identical SHA-256s:
  - the old code in a checkout;
  - the new code in a clean clone at `de123b0`;
  - the new code in a release: `git archive de123b0`, every bit set to 0644, plus the written `MANIFEST`.

  | wheel | name | SHA-256 |
  |---|---|---|
  | dev (`--kit-tests`, 381 files) | `cap_kit_evals-0.1.0+b8730924280a` (the deployed one) | `f4721807…62634e9` |
  | prod (64 files) | `cap_kit_evals-0.1.0+2676a9c57ffe` | `0757bfd9…d068a5` |

  `MANIFEST` for `de123b0` lists 673 files (580 at 100644, 93 at 100755) and has SHA-256 `db2afbe3…428f5e5a`. A second write is
  byte-identical.

  This shows the builder's new logic doesn't change a tree's wheel. It doesn't mean the deployed wheel stays: `build_wheel.py` and its
  tests are under `evals/harbor`, so they ship in the wheel, and this change's merge gives the six eval Jobs a new one. The verifier
  built a scratch commit of `de123b0` plus this change in both modes, and the wheels were identical.
- **Tests** (`evals/harbor/tests/test_build_wheel.py`, 30): a release builds its commit's wheel byte for byte; a checkout takes the bit
  from the index, and refuses an escaping folder and an unresolved merge; `--commit` only with `--write-manifest`; what a release ships; 15 bad-line refusals, each made with the first shipped file deleted, so a refusal proves no file
  was read first; a changed, missing, symlinked or escaping file; neither `.git` nor `MANIFEST`; a release inside another repository and
  a worktree; the writer's determinism, and that it describes the commit only; its three refusals; and the kit's own HEAD, both wheels,
  byte-identical from `git archive HEAD` as a checkout and as a release, with what ships equal to `MANIFEST`'s lines under the roots.
- Run on macOS (Python 3.12.5, git 2.54.0) and on Ubuntu 24.04 (Python 3.12.3, git 2.43.0, the evals-tests runner's versions).

Design review: the M17 coach and plan keeper (path checks, writer determinism, test from `git archive`), and the verifier. The verifier
reproduced byte identity before any code, and found the path traversal, the skip-worktree hole in a working-tree writer and the
filesystem bit. Its code review checked the refusal order, that a submodule is refused before any object is read, and byte identity on
the real tree, and asked for the checkout's containment and merge checks.
