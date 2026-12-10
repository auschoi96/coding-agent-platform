"""Reusable process-boundary isolation helper for split-phase & grader-measured verifiers (A1b).

Shared across `run_tests.py` (Tier 1 `oracle-recomputed` and Tier 2 `parent-process`) and hidden Tier-2
verifier tests (`IsolatedGraderSession`):
- Pre-binds `libc.prctl` once at module import in the single-threaded parent (never calls `ctypes.CDLL`
  inside a post-fork `preexec_fn`).
- Hardens the grader parent with `PR_SET_DUMPABLE=0` on Linux (fail-closed if `prctl` returns non-zero).
- Enforces the Tier-2 untainted invariant (`assert_no_app_modules_loaded`): fails closed if any non-hidden
  module under `app_dir` is loaded in `sys.modules`.
- Path 1 (grader running as root, `euid == 0` — Databricks Sandbox & Colima verifier):
  - Drops every agent child/grandchild to an unprivileged uid/gid (default `65534:65534`) with
    `PR_CAPBSET_DROP(CAP_SYS_PTRACE=19)` + `PR_SET_NO_NEW_PRIVS=1` + empty supplementary groups
    (`CapEff = CapPrm = CapAmb = 0`, `NoNewPrivs = 1`).
  - Locks `oracle_priv` (`actual_dir`) and `$logs` (`/logs/verifier`) to `0700` root-owned before any
    `65534` process spawns — failing CLOSED on any `chmod` `OSError` — and restores `$logs` mode on exit.
  - Keeps `$hidden` files root-owned read-only (`0555`/`0444`) while leaving agent files under `/app`
    writable by `65534` (using sticky bit `01777` on mixed directories so `65534` can create/write its
    own files/SQLite journals without unlinking or renaming root-owned hidden files).
  - Snapshots pre-existing `65534` PIDs before `Popen`, kills the child's process group with
    `os.killpg(..., SIGKILL)`, and runs a bounded multi-pass `/proc` survivor loop (`MAX_SWEEP_PASSES = 10`)
    until a full re-scan confirms 0 post-spawn survivors — failing closed if pass 1 saw ANY survivor!
- Path 2 (grader running non-root, `euid != 0`):
  - Snapshots pre-existing PIDs (`pre_pids | ancestry`) before `Popen` (no `starttime` tick ambiguity).
  - Kills child process group and sweeps `/proc` in the same bounded 10-pass loop, failing closed on any
    post-spawn survivor.
- Strips BOTH `CAP_ORACLE_*` and `CAP_EVAL_*` from child environments in `spawn()`.

Pure standard library. Domain-agnostic.
"""

from __future__ import annotations

import ctypes
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Mapping, Sequence

_PR_SET_DUMPABLE = 4
_PR_CAPBSET_DROP = 24
_PR_SET_NO_NEW_PRIVS = 38
_CAP_SYS_PTRACE = 19
DEFAULT_AGENT_UID = 65534
DEFAULT_AGENT_GID = 65534
MAX_SWEEP_PASSES = 10
_STRIPPED_ENV_PREFIXES: tuple[str, ...] = ("CAP_ORACLE_", "CAP_EVAL_")

# Pre-bind libc.prctl in the single-threaded parent (never call ctypes.CDLL inside post-fork preexec_fn).
_LIBC = ctypes.CDLL(None, use_errno=True) if sys.platform.startswith("linux") else None
_PRCTL = _LIBC.prctl if _LIBC is not None else None


def harden_parent_dumpable() -> None:
    """On Linux, set `PR_SET_DUMPABLE=0` on the grader parent (fail closed on error)."""
    if not sys.platform.startswith("linux"):
        return
    if _PRCTL is None:
        raise RuntimeError("FAIL-CLOSED: libc.prctl unavailable on Linux")
    rc = _PRCTL(_PR_SET_DUMPABLE, 0, 0, 0, 0)
    if rc != 0:
        err = ctypes.get_errno()
        raise RuntimeError(f"FAIL-CLOSED: prctl(PR_SET_DUMPABLE, 0) failed (rc={rc}, errno={err})")


def sanitize_child_env(env: Mapping[str, str]) -> dict[str, str]:
    """Return a copy of `env` stripping every `CAP_ORACLE_*` and `CAP_EVAL_*` key."""
    return {
        k: v
        for k, v in env.items()
        if not any(k.startswith(pref) for pref in _STRIPPED_ENV_PREFIXES)
    }


