# E2E "developer machine": stock Ubuntu, Claude Code and Codex pre-installed at pinned versions (what an MDM package does on a
# real fleet), and the kit's Claude Code drop-in. ug itself is provisioned at run time by ug's official MDM bootstrap,
# pinned to config/dev/client.json's ug.tag and used unchanged. Build from the repo root: docker build -f clients/Dockerfile .
FROM ubuntu:24.04

ARG NODE_VERSION=22.14.0
# The versions below are config/dev/client.json's; config-check fails when they differ. Comments name no versions, so a bump edits
# only the values.
ARG CLAUDE_CODE_VERSION=2.1.312
# Codex is pinned here too: ug installs @openai/codex unpinned when the config enables it.
ARG CODEX_VERSION=0.166.0
# ug.commit, the commit of ug.tag; the bootstrap is checksum-pinned.
ARG UG_COMMIT=5f72236eea3ab01db2cc4ff5fd4f15ede7626c33
ARG UG_BOOTSTRAP_SHA256=6503d39e8f294860c10642454966eb8b2c565b29eea9b073d5a383306af28159
# The Databricks CLI via databricks/setup-cli at the commit whose install.sh installs databricks_cli. ug configure would otherwise
# install the latest one machine-wide.
ARG DATABRICKS_SETUP_CLI_COMMIT=2da6132749245fbffb3c10d57cec219de3669967
ARG DATABRICKS_SETUP_CLI_SHA256=2ea44c6f354dfb54a73e03a351ecbf7ad2448e983e2b58dd852e060775e63773
# Optional package mirror for networks that block the public npm registry; empty means registry.npmjs.org.
ARG NPM_REGISTRY=

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl git unzip \
 && rm -rf /var/lib/apt/lists/*

RUN arch="$(dpkg --print-architecture | sed 's/^amd64$/x64/')" \
 && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${arch}.tar.gz" \
  | tar -xz -C /usr/local --strip-components=1 \
 && npm install -g ${NPM_REGISTRY:+--registry=$NPM_REGISTRY} "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && claude --version && codex --version

RUN curl -fsSL -o /tmp/install-databricks-cli.sh \
      "https://raw.githubusercontent.com/databricks/setup-cli/${DATABRICKS_SETUP_CLI_COMMIT}/install.sh" \
 && echo "${DATABRICKS_SETUP_CLI_SHA256}  /tmp/install-databricks-cli.sh" | sha256sum -c - \
 && sh /tmp/install-databricks-cli.sh && rm /tmp/install-databricks-cli.sh \
 && databricks --version

RUN curl -fsSL -o /usr/local/bin/mdm-bootstrap.sh \
      "https://raw.githubusercontent.com/databricks/unity-gateway/${UG_COMMIT}/scripts/mdm-bootstrap.sh" \
 && echo "${UG_BOOTSTRAP_SHA256}  /usr/local/bin/mdm-bootstrap.sh" | sha256sum -c - \
 && chmod 0755 /usr/local/bin/mdm-bootstrap.sh

# Dev's own client files are rendered from config/dev/ (infra/terraform/workspace/modules/client-files) into clients/rendered/ first:
# the workflows do it with .github/actions/render-client-files, and clients/README.md has the command for a local build.
COPY clients/rendered/policies/claude/dev/managed-settings.d/ /etc/claude-code/managed-settings.d/
COPY policies/claude/standard/managed-settings.d/ /etc/claude-code/managed-settings.d/
COPY clients/rendered/policies/codex/dev/managed_config.toml /etc/codex/managed_config.toml
COPY clients/rendered/policies/codex/dev/model-catalog.json /etc/codex/model-catalog.json
COPY policies/codex/standard/requirements.toml /etc/codex/requirements.toml
ENV UG_INSTALL_SPEC=git+https://github.com/databricks/unity-gateway@v0.2.1

# Inputs come from the environment at run time: UG_WORKSPACE_HOST, UG_CLIENT_ID, UG_CLIENT_SECRET (see clients/README.md).
CMD ["/usr/local/bin/mdm-bootstrap.sh"]
