# The repository at the pull request's base commit, without its history: a source archive, then one fresh commit so the agent can
# use git diff. Public repositories can download the archive at build time; for a private repository, see
# docs/customer-tasks.md (prebuilt image or a snapshot in environment/). /opt/cap-base.sha256 lists the base files for the
# verifier's integrity check and /opt/cap-base is a copy of them for its quality export (tests/verify.sh); keep both in any variant of this file.
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl git python3 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN curl -fsSL "https://codeload.github.com/more-itertools/more-itertools/tar.gz/68a4c96b547378831f4ddffc6a5d1675715422cd" | tar -xz --strip-components=1 -C /app \
 && git init -q && git add -A && git -c user.name=base -c user.email=base@example.invalid commit -qm "base" \
 && find . -path ./.git -prune -o -name __pycache__ -prune -o \( -type f -o -type l \) -print0 | sort -z | xargs -0 -r sha256sum > /opt/cap-base.sha256 \
 && cp -a /app /opt/cap-base && rm -rf /opt/cap-base/.git \
 && chmod -R a+rwX /app \
 && git config --system --add safe.directory /app
