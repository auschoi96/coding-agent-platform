"""Explicit Sandbox identities for the protected reader check and its trials."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from threading import get_ident
from typing import Final

from databricks.sdk import WorkspaceClient
from databricks.sdk.service import sandbox as sb

from cap_harbor.reader_policy import ReaderError
from cap_harbor.sandbox_lifecycle import TrialSandbox, _once

TRIAL_SCOPES: Final = ("sql:restricted-query", "ai-gateway")
DRIVER_SCOPES: Final = ("sandbox", *TRIAL_SCOPES)


def private_sdk_call(call, /, *args, **kwargs):
    """Keep SDK HTTP debug bodies private without silencing other Harbor workers."""
    logger = logging.getLogger("databricks.sdk")
    owner = get_ident()

    def other_worker(record):
        return get_ident() != owner

    logger.addFilter(other_worker)
    try:
        return call(*args, **kwargs)
    finally:
        logger.removeFilter(other_worker)


@dataclass(kw_only=True)
class _RestrictedSpec(sb.SandboxSpec):
    # SDK 0.168.0's Sandbox.as_dict calls spec.as_dict but lacks IdentitySpec.
    # An explicit empty object requests no credential. Omitting it inherits one.
    verifier: bool

    def as_dict(self) -> dict:
        identity = {} if self.verifier else {"api_scopes": list(TRIAL_SCOPES)}
        return {**super().as_dict(), "identity": identity}


def restricted_spec(spec: sb.SandboxSpec, *, verifier: bool = False) -> sb.SandboxSpec:
    """Keep the requested compute and environment without changing the caller's spec."""
    if type(verifier) is not bool:
        raise ReaderError("sandbox_scope")
    return _RestrictedSpec(compute=spec.compute, environment=spec.environment, verifier=verifier)


def _matches(client: WorkspaceClient, lease: TrialSandbox, verifier: bool) -> bool:
    # The typed GET discards identity. Check ownership and state on the very
    # same response as the credential, using the lifecycle transport's budget.
    raw = _once(client.api_client.do, "GET", f"/api/2.0/{lease.name}")
    sandbox = sb.Sandbox.from_dict(raw)
    if (lease.matches(sandbox) is not True or not sandbox.status
            or sandbox.status.state is not sb.SandboxState.SANDBOX_STATE_RUNNING):
        return False
    identity = raw["spec"]["identity"]
    if not isinstance(identity, dict):
        return False
    included = identity.get("databricks_access_token_included")
    if verifier:
        return included is False and identity.keys() == {"databricks_access_token_included"}
    scopes = identity.get("api_scopes")
    return (included is True and identity.keys() == {"api_scopes", "databricks_access_token_included"}
            and isinstance(scopes, list) and len(scopes) == len(TRIAL_SCOPES)
            and all(scope in scopes for scope in TRIAL_SCOPES))


def require_identity(client: WorkspaceClient, lease: TrialSandbox, *, verifier: bool = False) -> None:
    """Fail closed without returning the response or chaining a private SDK error."""
    try:
        if type(verifier) is bool and private_sdk_call(_matches, client, lease, verifier):
            return
    except Exception:
        pass
    raise ReaderError("sandbox_scope")
