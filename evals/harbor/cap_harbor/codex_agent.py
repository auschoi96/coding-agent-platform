"""Kit-side Codex Harbor agent (restores Codex trials under cap-trial and the kit's Codex standard tier).

Subclasses Harbor v0.26.0's ``Codex`` agent (pinned at commit ``3cb627394b95d3ae605f31e0d694edf508cf4b7b``):
1. Installs pinned ``@openai/codex@<version>`` under ``/opt/cap-codex`` and runs its binary directly, bypassing the
   default Databricks Sandbox image's ``/usr/local/bin/codex`` ``ucode-shim`` wrapper (gap 64).
2. Authenticates exclusively via ``/etc/codex/managed_config.toml``'s ``[model_providers.cap_gateway.auth]`` command
   (reading ``/run/lakebox/databrickscfg`` at call time): never inspects ``self.model_connection``, never checks host
   API keys in preflight, writes no ``auth.json``, and unsets ``OPENAI_API_KEY`` / ``CODEX_API_KEY`` /
   ``DATABRICKS_BEARER`` before exec.
3. Launches Codex with ``--sandbox <sandbox_mode> -c approval_policy="<approval_policy>"`` (default ``workspace-write``
   + ``never``) so ``policies/codex/standard/requirements.toml`` is enforced (gap 47); uses
   ``--dangerously-bypass-approvals-and-sandbox`` only when ``bypass_sandbox=True`` (``--variant no-policy-tier``).

Reuses 100% of Harbor's ``Codex.name()`` (``"codex"``), ``build_cli_flags()`` (``reasoning_effort``), skill
registration, rollout parser, and ATIF trajectory conversion.
"""

from __future__ import annotations

import asyncio
import shlex
from typing import Literal, override

from harbor.agents.installed.base import with_prompt_template
from harbor.agents.installed.codex import CLEANUP_TIMEOUT_SEC, Codex, CodexOptions
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext
from pydantic import Field

CAP_CODEX_DIR = "/opt/cap-codex"
CAP_CODEX_BIN = f"{CAP_CODEX_DIR}/node_modules/.bin/codex"
CAP_NVM_DIR = "/opt/cap-nvm"


class CapCodexOptions(CodexOptions):
    """Harbor agent options for CapCodexAgent, extending CodexOptions so AgentFactory.run_preflight() accepts them."""

    sandbox_mode: Literal["read-only", "workspace-write", "danger-full-access"] = Field(
        default="workspace-write",
        description="Codex --sandbox mode enforced under policies/codex/standard/requirements.toml.",
    )
    approval_policy: Literal["untrusted", "on-request", "never"] = Field(
        default="never",
        description="Codex approval_policy passed via -c when bypass_sandbox is false.",
    )
    bypass_sandbox: bool = Field(
        default=False,
        description="Use --dangerously-bypass-approvals-and-sandbox (only for --variant no-policy-tier).",
    )


