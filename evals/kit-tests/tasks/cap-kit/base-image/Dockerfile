# Shared base image for M6 cap-kit from-pr tasks (evals/kit-tests/tasks/cap-kit/).
# Local build:
#   docker build --platform linux/amd64 -t cap-kit/py312-base:2026-11-28 evals/kit-tests/tasks/cap-kit/base-image
# Sandbox copy (derived via evals/harbor/sandbox-image/Dockerfile and pushed once via U2M credential helper):
#   <catalog>.cap_images.cap-kit-py312-base:2026-11-28-sandbox
#
# Pins are kept equal to .github/workflows/ops-tests.yml, .github/workflows/evals-tests.yml,
# bundles/evals/resources/jobs.yml and ops/cap_kit_ops/tools.json by evals/harbor/tests/test_cap_kit_pins.py.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    HARBOR_TELEMETRY=0 \
    LITELLM_LOCAL_MODEL_COST_MAP=True \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash \
      ca-certificates \
      curl \
      git \
      jq \
      patch \
      perl \
      python3 \
      python3-venv \
      unzip \
 && rm -rf /var/lib/apt/lists/*

# Pinned Terraform matching ops-tests.yml and ops/cap_kit_ops/tools.json (linux_amd64 for Sandboxes; linux_arm64 for local Apple Silicon).
ARG TERRAFORM_VERSION=1.17.1
ARG TERRAFORM_SHA256=4638628058e71a55212b1c563712eac03b902128f40740f3dc8174df12135061
ARG TERRAFORM_ARM64_SHA256=988e950a1c23058093b0e66ab2d5fb53fc18345ecfbd5871acf51dbac9325edd
RUN case "$(uname -m)" in \
      x86_64)  tf_arch=amd64; tf_sha="${TERRAFORM_SHA256}" ;; \
      aarch64) tf_arch=arm64; tf_sha="${TERRAFORM_ARM64_SHA256}" ;; \
      *) echo "unsupported arch: $(uname -m)" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/terraform.zip "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_${tf_arch}.zip" \
 && echo "${tf_sha}  /tmp/terraform.zip" | sha256sum -c - \
 && unzip -q /tmp/terraform.zip terraform -d /usr/local/bin \
 && chmod 0755 /usr/local/bin/terraform \
 && rm -f /tmp/terraform.zip \
 && terraform version

# Dedicated venv placed first on PATH so `python3 -I` (used by tests/verify.sh) imports these exact pinned packages.
ARG HARBOR_PIN="harbor @ git+https://github.com/harbor-framework/harbor@3cb627394b95d3ae605f31e0d694edf508cf4b7b"
ARG LITELLM_VERSION=1.106.6
ARG LITELLM_SHA256=ec3cae6c87971657c9ae905b6d23aef456e979c8848f22bbc5096a31e1a1da4d
ARG LITELLM_ARM64_SHA256=af0b6f4a3df53194b74188a972f103f41ee5ed86afeefc7d9a1ea40156cc0f2e
ARG DATABRICKS_SDK_VERSION=0.168.0
ARG PYYAML_VERSION=6.0.3
ARG PYTEST_VERSION=8.4.2
ARG RUFF_VERSION=0.15.0
# Optional internal PyPI mirror for corporate build environments (never persisted into image ENV).
ARG PIP_INDEX_URL=""

RUN python3 -m venv /opt/cap-venv \
 && case "$(uname -m)" in \
      x86_64)  litellm_whl="litellm-${LITELLM_VERSION}-cp310-abi3-manylinux_2_28_x86_64.whl"; litellm_sha="${LITELLM_SHA256}" ;; \
      aarch64) litellm_whl="litellm-${LITELLM_VERSION}-cp310-abi3-manylinux_2_28_aarch64.whl"; litellm_sha="${LITELLM_ARM64_SHA256}" ;; \
      *) echo "unsupported arch: $(uname -m)" >&2; exit 1 ;; \
    esac \
 && mkdir -p /tmp/w \
 && env ${PIP_INDEX_URL:+PIP_INDEX_URL="$PIP_INDEX_URL"} /opt/cap-venv/bin/pip download --no-deps --only-binary=:all: -d /tmp/w "litellm==${LITELLM_VERSION}" \
 && echo "${litellm_sha}  /tmp/w/${litellm_whl}" | sha256sum -c - \
 && python3 -c "import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); p = [n for n in z.namelist() if n.endswith('.pth')]; assert not p, f'litellm wheel has .pth: {p}'" "/tmp/w/${litellm_whl}" \
 && env ${PIP_INDEX_URL:+PIP_INDEX_URL="$PIP_INDEX_URL"} /opt/cap-venv/bin/pip install --no-cache-dir \
      "/tmp/w/${litellm_whl}" \
      "${HARBOR_PIN}" \
      "databricks-sdk==${DATABRICKS_SDK_VERSION}" \
      "pyyaml==${PYYAML_VERSION}" \
      "pytest==${PYTEST_VERSION}" \
      "ruff==${RUFF_VERSION}" \
 && rm -rf /tmp/w \
 && pth_files="$(find /opt/cap-venv -name '*.pth' | sort)" \
 && if [ -n "$pth_files" ]; then echo "FAIL: unexpected .pth files in /opt/cap-venv:" >&2; printf '%s\n' "$pth_files" >&2; exit 1; fi

ENV PATH="/opt/cap-venv/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

RUN python3 -I -c "import pytest, yaml, databricks.sdk, harbor, litellm; print('base-ok', pytest.__version__)" \
 && ruff --version \
 && jq --version \
 && perl -e 'print "perl $^V\n"'
