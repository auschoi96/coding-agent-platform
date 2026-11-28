FROM cap-kit/py312-base:2026-11-28
WORKDIR /app
COPY repo.tar.gz /tmp/repo.tar.gz
RUN tar -xzf /tmp/repo.tar.gz -C /app && rm -f /tmp/repo.tar.gz \
 && git init -q && git add -A && git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.name=base -c user.email=base@example.invalid commit -qm "base" \
 && find . -path ./.git -prune -o -name __pycache__ -prune -o \( -type f -o -type l \) -print0 | sort -z | xargs -0 -r sha256sum > /opt/cap-base.sha256 \
 && cp -a /app /opt/cap-base && rm -rf /opt/cap-base/.git \
 && chmod -R a+rwX /app \
 && git config --system --add safe.directory /app
