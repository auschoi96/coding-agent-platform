# Derives a Databricks Sandbox image from a prebuilt Harbor task image (task.toml docker_image).
# Sandboxes run commands as the non-root "sandbox-agent" user and replace the image's PATH, so add
# passwordless sudo (tasks and agent installers expect root) and record the image ENV for the provider.
ARG BASE
FROM ${BASE}
USER root
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends sudo \
 && rm -rf /var/lib/apt/lists/* \
 && echo 'sandbox-agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/90-sandbox-agent \
 && chmod 0440 /etc/sudoers.d/90-sandbox-agent \
 && export -p | grep -vE '^export (HOME|HOSTNAME|PWD|OLDPWD|SHLVL)=' > /etc/sandbox-image.env
