# Derives a Databricks Sandbox image from a prebuilt Harbor task image (task.toml docker_image).
# Sandboxes run commands as the non-root "sandbox-agent" user and replace the image's PATH, so add
# passwordless sudo (tasks and agent installers expect root) and record the image ENV for the provider.
# It also carries the tools Harbor's agent installers check for (curl, bash, node, npm, rg, pgrep). Without them every trial
# apt-installs nodejs and npm: 680 packages and about 225 s of Harbor's 360 s agent-setup limit (docs/evidence/m6-agent-setup.md).
# The harness CLIs are still installed per trial, at the Job's pinned versions.
ARG BASE
FROM ${BASE}
USER root
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends sudo ca-certificates curl procps ripgrep \
 && rm -rf /var/lib/apt/lists/* \
 && echo 'sandbox-agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/90-sandbox-agent \
 && chmod 0440 /etc/sudoers.d/90-sandbox-agent \
 && export -p | grep -vE '^export (HOME|HOSTNAME|PWD|OLDPWD|SHLVL)=' > /etc/sandbox-image.env

# Declared after the ENV is recorded, so the build arguments stay out of /etc/sandbox-image.env. Sandboxes are x86_64; the
# checksum is from nodejs.org's SHASUMS256.txt.
ARG NODE_VERSION=22.23.4
ARG NODE_SHA256=b8492284c76a54baf58d61668dd0e41ee0fc98adabf9503d30f05d08f55b4406
RUN curl -fsSL -o /tmp/node.tar.gz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz" \
 && echo "${NODE_SHA256}  /tmp/node.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/node.tar.gz -C /usr/local --strip-components=1 --no-same-owner \
 && rm /tmp/node.tar.gz \
 && node --version && npm --version