def _collect_hidden_rel_paths(hidden_dir: Path | None) -> tuple[set[str], set[str]]:
    """Return `(hidden_file_rels, hidden_dir_rels)` POSIX paths relative to `hidden_dir`."""
    file_rels: set[str] = set()
    dir_rels: set[str] = set()
    if hidden_dir is None or not hidden_dir.is_dir():
        return file_rels, dir_rels
    hroot = hidden_dir.resolve()
    for top, dirs, files in os.walk(hroot):
        rel_top = Path(top).resolve().relative_to(hroot)
        if rel_top != Path("."):
            dir_rels.add(rel_top.as_posix())
        for d in dirs:
            p = (rel_top / d).as_posix() if rel_top != Path(".") else d
            dir_rels.add(p)
        for f in files:
            p = (rel_top / f).as_posix() if rel_top != Path(".") else f
            file_rels.add(p)
    return file_rels, dir_rels


def assert_no_app_modules_loaded(
    app_dir: Path,
    *,
    allowed_hidden_dir: Path | None = None,
    allowed_prefixes: Sequence[str] = (),
) -> None:
    """Fail closed if any non-hidden module whose file/path lives under `app_dir` is in `sys.modules`."""
    resolved_app = app_dir.resolve()
    hidden_files, hidden_dirs = _collect_hidden_rel_paths(allowed_hidden_dir)
    own_pkg = __name__.split(".", 1)[0]
    allow_set = {own_pkg, *allowed_prefixes}

    def _is_allowed_path(path_obj: Path) -> bool:
        try:
            rel = path_obj.resolve().relative_to(resolved_app).as_posix()
        except ValueError:
            return True
        if rel in hidden_files or rel in hidden_dirs:
            return True
        return any(rel.startswith(hd + "/") for hd in hidden_dirs)

    def _is_allowed_name(mod_name: str) -> bool:
        return any(mod_name == pref or mod_name.startswith(pref + ".") for pref in allow_set)

    tainted: list[str] = []
    for name, mod in list(sys.modules.items()):
        if mod is None or _is_allowed_name(name):
            continue
        mod_file = getattr(mod, "__file__", None)
        if isinstance(mod_file, str) and mod_file:
            try:
                p = Path(mod_file).resolve()
                if (p == resolved_app or resolved_app in p.parents) and not _is_allowed_path(p):
                    tainted.append(f"{name}:{p}")
                    continue
            except OSError:
                continue
        mod_path = getattr(mod, "__path__", None)
        if mod_path is not None:
            for entry in list(mod_path):
                if isinstance(entry, str) and entry:
                    try:
                        p = Path(entry).resolve()
                        if (p == resolved_app or resolved_app in p.parents) and not _is_allowed_path(p):
                            tainted.append(f"{name}:{p}")
                            break
                    except OSError:
                        continue
    if tainted:
        raise RuntimeError(
            f"FAIL-CLOSED: agent module(s) loaded into grader process: {', '.join(sorted(tainted)[:8])}"
        )


def prepare_writable_app_excluding_hidden(
    app_dir: Path,
    *,
    hidden_dir: Path | None = None,
    agent_uid: int = DEFAULT_AGENT_UID,
    agent_gid: int = DEFAULT_AGENT_GID,
) -> None:
    """When running as root, keep `$hidden` files root-owned read-only while letting `agent_uid` write under `app_dir`.

    Mixed directories containing both root-owned hidden files and agent files get `root:root` + sticky `01777`
    so `agent_uid` can create/modify/delete its own files (e.g. SQLite temp journals, `__pycache__`) while the
    kernel forbids unlinking or renaming root-owned hidden files.
    """
    if not (sys.platform.startswith("linux") and os.geteuid() == 0):
        return
    resolved_app = app_dir.resolve()
    hidden_files, hidden_dirs = _collect_hidden_rel_paths(hidden_dir)
    # Any directory that is an ancestor of a hidden file/dir must remain root-owned with sticky bit so 65534 cannot unlink hidden entries.
    mixed_dirs: set[str] = {"."}
    for rel in hidden_files | hidden_dirs:
        cur = Path(rel).parent
        while cur != Path("."):
            mixed_dirs.add(cur.as_posix())
            cur = cur.parent

    # First ensure non-hidden agent files/dirs are owned by agent_uid and writable.
    for top, dirs, files in os.walk(resolved_app, followlinks=False):
        top_path = Path(top)
        rel_top = top_path.relative_to(resolved_app)
        rel_top_str = "." if rel_top == Path(".") else rel_top.as_posix()
        if rel_top_str in hidden_dirs:
            os.chown(top_path, 0, 0)
            os.chmod(top_path, 0o555)
        elif rel_top_str in mixed_dirs:
            os.chown(top_path, 0, 0)
            os.chmod(top_path, 0o1777)
        else:
            os.chown(top_path, agent_uid, agent_gid)
            os.chmod(top_path, 0o755)
        for fname in files:
            fpath = top_path / fname
            if fpath.is_symlink():
                continue
            rel_f = (rel_top / fname).as_posix() if rel_top != Path(".") else fname
            if rel_f in hidden_files or any(rel_f.startswith(hd + "/") for hd in hidden_dirs):
                os.chown(fpath, 0, 0)
                os.chmod(fpath, 0o444)
            else:
                os.chown(fpath, agent_uid, agent_gid)
                st_mode = fpath.stat().st_mode & 0o777
                os.chmod(fpath, st_mode | 0o600)


