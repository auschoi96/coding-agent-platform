# The repository at the pull request's base commit, as a snapshot in the task (a private repository: docs/customer-tasks.md).
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates git python3 python3-pytest \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY repo/ /app/
RUN git init -q && git add -A && git -c user.name=base -c user.email=base@example.invalid commit -qm "base" \
 && find . -path ./.git -prune -o \( -type f -o -type l \) -print0 | sort -z | xargs -0 -r sha256sum > /opt/cap-base.sha256 \
 && cp -a /app /opt/cap-base && rm -rf /opt/cap-base/.git && chmod -R a+rwX /app
