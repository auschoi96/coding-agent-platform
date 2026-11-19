# Evidence: the developer installer and its updater (2026-11-15)

Goal: a developer machine without MDM gets the admin's pinned versions, configuration and policy files with one command, and keeps up
with the admin's changes on its own. Steps 2 to 5 of the plan: publishing (`infra/terraform/workspace/clients.tf`), the installer and
updater (`clients/install.sh`, custom code; Austin approved the exception on 2026-11-14), and the docs (`docs/developers.md`, quickstart
step 8).

## Publishing
`clients.tf` creates the volume `cap_gateway.clients`, uploads `clients/install.sh`, `config/<env>/client.json` and the environment's
policy files under their repository paths, and grants `READ_VOLUME` to `model_service_users` and `cap-probe`.

- Plans: 13 to add (the volume, 10 files, 2 grants; PR #110), then 1 to add (`clients/install.sh`; PR #111), 0 to change, 0 to destroy.
- After the applies, the developer listed the volume and read `config/dev/client.json` with their own profile
  (`databricks fs cat dbfs:/Volumes/<catalog>/cap_gateway/clients/...`). The published `clients/install.sh` had the same SHA-256 as the
  repository's (`aaad5e4b…`).
- The CLI's `fs cp <volume file> -` writes a local file named `-` (CLI v1.23.0); `fs cat` prints it.

## The installer on Linux (CI)
`.github/workflows/installer.yml`, as `cap-probe`, on `clients/Dockerfile.installer` (stock Ubuntu 24.04 with curl, git, Node 22.14.0 and
the Databricks CLI 1.20.0, older than the pin). It reads what Terraform published on `main`.

| Check | Result |
|---|---|
| First install | CLI 1.23.0 from its release (SHA256SUMS checked), Claude Code 2.1.312 and Codex 0.166.0 in `~/.local`, uv, `ug` at `5f72236`, `ug configure`, the policy files |
| Versions | each equals `client.json`'s pin; `databricks` on `PATH` is the one in `~/.local/bin` |
| Policy files | the environment's routing and MCP allowlist and the standard tier in `/etc/claude-code/managed-settings.d/`; the three Codex files in `/etc/codex/` as published |
| Codex MCP | `codex mcp list`: `system-ai-genie_one_mcp` enabled |
| A real call | `ug claude -p` and `ug codex exec` both answered |
| An update with nothing changed | redoes nothing |
| An update after `ug`'s pin moved | reinstalls `ug` |
| A second developer without `sudo` | over files the kit already has (the machine record matches them): an install needs no `sudo` or question, and its uninstall leaves root's files and record in place. With a published change the machine lacks: the install is refused without a terminal (no tools changed), a per-user install with `--no-policies` works, and an update gives one notice, then `notice sent before` without another |

Runs: `43699773497` (PR #111, before the Codex files were left as published) and `43703165129` (PR #112, with the Codex files as published).

## Offline paths (the client image, stub CLIs)
- An expired sign-in in an update: one notice, then a log line within 6 hours; exit 0.
- Node gone from the saved directory (nvm, fnm): one notice; exit 0.
- No `--env`: an error. The self-copy lands when the published copy can't be read.
- Under the reviewer's runs: a stale drop-in removed with `sudo -n` (a path with spaces on bash 3.2 too); a failed `npm` puts a native
  `claude` back; a changed published copy is switched to once, without a loop.
- The review's two known lows, fixed afterwards (2026-11-15). When the volume is known at the start (every update, or an install with
  `--volume`), the curl, tar and git checks run after the self-update, so a machine without one still receives the admin's fixed
  installer; an install without `--volume` checks first, as before. The Node and policy notices now name the volume. With `git`
  removed, main's copy exited without fetching the published installer and the fixed copy switched to it first; with Node removed, the
  fixed copy's notice ends `--env dev --volume /Volumes/<catalog>/cap_gateway/clients` (the policy notice wasn't run).

## Reviews
An independent review found 3 high, 5 medium and 6 low issues in the first version, then 1 medium and 4 low in the second (among them
`sudo -n` kept as one word under `IFS='|'`, and Node used before the self-update); all fixed, and the third pass was clean. A review of
the docs found that rewriting Codex's `command = "ug"` to each user's path made the files differ from what's published, so a fleet's
configuration management and the installer would overwrite each other, and only the last user's Codex had Genie One. The installer now
installs both files as published: Codex matches `command = "ug"` as the same string (gap 40) and each user's `PATH` finds their own `ug`,
as in policy-accept's container.

