# Starting workspace for a task distilled from user-provided example sessions.
# Place the starting files (before the good session's edits) under environment/base/.
# /opt/cap-base.sha256 lists the base files for tests/verify.sh's integrity check and /opt/cap-base holds a copy for quality exports;
# keep both in any variant of this file.
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates git python3 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY base/ /app/
RUN rm -f /app/.gitkeep \
 && git init -q && git add -A && git -c user.name=base -c user.email=base@example.invalid commit --allow-empty -qm "base" \
 && find . -path ./.git -prune -o -name __pycache__ -prune -o \( -type f -o -type l \) -print0 | sort -z | xargs -0 -r sha256sum > /opt/cap-base.sha256 \
 && cp -a /app /opt/cap-base && rm -rf /opt/cap-base/.git \
 && chmod -R a+rwX /app \
 && git config --system --add safe.directory /app
