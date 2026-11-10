FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl git jq perl \
    python3 python3-yaml \
 && rm -rf /var/lib/apt/lists/*
# yq v4 for the kit's static checks (.github/workflows/config-check.yml); the checksums are the release's published digests.
RUN arch=$(dpkg --print-architecture) \
 && case "$arch" in \
      amd64) sum=c7a1278e6bbc4924f41b56db838086c39d13ee25dcb22089e7fbf16ac901f0d4 ;; \
      arm64) sum=cf0a663d8e4e00bb61507c5237b95b45a6aaa1fbedac77f4dc8abdadd5e2b745 ;; \
      *) echo "no yq checksum for $arch" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /usr/local/bin/yq "https://github.com/mikefarah/yq/releases/download/v4.50.1/yq_linux_$arch" \
 && echo "$sum  /usr/local/bin/yq" | sha256sum -c - \
 && chmod 755 /usr/local/bin/yq
WORKDIR /app
COPY app/ /app/
# A clone of the kit as an admin would have it: one commit, tagged base, so the verifier can see exactly what changed.
RUN git config --system --add safe.directory '*' \
 && git -C /app init -q -b main \
 && git -C /app add -A \
 && git -C /app -c user.name=kit -c user.email=kit@example.com commit -qm "kit snapshot" \
 && git -C /app tag base \
 && chmod -R a+rwX /app