## Round 3 (2026-11-17): the machine-wide record, second users, takeovers
Container runs (Colima, `cap/installer-test:local`: the installer's test machine with a stub `databricks`, the real `ug` at its pinned
commit from GitHub, and a variant that skips the workspace call of `ug configure`; no workspace, no credentials). Each scenario starts
from a fresh container.
- The verifier's round-2 scripts (`~/.cap-dev/tmp/verify-installer-r2/`): s1 (a second user's uninstall keeps root's files; the
  second user's updater says nothing), s2 and s3 (ug's workspace file: two takeovers keep two backups; uninstall restores the newest),
  s4 (files already the kit's, no record: adopted, no prompt; `--no-policies` leaves ug's file), s5 (password-sudo and no-sudo users:
  an updater run makes no sudo call; a paused updater installs nothing; a held lock exits 1), s6 (a refused uninstall changes nothing;
  a record with stray lines is cleaned up), s8 (the `cat install.sh | bash -s` form). s7 (ug restore by content hash) ran in round 2.
- Round-3 scenarios: a dev without sudo is refused on uninstall and root keeps the files; a dev with sudo is recorded, and both
  uninstall orders work; `--no-policies` leaves another workspace's ug file and prints what it means; a changed policy file gives one
  notice per change, not per run; a failed restore keeps the original and its record line; the takeover moves ug's file aside before
  `ug configure`.
- Earlier local scenarios on the same stubs: refusals without a terminal, the takeover and restore (content hash of the pinned ug), the
  no-sudo notice, the paused updater, the ug file, the second user, the published-copy trap (the volume publishes main's installer; the
  PR's copy installs, self-updates and uninstalls), and the pause, takeback and move-aside collisions.

Not run here (CI only, `installer.yml`, with the workspace): `ug configure` against the workspace, the `databricks fs cat` comparison of
`/etc/codex/managed_config.toml` with the published file, the real CLI's notice text, and every heredoc step as written (each is checked
with `bash -n` only). Not run anywhere: launchd and systemd (no user session in the containers), and macOS.

## Round 4 (2026-11-17): per-user and machine-wide uninstall, the holes in the other-user scan
The scan of other users' homes is gone. `--uninstall` is per user (no sudo, never refused for other users, never touches a machine-wide
file, and offers the machine part on a terminal). `--uninstall-machine` (sudo, or root) lists the other users with the kit by uid
(`getent passwd`; a skipped invoking user; the kit's `installed` marker, written when an install succeeds and, since round 5, by every
update too), asks on a terminal (default
no) or needs `--yes`, removes each recorded file whose checksum matches, puts back its newest original, and lists older backups it keeps.
The record is `path|sha|backup|kind`; the record and the adoption of identical files are written under a machine lock.

Container runs (Colima, same harness as round 3; no workspace):
- Verifier round 4, r1 to r6 (the scripts still describe the old flow in places, so the results read as follows): r1 and r2 (a no-sudo
  uninstall now succeeds and leaves the machine files; the root's per-user uninstall leaves the machine files, as designed; a refused
  install leaves no marker); r3 (identical files, no-sudo install, as before); r4 (the second takeover keeps both originals; a per-user
  uninstall leaves the files, so the machine part is still needed); r5 (a password-sudo user's terminal install and uninstall: the
  password is typed at the wrong prompt in the script, since "Continue?" now comes first; nosudo keeps the kit); r6 (one notice per
  change, none on a repeat).