class CapCodexAgent(Codex):
    """Harbor Codex agent running under cap-trial call-time auth and the kit's Codex standard tier."""

    options_model = CapCodexOptions
    options: CapCodexOptions

    @classmethod
    @override
    def check_model_credentials(cls, connection, *, kwargs, env, explicit_env=None) -> None:
        # Trials authenticate inside the Sandbox via /etc/codex/managed_config.toml's [model_providers.cap_gateway.auth],
        # never via an API key in Harbor's host process environment.
        return None

    @override
    def get_version_command(self) -> str | None:
        # Query the isolated kit install directly so we never invoke a default-image /usr/local/bin/codex ucode-shim.
        return f"{shlex.quote(CAP_CODEX_BIN)} --version"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        if await self.is_requested_version_installed(environment):
            self.logger.debug("Codex is already available at the requested version in %s", CAP_CODEX_DIR)
            return

        await self.ensure_system_dependencies(
            environment, ("curl", "bash", "nodejs", "npm", "ripgrep")
        )
        version_spec = f"@{self._version}" if self._version else "@latest"
        pkg = shlex.quote(f"@openai/codex{version_spec}")
        install_dir = shlex.quote(CAP_CODEX_DIR)
        codex_bin = shlex.quote(CAP_CODEX_BIN)
        nvm_dir = shlex.quote(CAP_NVM_DIR)
        # Prefer the image's Node >= 20 + npm directly (6 s on default and -sandbox images); fall back to nvm into a
        # world-readable /opt/cap-nvm and symlink only /usr/local/bin/node (never touching /usr/local/bin/codex) so
        # non-root agents and get_version_command() both resolve Node 22 via #!/usr/bin/env node.
        await self.exec_as_root(
            environment,
            command=(
                "set -euo pipefail; "
                'NODE_MAJOR="$(node -p "process.versions.node.split(\'.\')[0]" 2>/dev/null || echo 0)"; '
                'case "$NODE_MAJOR" in ""|*[!0-9]*) NODE_MAJOR=0 ;; esac; '
                'if [ "$NODE_MAJOR" -lt 20 ] || ! command -v npm >/dev/null 2>&1; then '
                f"  export NVM_DIR={nvm_dir}; "
                '  mkdir -p "$NVM_DIR" && chmod 0755 "$NVM_DIR"; '
                "  curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh | bash; "
                "  set +eu; "
                '  . "$NVM_DIR/nvm.sh" || true; '
                '  command -v nvm >/dev/null 2>&1 || { echo "Error: NVM failed to load" >&2; exit 1; }; '
                "  nvm install 22 && nvm alias default 22 || exit 1; "
                "  set -eu; "
                '  chmod -R a+rX "$NVM_DIR" && '
                '  ln -sf "$(command -v node)" /usr/local/bin/node; '
                "fi; "
                f"mkdir -p {install_dir} && "
                f"npm install --prefix {install_dir} --no-audit --no-fund {pkg} && "
                f"{codex_bin} --version"
            ),
            env={"NVM_NODEJS_ORG_MIRROR": "https://nodejs.org/dist"},
        )

    def _launch_sandbox_flags(self) -> str:
        if self.options.bypass_sandbox:
            return "--dangerously-bypass-approvals-and-sandbox"
        policy_cfg = shlex.quote(f'approval_policy="{self.options.approval_policy}"')
        return f"--sandbox {shlex.quote(self.options.sandbox_mode)} -c {policy_cfg}"

    def _trial_model_name(self) -> str:
        """Strip Harbor's provider prefix (e.g. ``openai/cat.cap_gateway.coding_codex`` -> ``cat.cap_gateway.coding_codex``)
        without invoking ``self.model_connection`` (which requires an API key in Harbor's process env)."""
        assert self.model_name
        if self.skip_model_parsing or "/" not in self.model_name:
            return self.model_name
        return self.model_name.split("/", 1)[1]

    @override
    @with_prompt_template
    async def run(
        self, instruction: str, environment: BaseEnvironment, context: AgentContext
    ) -> None:
        if getattr(environment, "scoped_codex", False) is True:
            from cap_harbor.databricks_sandbox import DatabricksSandboxEnvironment
            from cap_harbor.reader_sql import READER_USER

            if (not isinstance(environment, DatabricksSandboxEnvironment)
                    or environment.default_user not in (None, READER_USER)
                    or self.options.bypass_sandbox or self.options.sandbox_mode != "workspace-write"
                    or self.options.approval_policy != "never"):
                raise ValueError("Unsupported scoped Codex execution policy")
            # The platform user can use the Sandbox's managed SDK configuration
            # inside the Codex filesystem sandbox. Root loses that access.
            with environment.with_default_user(READER_USER):
                await self._run_codex(instruction, environment, context, verify_sql=True)
            return
        await self._run_codex(instruction, environment, context, verify_sql=False)

    async def _run_codex(self, instruction, environment, context, *, verify_sql: bool) -> None:
        if not self.model_name:
            raise ValueError("Model name is required")

        escaped_instruction = shlex.quote(instruction)
        model = self._trial_model_name()
        cli_flags = self.build_cli_flags()
        cli_flags_arg = (cli_flags + " ") if cli_flags else ""

        remote_codex_home = self._REMOTE_CODEX_HOME.as_posix()
        remote_config_path = (self._REMOTE_CODEX_HOME / "config.toml").as_posix()
        agent_sessions_dir = (self.environment_logs_dir / "sessions").as_posix()

        env: dict[str, str] = {
            "CODEX_HOME": remote_codex_home,
            **self.mcp_header_env.env,
        }

        await self._ensure_agent_owned_dir(environment, self._REMOTE_CODEX_HOME)
        await self.exec_as_agent(
            environment,
            command=(
                f'mkdir -p "$CODEX_HOME" '
                f"{shlex.quote(self.environment_logs_dir.as_posix())}"
            ),
            env=env,
        )

        if self._load:
            await self._seed_load_trajectory(environment)
        resume_run = self._resume or self._load

        # Keep user config minimal (provider/auth/MCP live in root-owned /etc/codex/managed_config.toml at layer #2).
        if self._base_config:
            await self._upload_effective_config(environment, dict(self._base_config), remote_config_path)

        setup_parts: list[str] = []
        if skills_command := self._build_register_skills_command():
            setup_parts.append(skills_command)
        if resume_run:
            setup_parts.append(
                f"if [ ! -d {shlex.quote(agent_sessions_dir)} ]; then\n"
                '  echo "Cannot resume Codex: no previous session logs found" >&2\n'
                "  exit 1\n"
                "fi\n"
                'rm -rf "$CODEX_HOME/sessions"\n'
                f"cp -R {shlex.quote(agent_sessions_dir)} "
                '"$CODEX_HOME/sessions"'
            )
        if setup_parts:
            await self.exec_as_agent(environment, command="\n".join(setup_parts), env=env)

        sandbox_flags = self._launch_sandbox_flags()
        codex_bin = shlex.quote(CAP_CODEX_BIN)
        output_file = shlex.quote((self.environment_logs_dir / self._OUTPUT_FILENAME).as_posix())
        # Place sandbox flags BEFORE `resume --last`: codex-cli 0.166.0 accepts --sandbox on `codex exec` before the
        # `resume` subcommand and rejects `--sandbox` after `resume --last`.
        try:
            if verify_sql:
                await environment.verify_codex_query(CAP_CODEX_BIN, env)
            await self.exec_as_agent(
                environment,
                command=(
                    "env -u OPENAI_API_KEY -u CODEX_API_KEY -u DATABRICKS_BEARER "
                    f"{codex_bin} exec "
                    f"{sandbox_flags} "
                    f"{'resume --last ' if resume_run else ''}"
                    "--skip-git-repo-check "
                    f"--model {shlex.quote(model)} "
                    "--json "
                    "--enable unified_exec "
                    f"{cli_flags_arg}"
                    "-- "
                    f"{escaped_instruction} "
                    f"2>&1 </dev/null | tee {output_file}"
                ),
                env=env,
            )
        finally:
            try:
                async with asyncio.timeout(CLEANUP_TIMEOUT_SEC):
                    await self.exec_as_agent(
                        environment,
                        command=(
                            f"mkdir -p {shlex.quote(self.environment_logs_dir.as_posix())}\n"
                            'if [ -d "$CODEX_HOME/sessions" ]; then\n'
                            f"  rm -rf {shlex.quote(agent_sessions_dir)}\n"
                            f'  cp -R "$CODEX_HOME/sessions" {shlex.quote(agent_sessions_dir)}\n'
                            "fi"
                        ),
                        env=env,
                        timeout_sec=30,
                    )
            except Exception:
                pass
            try:
                async with asyncio.timeout(CLEANUP_TIMEOUT_SEC):
                    await self.exec_as_root(
                        environment,
                        command=f"rm -rf {shlex.quote(remote_codex_home)}",
                        timeout_sec=30,
                    )
            except Exception:
                pass