def _read_proc_status(pid: int) -> dict[str, str]:
    try:
        text = Path(f"/proc/{pid}/status").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return {}
    out: dict[str, str] = {}
    for line in text.splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            out[k.strip()] = v.strip()
    return out


def _proc_uids(status: dict[str, str]) -> set[int]:
    raw = status.get("Uid", "")
    return {int(tok) for tok in raw.split() if tok.isdigit()}


def _is_zombie(status: dict[str, str]) -> bool:
    return status.get("State", "").startswith("Z")


def _list_proc_pids() -> list[int]:
    if not os.path.isdir("/proc"):
        return []
    return [int(entry) for entry in os.listdir("/proc") if entry.isdigit()]


def _grader_ancestry() -> set[int]:
    anc: set[int] = set()
    cur = os.getpid()
    for _ in range(64):
        if cur <= 1 or cur in anc:
            break
        anc.add(cur)
        st = _read_proc_status(cur)
        ppid_s = st.get("PPid", "")
        if not ppid_s.isdigit():
            break
        cur = int(ppid_s)
    return anc


def _find_survivors(*, target_uid: int, allowed_pids: set[int]) -> list[int]:
    survivors: list[int] = []
    for pid in _list_proc_pids():
        if pid in allowed_pids or pid <= 1:
            continue
        st = _read_proc_status(pid)
        if not st or _is_zombie(st):
            continue
        if target_uid in _proc_uids(st):
            survivors.append(pid)
    return sorted(survivors)


def snapshot_pre_spawn_pids(*, is_root: bool, agent_uid: int = DEFAULT_AGENT_UID) -> set[int]:
    """Snapshot pre-existing PIDs before spawning any agent child (single source of truth for root & non-root)."""
    if not sys.platform.startswith("linux"):
        return set()
    ancestry = _grader_ancestry()
    if is_root:
        pre_agent = set(_find_survivors(target_uid=agent_uid, allowed_pids=ancestry))
        return pre_agent | ancestry
    return set(_list_proc_pids()) | ancestry


def sweep_survivors(
    *,
    target_uid: int,
    baseline_pids: set[int],
    max_passes: int = MAX_SWEEP_PASSES,
    sleep_sec: float = 0.05,
) -> list[int]:
    """SIGKILL post-spawn survivors in a bounded loop until a full re-scan finds 0.

    Returns every survivor PID detected across passes (non-empty means pass 1 saw a post-spawn
    survivor -> caller MUST fail closed!).
    """
    if not sys.platform.startswith("linux"):
        return []
    detected: list[int] = []
    allowed = baseline_pids | _grader_ancestry()
    for _pass in range(max_passes):
        found = _find_survivors(target_uid=target_uid, allowed_pids=allowed)
        if not found:
            break
        for pid in found:
            if pid not in detected:
                detected.append(pid)
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
        time.sleep(sleep_sec)
    still_alive = _find_survivors(target_uid=target_uid, allowed_pids=allowed)
    for pid in still_alive:
        if pid not in detected:
            detected.append(pid)
    return detected