- Verifier round 2, s1 to s8: s1 (dev's updater is quiet after root's per-user uninstall); s2 and s3 (two takeovers keep both
  originals; the machine part restores the newest, which s2 and s3 run by hand; their per-user uninstall now leaves the ug file as
  designed); s4 (identical files: adopted, no prompt); s5 (no sudo call in the updater, the pause, the lock exits 1); s6 (a refused
  uninstall changes nothing; the per-user uninstall removes this user's units and reports the machine files); s8 (the pipe form).
- Local scenarios: the takeover and restore, the no-sudo notice, the pause, the ug file, the second user, the published-copy trap, and
  the takeback and move-aside collisions, updated to the two uninstalls. The machine part: M1 (dev without sudo uninstalls; root's
  tools stay; the machine part without `--yes` refuses), M3 (the machine part with `--yes` removes the files and the record), M4 (a
  takeover, then the newest original comes back with its 0640 mode), M5 (a changed file is left; a held lock refuses), M6 (a 0750 home is
  listed through sudo; the invoking user is not), M7 (a refused install leaves no marker), the terminal offer (default no; yes removes),
  and the sudo probe (a pending change is applied once sudo is available, at most one probe an hour before that).
- CI emulation (the step's logic in a container, with the stub CLI and the installer variant that skips the workspace call): the
  second-user step, the dev section, the takeover step, the refusal step.

Not run here (CI only, with the workspace): the real `ug configure`, the install's own pins and the real `ug claude`/`codex` calls, the
`cmp` of `/etc/codex/managed_config.toml` with the published file, and every step as written (they are checked with `bash -n`). Not run
anywhere: launchd and systemd (no user session in the containers), and macOS (the user list there uses `/Users/*` when `getent` is absent,
which is untested).

## Rounds 5 to 9 (2026-11-17): the machine part for later, the second question, and what uninstall can't prove
Round 5 changed, after the round-4 review: the copy of the installer that `--uninstall` prints for the machine part moved from a fixed
`/tmp` name (another user could plant it) to a private `mktemp -d` folder, checked before it's printed; the terminal offer asks only
whether to go on, and the machine part lists the other users after `sudo` and asks again; every update writes the `installed` marker, so
users set up by an earlier installer are listed; the machine lock waits about a minute and treats a lock older than an hour as stale; a
policy change that waits for `sudo` probes for it at most once an hour.

The round-5 review (container runs, `~/.cap-dev/tmp/verify-installer-r5/`, same harness as rounds 3 and 4) confirmed: a no-sudo user's
per-user uninstall makes no `sudo` call (q1); a planted file isn't used and another user can't enter or move the private folder (q1, t1);
the printed command works as root (t1); the offer asks again after the list (t2, q1); an older user's updater writes the marker and is
then listed (q2); three updater runs inside an hour make one `sudo` probe, and a cached ticket is used on the next one (q2); a stale lock
is removed, a held one makes the run wait and then refuse, and two runs at once over five changes leave the record, the file and the
published copy equal (q3, t4); `--uninstall-machine` refuses without a terminal or `--yes`, and as a user without `sudo` creates no
per-user folders (q3). It also found:
- **The kept copy could be swapped.** With a `TMPDIR` that's world-writable without the sticky bit (a misconfiguration), another user
  moved the private folder after the check and put their own `install.sh` in its place, and root ran it (t1d; run again on the round-5
  installer: "ran as: root"). Round 6 moved the copy to `~/.cache/cap-kit-uninstall/` with ownership and mode checks, and the round-6
  review swapped that too: in a `~/.cache` writable by a shared primary group (g1; on macOS every account's group is `staff`), through a
  home writable by that group (g1b), and through a `~/.cache` that links into a world-writable folder without the sticky bit (g2). Each
  time root ran the other user's file (g1b and g2 run again on the round-6 installer: "ran as: root"). Its "sudo failed" message also
  pointed an admin at the developer's copy, and a second `--uninstall` run from the copy deleted it (g3).
- **Round 7 removes the cause: root never runs a file a user could change, so no copy is kept anywhere.** The machine part runs in the
  same run, when `--uninstall` offers it on a terminal (each change through `sudo`, after `sudo -v`), or later straight from the volume:
  `databricks fs cat dbfs:<volume>/clients/install.sh [--profile p] | /usr/bin/sudo -H /bin/bash -p -s -- --uninstall-machine` (round
  9's form), with the volume and profile from `install.conf`. `--uninstall` prints it at the start, before it removes the pinned
  Databricks CLI (the command needs a CLI: the developer's own or an admin's), and the "needs sudo" and "sudo failed" paths print the
  same. It's a pipe rather than `> install.sh` and `sudo bash install.sh`: that file would be the developer's, in whatever folder
  they're in, where another user may be able to create it first, and the two-step form failed outright in a folder the developer can't
  write (P1, before the change).
- **Round 8: macOS's `sudo` keeps the caller's `HOME` and `PATH`.** Apple's sudoers keeps `HOME` and sets no `secure_path`
  (`apple-oss-distributions/sudo@802f972` `files/sudoers:23`, `config.h:1268`), so the round-7 review, on an Ubuntu sudo set up that
  way, had root source the developer's `install.conf` and run a `uname` planted in their `~/.local/bin` from the pipe (p1), source an
  `install.conf` another user planted in a group-writable home (p2), and run a planted `ls` and `test` in the in-process offer, where
  commands through `sudo` were looked up in the caller's `PATH` (p4). Round 8: the machine part sets `PATH=/usr/bin:/bin:/usr/sbin:/sbin`
  and unsets `TMPDIR` before any command and adds no `~/.local/bin` or Node folder; `install.conf` is never sourced outside the user's own
  updater, and the command's volume and profile are read from it as data (plain names and paths only, else the placeholders); every
  command through `sudo` is an absolute path that exists on macOS and Ubuntu (`/bin/test`, `/bin/ls`, `/bin/cat`, `/usr/bin/true`, as
  `/bin/mkdir`, `/bin/rm`, `/bin/cp` and `/usr/bin/install` already were); the printed command is `sudo -H /bin/bash`, so `HOME` is
  root's and `bash` isn't looked up in the caller's `PATH`. As root in the other modes, the installer refuses on macOS and when `HOME`
  isn't root's own (a developer's `sudo bash install.sh` on macOS), and otherwise replaces the inherited `PATH` with the system's plus
  root's own `~/.local/bin` (a fixed system `PATH` alone would break root's own install, which CI runs). The uninstall also says the
  machine part ends with "machine-wide part done": a failed fetch gives `bash -s` no input and the pipeline exits 0 (p3), so the missing
  line is the sign, and an admin doing it for someone uses the kit's own volume path, not one a user printed.
- **Round 9: the round-8 review's nits.** Root in a home it owns but others can write still ran another user's file (e3: `HOME=/tmp`,
  mal's `/tmp/.local/bin/uname`). As root, outside the machine part, the installer now requires `$HOME`, `~/.local`, `~/.local/bin`,
  `~/.local/share`, the updater's copy `~/.local/share/cap-kit/install.sh`, `~/.config`, `~/.config/cap-kit`, `install.conf` and Node's
  folder, where they exist, to be root's and not group- or other-writable (for a link, its target), and refuses otherwise. Bash takes
  `EUID`, `UID` and `OSTYPE` from the environment (e1b: a user with `EUID=0` set took the root branch), so root and macOS are decided with
  `/usr/bin/id -u` and `/usr/bin/uname -s`. `sudo` is `/usr/bin/sudo` in the in-process offer and in the printed command, which is
  `/usr/bin/sudo -H /bin/bash -p -s` (`-p`: bash reads no `BASH_ENV`, `ENV` or functions from the environment). The hint no longer
  contains the success marker, so "machine-wide part done" appears only when the machine part finishes. The new check also found that
  the test image had `/usr/local/bin`, `node`, `npm` and `databricks` owned by uid 1001 (tar as root keeps an archive's owners; Node's
  is 1001), the first user CI adds, so CI's root install ran files that user could replace: `clients/Dockerfile.installer` now extracts
  both with `--no-same-owner` and fails the build if anything under `/usr/local` isn't root's.
- **The uninstall's closing line was wrong.** It said a second run of the installer records tools that predate the record. It doesn't:
  on a machine set up by main's installer and then this one, `claude`, `codex` and `databricks` stayed after `--uninstall` (t5), because
  the installer skips them when they're already at the pins and can't prove it installed them. That stays (claiming them could delete a
  user's own tools); the uninstall now names each `claude`, `codex`, `databricks` or `uv` in `~/.local/bin` it has no record of
  installing, with the commands to remove them by hand, and any `.before-cap-kit` copies; `docs/developers.md` says the same.
- **Smaller ones, fixed in round 6.** Root wasn't listed when the machine part ran under `sudo` (`HOME` was root's); `--uninstall --yes`
  in a terminal skipped the question after the list; a full machine uninstall left an empty `/etc/cap-kit`, and one on a machine without
  the kit created it; a failed `sudo` said "couldn't reach /etc/cap-kit"; a failed `mktemp -d` left the per-user lock. Not changed: a kit
  file another tool made 0600 is read with `sudo -n /bin/cat` by each updater run, a failed attempt in the sudo log each time (t7), rare
  enough to leave.

Round 7's runs (`~/.cap-dev/tmp/installer-r6/out/r7/`) and round 8's (`~/.cap-dev/tmp/installer-r8/out/full/`; the round-5 stubs, also
linked into `/usr/local/bin`, where the image keeps Node and the CLI, because root's install no longer sees the caller's `PATH`):
- The round-5 scripts (q1 to q4, r1 to r6, s1 to s6 and s8, t2, t4 to t7, the CI emulations): the same results as before, except where the
  behavior changed on purpose: the volume command instead of a copy path (q3, q4, s1, s6, t5, ci-takeover), the question after the list
  asked with `--yes` (t2), no `/etc/cap-kit` left after a full machine uninstall or created without the kit (t4, t7), and the lock
  released after a failed `mktemp -d` (t6). t1, t1d and t3 ran a kept copy and are dropped; N3, P1 and a1 cover t3's check. s7 (`ug` put
  back by content hash) needs GitHub, so it ran in none of rounds 5 to 8, only in round 2. q1 answers the second question itself: round
  5's script answered it with an end of input, which sudo's terminal handling consumes, so the run waited.
- N1 (the machine part for later): `--uninstall` creates no file outside the user's home and no `~/.cache/cap-kit-uninstall` or
  `/tmp/cap-kit.*`; it prints the volume command (with `--profile` when the install had one) before "removed the pinned Databricks CLI";
  that command, run by root with `--yes`, removes the files and `/etc/cap-kit`; the pipe form of `--uninstall` and a second
  `--uninstall` exit 0; `--uninstall-machine` as a user without `sudo` prints the same command and exits 1.
- P1: the printed command in a terminal as a user with password `sudo`: sudo's prompt, the list (root and a 0750-home user), the
  question; no leaves everything, yes removes the files and `/etc/cap-kit`.
- N2 (tools without a record): a machine set up by main's installer (which had moved the user's own `claude` aside, with a `uv` in
  `~/.local/bin`) keeps `claude`, `codex`, `databricks` and `uv`, and the uninstall names them, the commands and `claude.before-cap-kit`;
  a user installed by this version gets no such line (p5: a `uv` of the user's own is named the same way).
- N3: under `sudo` (the printed command), root is listed, also without `getent` (the macOS branch: `~root` and `/Users/*`);
  `--uninstall --yes` in a terminal asks after the list; a user without `sudo` who answers yes gets "sudo failed" with the volume command,
  and the files stay; without the kit, `--uninstall-machine` needs no `sudo` and creates nothing; older backups stay in
  `/etc/cap-kit/replaced/` and are named on every run. N4 as in round 6 (the locks).
- Round 8, on an Apple-like sudo (`env_keep` `HOME`, no `secure_path`) and on Ubuntu's: the round-7 review's p1 to p5 and q1b, and a1.
  No planted command (a1: 25 stand-ins in the developer's `~/.local/bin`, first on `PATH`; the round-8 review's a2: 45, with the same
  result) and nothing in `install.conf` runs as root: from the printed command, typed without `-H`, in the in-process offer, or in
  root's `sudo -H` install; another user's planted `install.conf` (p2) doesn't run; an `install.conf` holding shell code gives the
  placeholders. A developer's `sudo bash install.sh` is refused on the Apple-like sudo (`HOME` is theirs) and leaves no root-owned file
  in their home. A fetch that fails exits 0 with no "done" line (p3).
- Round 9 (`~/.cap-dev/tmp/installer-r9/out/suite/`, every scenario above in both sudo modes, 53 each, on the test image rebuilt with
  root-owned `/usr/local`): as before, plus the round-8 review's e1, e1b, e3 and a2. Root's install is refused for `HOME=/tmp`, a
  group-writable or linked-away `~/.local/bin`, an `install.conf` others can write, a copy of the installer another user owns, and a
  Node folder another user owns, and runs when all of them are root's (b1); `--uninstall-machine` still runs with `HOME=/tmp`, since it
  uses nothing from it. A user with `EUID=0`, `UID=0` and `OSTYPE=darwin23` set stays on the user's branch, and root with
  `OSTYPE=darwin23` isn't taken for macOS (b2, e1b). "machine-wide part done" appears once when the offer finishes and not at all when
  nothing ran (b2, a2: two lines before). A `sudo` planted in the developer's `~/.local/bin` runs neither in the offer (a2: 17 times
  before) nor from the printed command (b2, a2); `sudo -E` with `BASH_ENV`, `ENV`, `PS4` and exported functions runs nothing as root
  (e1, e1b). CI's root install, update and second-user steps pass on the rebuilt image (ci8).
- The round-6 review's scripts: g1, g1b and g2 have no copy to swap ("printed copy: none"), g3 (it ran a kept copy) is dropped, and g4 (a
  ^D at the question reads as no; an answer typed ahead of the prompt is taken) is unchanged.
- `bash -n` with bash 5 and macOS's `/bin/bash` 3.2; ShellCheck 0.9.0 (in the test container): round 5's findings plus one SC2024 note
  on `sudo -v </dev/tty` (the redirect is meant for sudo). Not run: macOS itself; the macOS refusal of root (`OSTYPE`) is untested.

## Not shown
- macOS: not run. The script is written for its `/bin/bash` 3.2, and `/bin/bash -n` (3.2.57) passes; the `/Library` path, launchd and
  the LaunchAgent are untested.
- The schedule: the container has neither launchd nor systemd, so the timers aren't tested.
- The `databricks fs cat … | bash -s` pipe with the real CLI, and a `sudo` password typed at a prompt: CI starts the installer from a
  file, as root or as another user through `runuser`, and its one terminal (`script`) is root's, with no password. Both ran only in
  containers with the stub CLI: the pipe form (`cat install.sh | bash -s`, s8 and N1), the machine part piped into
  `/usr/bin/sudo -H /bin/bash -p -s` (N1, P1, N3), and a password at sudo's prompt (t2, q1, P1, N3).
- Known low: in an update, a missing curl, tar or git is only logged (exit 1 every 15 minutes), with no desktop notice like Node's.

## Round 10 (2026-11-18): the two left-over issues
- **A failed fetch exits 1, and a fetch cut short runs nothing.** The whole script is one `{ … }` group, so `bash -s` parses all of it
  before it runs a line: a truncated copy fails with "syntax error: unexpected end of file" (exit 2) and runs nothing (checked with the
  first 6,000 bytes piped into `bash -s`). Every printed fetch (the developer page, quickstart step 8, the machine part `--uninstall`
  prints, the script's header) is `{ databricks fs cat … || echo 'echo "the installer could not be fetched" >&2; exit 1'; } | …`, so a
  failed fetch prints that and exits 1 instead of 0 (p3's case).
- **A root-only kit file is read with sudo at most once an hour.** `root_sha` and `root_exists` fall back to `sudo -n /bin/cat` and
  `sudo -n /bin/test`, which an updater run used to call every 15 minutes for a file another tool made 0600 (t7), one failed attempt in
  the sudo log each time. An update now decides once per run (`SUDO_READ`, the state key `sudo_read`) whether an hour has passed since
  the last such look; in between, a root-only path keeps the machine-wide record's checksum. `installer.yml` checks it: three updates as
  a user without sudo, with a kit file made 0600 and a sudo log on, make exactly one attempt.
- **The review of round 10 (Opus verifier) found a regression, fixed before any merge.** Between the hourly looks, a root-only file
  took the record's checksum, so for a user whose `sudo -n` works (NOPASSWD or a cached ticket) a file another tool changed counted as
  the kit's: the probe succeeded and the update overwrote it, with no copy kept (reproduced on extracted functions). Now an update that
  planned from the record plans again with sudo once the probe shows sudo works, before anything is written, and a file that
  doesn't match the record is foreign as before. Also from the review: a failed hourly look falls back to the record too (in an update
  only), so the foreign notice doesn't come back every hour; the record counts a path as present only for the kit's own policy lines
  (a `ugfile` line means the kit moved that file aside); a `sudo_read` time in the future counts as expired; the decision is made
  before `plan_policies`, so `--no-policies` runs follow it too; the script ends with `exit` inside its group, so a fetch's fallback
  can't run after a finished install. `installer.yml` adds the review's case: with NOPASSWD sudo, within the hour, a root-only file
  another tool changed (its record checksum stale) survives the update, which sends the foreign-file notice.
- **The second review pass** confirmed the re-plan, and found that a failed read with working sudo (a dangling symlink at a recorded
  path) still took the record's checksum, so it was never foreign. The decision is now one per run: an update whose hour is up makes
  one `sudo -n /usr/bin/true` probe; when sudo works it reads with sudo and a failed read means not the kit's file (as on main); when
  it doesn't, or within the hour, it makes no sudo call and uses the record; and before any write it plans again with sudo. A user
  without sudo now leaves one failed line in the sudo log an hour, not one per root-only file; `installer.yml` counts every attempt.
- **The third pass** confirmed all three reproductions and found that the hourly probe now ran for every user, a failed line an hour
  for anyone without sudo even with no root-only file. An update now plans without sudo first, and probes (at most once an hour)
  only when that plan met a root-only installed path; on success it plans again with sudo. A user with no root-only file makes no sudo
  call, as on main, apart from main's existing hourly probe while a change waits.

## Round 11 (2026-11-18): macOS, on a developer laptop that has another coding-agent setup
- **Setup.** macOS 26.7.1 on arm64, `/bin/bash` 3.2.57 (what `bash -s` runs there). The installer came from the dev volume with the
  developer page's command (the published copy matched `main` at `c593f61`, sha256 `cc16b213…`). It ran in a throwaway `HOME` with
  `--no-policies --no-schedule`, so it could write nothing machine-wide and load no LaunchAgent. `DATABRICKS_AUTH_STORAGE=plaintext`
  kept the sign-in in a file there: the laptop's CLI config stores sign-ins in the Keychain (`auth_storage = secure`). The laptop's npm
  and PyPI mirrors were passed as `npm_config_registry` and `UV_DEFAULT_INDEX`. The laptop already has another setup's machine-wide Claude
  Code settings (`/Library/Application Support/ClaudeCode/managed-settings.json`) and Codex files (`/etc/codex/`).
- **Without a terminal it refused**, as on Linux: "no tools or policy files were changed: this needs a terminal to confirm: Claude Code
  has machine-wide settings at /Library/Application Support/ClaudeCode/managed-settings.json that aren't for <host>", exit 1.
- **Install** (in a pseudo-terminal, answering `y` at `Continue? [y/N]`): the CLI 1.26.0 from its GitHub release (darwin arm64, checked
  against the release's checksums), Claude Code 2.1.312 and Codex 0.166.0 with npm, `ug` at `5f72236` with `uv`, then `ug configure`
  for Claude Code and Codex with the workspace's MCP server; exit 0. `ug`'s own sign-in step used the file in the throwaway `HOME` (the
  Keychain entry for that workspace kept its earlier modification time). `ug configure` also warned that it couldn't configure Claude
  Desktop: it takes Desktop's models only from IDs matching `\bclaude-`, which the kit's services don't (gap 72). It tries Desktop on
  Linux too, where CI's installer run gets a different warning ("Open Claude Desktop once, then run ug configure again").
- **Update:** two `--update` runs, exit 0 in 3.5 s each, nothing reinstalled.
- **`--uninstall`** removed the CLI, `ug`, Claude Code and Codex, and left `~/.ucode` and the harness settings `ug` wrote, as the
  developer page says. It printed no line for Claude Code and Codex; it does now ("removed Claude Code and Codex").
- **Nothing outside the throwaway `HOME` changed.** A snapshot before and after (local, `~/.cap-dev/tmp/mac-installer/snap.sh`: mode,
  owner, size and checksum of every file in `/Library/Application Support/ClaudeCode`, `/etc/codex`, `/etc/unitygateway`, `/etc/cap-kit`
  and `~/Library/LaunchAgents`; the real `~/.local/bin`; the shell and tool config files; the tool versions; the loaded `com.databricks.*`
  launchd jobs; the modification time of each Databricks CLI Keychain entry) was identical, except two Keychain entries that other
  processes refreshed during the test (other profiles' sign-ins).
- **But a sign-in on the server may have changed.** About five hours later the laptop's own CLI profile for the same workspace failed
  with "the refresh token is invalid" and needed a new `databricks auth login`. Its Keychain entry hadn't changed since before the
  test. The throwaway home had signed in twice to that workspace as the same user (the developer's step 1 and `ug configure`'s own
  sign-in), and a new sign-in may have replaced the older refresh token. A snapshot of local files can't show that. Next time, sign
  the throwaway home in as another user or to another workspace.
- **Not tested on macOS:** the LaunchAgent updater (its plist sets no `HOME`, so loaded from a throwaway `HOME` it would run against the
  real one), the machine-wide policy files and `--uninstall-machine` (they'd change the laptop's real Claude Code and Codex settings), and
  launching `ug claude` or `ug codex` (the other setup's machine-wide settings outrank the ones `ug` writes for the user). Linux CI covers
  the policy files, `--uninstall-machine` and the launches (`installer.yml`, `probes.yml`); no test covers the updater's schedule
  (launchd or systemd), only updater runs started by hand.
