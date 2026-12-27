"""Ownership and teardown of one ephemeral trial Sandbox. No workspace-wide sweeps."""

from __future__ import annotations

import hmac
import os
import re
import stat
import threading
import time
import uuid
from collections.abc import Callable
from contextvars import ContextVar
from pathlib import Path
from urllib.parse import urlsplit

from databricks.sdk.errors import NotFound
from databricks.sdk.service import sandbox as sb
from requests.adapters import HTTPAdapter

IDLE_MINUTES = 15
READER_LEASE_DIR = "CAP_READER_LEASE_DIR"
_sent = ContextVar[bool | None]("sandbox_request_sent", default=None)


class SandboxTransport(HTTPAdapter):
    """Prevent transparent SDK replays between an ownership check and a mutation.

    Only lifecycle calls opt in. Other traffic, including long command execution
    and file transfers, retains the SDK's usual transport and timeout behavior.
    """

    def send(self, request, **kwargs):
        sent = _sent.get()
        if sent is None or not urlsplit(request.url).path.startswith("/api/2.0/sandboxes"):
            return super().send(request, **kwargs)
        if sent:
            raise RuntimeError("Sandbox lifecycle request already sent")
        _sent.set(True)
        kwargs["timeout"] = 10
        response = super().send(request, **kwargs)
        # The SDK otherwise sleeps for the server's Retry-After even when no
        # second send is allowed. Teardown owns its own retry budget.
        if "Retry-After" in response.headers and response.status_code >= 400:
            response.close()
            raise RuntimeError("Sandbox lifecycle request throttled")
        return response


def _once(call, *args, **kwargs):
    token = _sent.set(False)
    try:
        return call(*args, **kwargs)
    finally:
        _sent.reset(token)


def _write_private(path: Path, data: bytes) -> None:
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def _read_private(path: Path | str, *, directory: int | None = None) -> bytes:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid()
                or stat.S_IMODE(info.st_mode) != 0o600 or not 0 < info.st_size <= 128):
            raise ValueError("Invalid private Sandbox record")
        data = os.read(fd, 129)
        if len(data) != info.st_size:
            raise ValueError("Incomplete private Sandbox record")
        return data
    finally:
        os.close(fd)


class ReaderJournal:
    """Bind marker contents to this private arm directory, workspace and reader.

    The parent retains its own key in memory. Only the Harbor driver needs
    the local copy, which is independent of the reader's OAuth credential.
    """

    def __init__(self, path: Path, host: str, client_id: str, *, create: bool = False):
        self.path = path
        self.host = host.rstrip("/")
        self.client_id = client_id
        key_file = path.parent / "lease-key"
        if create:
            path.mkdir(mode=0o700)
            key = os.urandom(32)
            _write_private(key_file, key)
        else:
            key = _read_private(key_file)
        if len(key) != 32 or not self.host or not client_id:
            raise ValueError("Missing private Sandbox binding")
        self._key = hmac.digest(key, f"{self.host}\0{client_id}".encode(), "sha256")

    def bound_to(self, client) -> bool:
        try:
            return (client.config.auth_type == "oauth-m2m" and client.config.client_id == self.client_id
                    and client.config.host.rstrip("/") == self.host)
        except Exception:
            return False

    def record(self, sandbox_id: str, label: str) -> Path:
        data = f"{sandbox_id}\n{label}\n".encode("ascii")
        marker = self.path / hmac.digest(self._key, data, "sha256").hex()
        _write_private(marker, data)
        return marker

    def load(self, directory: int, leaf: str) -> tuple[str, str]:
        if not re.fullmatch(r"[a-f0-9]{64}", leaf):
            raise ValueError("Unexpected private Sandbox marker")
        data = _read_private(leaf, directory=directory)
        match = re.fullmatch(rb"(harbor-([a-f0-9]{32}))\n(harbor-trial-([a-f0-9]{32}))\n", data)
        if (not match or match[2] == match[4]
                or not hmac.compare_digest(leaf, hmac.digest(self._key, data, "sha256").hex())):
            raise ValueError("Unverified private Sandbox marker")
        return match[1].decode("ascii"), match[3].decode("ascii")