def make_preexec_fn(*, drop_to_uid: int | None, drop_to_gid: int | None):
    """Build a post-fork `preexec_fn` using ONLY pre-bound `_PRCTL` (no `ctypes.CDLL` after fork)."""
    prctl_fn = _PRCTL

    def _preexec() -> None:
        if prctl_fn is None:
            return
        if drop_to_uid is not None and drop_to_gid is not None:
            # Drop CAP_SYS_PTRACE from bounding set (best-effort if already dropped by container runtime).
            prctl_fn(_PR_CAPBSET_DROP, _CAP_SYS_PTRACE, 0, 0, 0)
            rc_nnp = prctl_fn(_PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)
            if rc_nnp != 0:
                raise RuntimeError(f"prctl(PR_SET_NO_NEW_PRIVS) failed: rc={rc_nnp}")
            os.setgroups([])
            os.setgid(drop_to_gid)
            os.setuid(drop_to_uid)
        else:
            rc_nnp = prctl_fn(_PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)
            if rc_nnp != 0:
                raise RuntimeError(f"prctl(PR_SET_NO_NEW_PRIVS) failed: rc={rc_nnp}")

    return _preexec


def lock_dir_0700_root(target_dir: Path) -> int:
    """Lock `target_dir` to `0700` (returning previous mode). Fails CLOSED on any `OSError`."""
    if target_dir.is_symlink() or not target_dir.is_dir():
        raise RuntimeError(f"FAIL-CLOSED: cannot lock non-directory/symlink path: {target_dir}")
    prev_mode = target_dir.stat().st_mode & 0o7777
    os.chmod(target_dir, 0o700)
    return prev_mode


