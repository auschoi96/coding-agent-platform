"""Ownership and teardown of one ephemeral trial Sandbox. No workspace-wide sweeps."""

from __future__ import annotations

import threading
import time
import uuid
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
        # An opaque, empty driver-side marker survives a lost reply or a killed
        # Harbor process. It never supplies a Sandbox name for a later mutation.
        self._marker = reader_dir / uuid.uuid4().hex if reader_dir is not None else None

    def create(self, spec: sb.SandboxSpec) -> str:
        with self._lock:
            # A cancelled worker can run after its caller has already asked for teardown.
            if self._closed or self._attempted:
                raise RuntimeError("Trial Sandbox creation already closed or started")
            if self._marker is not None:
                self._marker.touch(mode=0o600, exist_ok=False)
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

    def release(self) -> str:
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
            for attempt in range(12):
                if attempt:
                    time.sleep(min(2, 0.25 * 2 ** (attempt - 1)))
                if time.monotonic() >= deadline:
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
                stopping = deletes == 2
                try:
                    if stopping:
                        _once(self._api.stop_sandbox, self.name)
                        return "stop_requested"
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