class TrialSandbox:
    """Serialize create and teardown in SDK worker threads, including after caller cancellation."""

    def __init__(self, api: sb.SandboxAPI, *, ontology: bool = False, reader_dir: Path | None = None):
        self._api = api
        prefix, label = ("harbor-ontology", "ontology-access") if ontology else ("harbor", "harbor-trial")
        self._id = f"{prefix}-{uuid.uuid4().hex}"
        self.name = f"sandboxes/{self._id}"
        # An independent label lets us recognize a successful create whose response was lost.
        self.label = f"{label}-{uuid.uuid4().hex}"
        self._lock = threading.Lock()
        self._attempted = False
        self._observed = False
        self._created_at = None
        self._closed = False
        self._released = False
        self._delete_attempted = False
        self.delete_accepted = False
        self._reader_dir = reader_dir
        self._marker: Path | None = None

    @classmethod
    def for_check(cls, api, run_id: str, *, saved=None) -> TrialSandbox:
        """Use a separate namespace for the governed model-free checks."""
        if not re.fullmatch(r"[1-9][0-9]{0,18}", run_id):
            raise ValueError("Invalid check run")
        lease = cls(api)
        prefix = f"hcheck-{run_id}-"
        label = f"check-{run_id}-"
        if saved is None:
            lease._id = prefix + uuid.uuid4().hex
            lease.label = label + uuid.uuid4().hex
        else:
            if (not re.fullmatch(prefix + "[a-f0-9]{32}", saved["id"])
                    or not re.fullmatch(label + "[a-f0-9]{32}", saved["label"])):
                raise ValueError("Invalid environment check marker")
            lease._id, lease.label = saved["id"], saved["label"]
            lease._attempted = lease._closed = True
        lease.name = f"sandboxes/{lease._id}"
        return lease

    @classmethod
    def from_marker(cls, client, journal: ReaderJournal, directory: int, leaf: str) -> TrialSandbox:
        """Recover only a Job-created lease. A fresh live match is still required before every mutation."""
        if not journal.bound_to(client):
            raise ValueError("Unverified Sandbox reader")
        sandbox_id, label = journal.load(directory, leaf)
        lease = cls(client.sandbox)
        lease._id = sandbox_id
        lease.name = f"sandboxes/{sandbox_id}"
        lease.label = label
        lease._marker = journal.path / leaf
        lease._attempted = lease._closed = True
        return lease

    def create(self, spec: sb.SandboxSpec) -> str:
        with self._lock:
            # A cancelled worker can run after its caller has already asked for teardown.
            if self._closed or self._attempted:
                raise RuntimeError("Trial Sandbox creation already closed or started")
            if self._reader_dir is not None:
                journal = ReaderJournal(self._reader_dir, os.environ["DATABRICKS_HOST"], os.environ["CAP_TRIAL_CLIENT_ID"])
                self._marker = journal.record(self._id, self.label)
            self._attempted = True
            created = _once(
                self._api.create_sandbox, sandbox=sb.Sandbox(display_name=self.label, spec=spec), sandbox_id=self._id,
            )
            if created.name != self.name or getattr(created, "display_name", None) not in (None, self.label):
                raise RuntimeError("Could not verify the created trial Sandbox")
            self._created_at = getattr(created, "create_time", None)
            return self.name

    def get(self) -> sb.Sandbox:
        return _once(self._api.get_sandbox, self.name)

    def matches(self, sandbox: sb.Sandbox) -> bool:
        if sandbox.name != self.name or sandbox.display_name != self.label:
            return False
        created_at = getattr(sandbox, "create_time", None)
        if self._created_at is not None and created_at != self._created_at:
            return False
        self._created_at = created_at
        self._observed = True
        return True

    def release(self, *, remaining: Callable[[], float] | None = None) -> str:
        """Retry only after a fresh identity check. Never infer ownership from a name.

        A 404 before the first observation can be an eventually visible create.
        A reader marker also requires a direct 404 after a verified delete attempt.
        """
        with self._lock:
            self._closed = True
            if self._released or not self._attempted:
                return "released"
            deadline = time.monotonic() + 20
            deletes = 0
            stop_requested = False
            for attempt in range(12):
                if attempt:
                    time.sleep(min(2, 0.25 * 2 ** (attempt - 1)))
                if time.monotonic() >= deadline or (remaining is not None and remaining() <= 0):
                    break
                try:
                    observed = self.get()
                    if not self.matches(observed):
                        return "identity_unverified"
                except NotFound:
                    if not self._observed or (self._marker is not None and not self._delete_attempted):
                        continue
                    if self._marker is not None:
                        try:
                            self._marker.unlink()
                        except OSError:
                            return "cleanup_unconfirmed"
                    self._released = True
                    return "released"
                except Exception:
                    continue
                if self._marker is not None and self.delete_accepted:
                    # A successful DELETE can precede actual removal. Poll the
                    # exact resource without repeating an accepted mutation.
                    continue
                if remaining is not None and remaining() <= 0:
                    break
                stopping = deletes == 2 and not stop_requested
                try:
                    if stopping:
                        _once(self._api.stop_sandbox, self.name)
                        if remaining is not None:
                            # Parent recovery must still delete after a fallback stop.
                            stop_requested = True
                            continue
                        return "stop_requested"
                    if deletes >= 3:
                        break
                    deletes += 1
                    self._delete_attempted = True
                    _once(self._api.delete_sandbox, self.name)
                    self.delete_accepted = True
                except NotFound:
                    pass  # A verified Sandbox disappeared before the mutation.
                except Exception:  # Never mask the trial result or log raw SDK errors.
                    if stopping:
                        return "cleanup_unconfirmed"
                    continue
                if self._marker is not None:
                    # Only a direct GET returning NotFound after observation
                    # can retire a paired reader's marker.
                    continue
                self._released = True
                return "released"
            return "cleanup_unconfirmed"