class IsolatedGraderSession:
    """Context manager coordinating parent hardening, unprivileged child execution,
    daemon teardown/fail-closed detection, and private actuals writing."""

    def __init__(
        self,
        *,
        app_dir: Path,
        actual_path: Path,
        logs_dir: Path | None = None,
        hidden_dir: Path | None = None,
        agent_uid: int = DEFAULT_AGENT_UID,
        agent_gid: int = DEFAULT_AGENT_GID,
    ) -> None:
        self.app_dir = app_dir.resolve()
        self.actual_path = actual_path.resolve()
        self._requested_logs_dir = logs_dir
        self.hidden_dir = hidden_dir.resolve() if hidden_dir is not None else (
            Path(os.environ["CAP_HIDDEN"]).resolve() if os.environ.get("CAP_HIDDEN") else None
        )
        self.is_linux = sys.platform.startswith("linux")
        self.is_root = self.is_linux and os.geteuid() == 0
        self.agent_uid: int | None = agent_uid if self.is_root else None
        self.agent_gid: int | None = agent_gid if self.is_root else None
        self.baseline_pids: set[int] = set()
        self.detected_survivors: list[int] = []
        self._input_stage_dir: Path | None = None
        self._agent_tmp_dir: Path | None = None
        self._logs_dir: Path | None = None
        self._logs_prev_mode: int | None = None

    def __enter__(self) -> IsolatedGraderSession:
        harden_parent_dumpable()
        assert_no_app_modules_loaded(self.app_dir, allowed_hidden_dir=self.hidden_dir)
        actual_dir = self.actual_path.parent
        actual_dir.mkdir(parents=True, exist_ok=True)
        # Fail closed on chmod OSError when locking actual_dir (oracle_priv) and $logs under root.
        if self.is_root:
            os.chmod(actual_dir, 0o700)
            logs_candidate = (
                self._requested_logs_dir
                if self._requested_logs_dir is not None
                else Path(os.environ.get("CAP_LOGS", "/logs/verifier"))
            )
            if logs_candidate.exists() or logs_candidate.is_symlink():
                self._logs_prev_mode = lock_dir_0700_root(logs_candidate)
                self._logs_dir = logs_candidate
            self._agent_tmp_dir = Path(tempfile.mkdtemp(prefix="cap-agent-tmp."))
            os.chown(self._agent_tmp_dir, self.agent_uid or DEFAULT_AGENT_UID, self.agent_gid or DEFAULT_AGENT_GID)
            os.chmod(self._agent_tmp_dir, 0o700)
        else:
            os.chmod(actual_dir, 0o700)
        if self.is_linux:
            self.baseline_pids = snapshot_pre_spawn_pids(
                is_root=self.is_root,
                agent_uid=self.agent_uid or DEFAULT_AGENT_UID,
            )
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        if self._logs_dir is not None and self._logs_prev_mode is not None:
            try:
                os.chmod(self._logs_dir, self._logs_prev_mode)
            except OSError:
                pass
        if self._agent_tmp_dir is not None and self._agent_tmp_dir.exists():
            shutil.rmtree(self._agent_tmp_dir, ignore_errors=True)
        if self._input_stage_dir is not None and self._input_stage_dir.exists():
            try:
                for p in sorted(self._input_stage_dir.rglob("*"), reverse=True):
                    try:
                        os.chmod(p, 0o700 if p.is_dir() else 0o600)
                    except OSError:
                        pass
                os.chmod(self._input_stage_dir, 0o700)
                shutil.rmtree(self._input_stage_dir, ignore_errors=True)
            except OSError:
                pass

    def stage_readable_input(self, src_file: Path) -> Path:
        """Stage a read-only (`0555` dir / `0444` file) copy outside `0700` oracle dir for `agent_uid`."""
        if not self.is_root:
            return src_file
        if self._input_stage_dir is None:
            self._input_stage_dir = Path(tempfile.mkdtemp(prefix="cap-ro-in."))
            os.chmod(self._input_stage_dir, 0o755)
        dst = self._input_stage_dir / src_file.name
        shutil.copyfile(src_file, dst)
        os.chmod(dst, 0o444)
        os.chmod(self._input_stage_dir, 0o555)
        return dst

    def spawn(
        self,
        cmd: Sequence[str],
        *,
        env: Mapping[str, str],
        pass_fds: Sequence[int] = (),
        stdout: Any = subprocess.PIPE,
        stderr: Any = subprocess.PIPE,
        text: bool = True,
    ) -> subprocess.Popen:
        """Spawn an isolated child with `start_new_session=True`, sanitized env (`CAP_ORACLE_*` + `CAP_EVAL_*`
        stripped), dedicated `TMPDIR`, and privilege/capability drop."""
        sanitized_env = sanitize_child_env(env)
        if self._agent_tmp_dir is not None:
            sanitized_env["TMPDIR"] = str(self._agent_tmp_dir)
            sanitized_env.setdefault("HOME", str(self._agent_tmp_dir))
        else:
            sanitized_env.setdefault("HOME", "/tmp")
        preexec = make_preexec_fn(drop_to_uid=self.agent_uid, drop_to_gid=self.agent_gid) if self.is_linux else None
        return subprocess.Popen(
            list(cmd),
            cwd=str(self.app_dir),
            env=sanitized_env,
            pass_fds=tuple(pass_fds),
            stdout=stdout,
            stderr=stderr,
            text=text,
            start_new_session=True,
            preexec_fn=preexec,
        )

    def teardown(self, proc: subprocess.Popen, *, terminate_first: bool = True, wait_timeout: float = 5.0) -> None:
        """Kill the child's entire process group, wait for exit, then sweep `/proc` for detached survivors."""
        if proc.poll() is None:
            if terminate_first:
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except OSError:
                    try:
                        proc.terminate()
                    except OSError:
                        pass
                try:
                    proc.wait(timeout=wait_timeout)
                except subprocess.TimeoutExpired:
                    pass
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
        if proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass
            try:
                proc.wait(timeout=wait_timeout)
            except subprocess.TimeoutExpired:
                pass

        if not self.is_linux:
            return
        target_uid = self.agent_uid if (self.is_root and self.agent_uid is not None) else os.geteuid()
        for pid in sweep_survivors(target_uid=target_uid, baseline_pids=self.baseline_pids):
            if pid not in self.detected_survivors:
                self.detected_survivors.append(pid)

    def write_actuals(self, payload: dict[str, Any]) -> None:
        """Verify untainted grader state and zero detached survivors, then atomically write `0600` actuals."""
        assert_no_app_modules_loaded(self.app_dir, allowed_hidden_dir=self.hidden_dir)
        if self.is_linux:
            target_uid = self.agent_uid if (self.is_root and self.agent_uid is not None) else os.geteuid()
            for pid in sweep_survivors(target_uid=target_uid, baseline_pids=self.baseline_pids):
                if pid not in self.detected_survivors:
                    self.detected_survivors.append(pid)

        if self.detected_survivors:
            raise RuntimeError(
                f"FAIL-CLOSED: survivor process(es) detected after agent child exit: pids={sorted(self.detected_survivors)}"
            )

        actual_dir = self.actual_path.parent
        os.chmod(actual_dir, 0o700)
        tmp_path = actual_dir / f".actual.{os.getpid()}.tmp"
        fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(payload, fh)
        except Exception:
            try:
                tmp_path.unlink()
            except OSError:
                pass
            raise
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, self.actual_path)
        os.chmod(self.actual_path, 0o600)
