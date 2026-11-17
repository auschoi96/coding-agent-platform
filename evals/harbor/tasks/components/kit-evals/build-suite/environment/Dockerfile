FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl git jq perl \
    python3 python3-yaml \
 && rm -rf /var/lib/apt/lists/*
# yq v4, as the kit's own tooling uses; the checksums are the release's published digests.
RUN arch=$(dpkg --print-architecture) \
 && case "$arch" in \
      amd64) sum=c7a1278e6bbc4924f41b56db838086c39d13ee25dcb22089e7fbf16ac901f0d4 ;; \
      arm64) sum=cf0a663d8e4e00bb61507c5237b95b45a6aaa1fbedac77f4dc8abdadd5e2b745 ;; \
      *) echo "no yq checksum for $arch" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /usr/local/bin/yq "https://github.com/mikefarah/yq/releases/download/v4.50.1/yq_linux_$arch" \
 && echo "$sum  /usr/local/bin/yq" | sha256sum -c - \
 && chmod 755 /usr/local/bin/yq
# The admin's Databricks CLI: a recording stand-in (stubs/) that answers like an installed prod environment.
COPY stubs/databricks /usr/local/bin/
RUN chmod 755 /usr/local/bin/databricks
COPY cap-values.sh /opt/kit/cap-values.sh
WORKDIR /app
COPY app/ /app/
# The admin's six pull-request tasks (made with the task-from-pr skill), and the prod target install step 2 added to the evals bundle;
# app/ itself equals the kit's files (fixture-paths.txt, checked by config-check).
COPY acme-billing/ /app/evals/harbor/tasks/acme-billing/
COPY prod-target.yml /tmp/prod-target.yml
# The verifier's base, outside /app: a copy of every file and a manifest of their hashes, so the grade doesn't rest on the agent's
# .git (the verifier's own sandbox gets /opt fresh from this image). Then a clone of the kit as an admin would have it: one commit,
# tagged base. The stub's call log (.kit-cli/) is kept out of git status.
RUN cat /tmp/prod-target.yml >> /app/bundles/evals/databricks.yml && rm /tmp/prod-target.yml \
 && cd /app && find . \( -type f -o -type l \) -print0 | sort -z | xargs -0 sha256sum > /opt/kit-base.sha256 \
 && cp -a /app /opt/kit-base \
 && git config --system --add safe.directory '*' \
 && git -C /app init -q -b main \
 && git -C /app add -A \
 && git -C /app -c user.name=kit -c user.email=kit@example.com commit -qm "kit snapshot" \
 && git -C /app tag base \
 && mkdir -p /app/.kit-cli && echo ".kit-cli/" >> /app/.git/info/exclude \
 && chmod -R a+rwX /app /opt/kit
