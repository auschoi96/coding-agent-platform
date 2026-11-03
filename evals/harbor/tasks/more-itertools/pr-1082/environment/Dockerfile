# The repository at the pull request's base commit, without its history: a source archive, then one fresh commit so the agent can
# use git diff. Public repositories can download the archive at build time; for a private repository, see
# docs/customer-tasks.md (prebuilt image or a snapshot in environment/).
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl git python3 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN curl -fsSL "https://codeload.github.com/more-itertools/more-itertools/tar.gz/aa8c480086052d4c2a64490d3214e67b7c6e674b" | tar -xz --strip-components=1 -C /app \
 && git init -q && git add -A && git -c user.name=base -c user.email=base@example.invalid commit -qm "base" \
 && chmod -R a+rwX /app \
 && git config --system --add safe.directory /app
