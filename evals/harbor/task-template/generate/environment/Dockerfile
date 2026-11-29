# Sandbox image for on-demand session-to-task generation (evals/harbor/cap_harbor/benchmark_gen.py).
FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates git python3 \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY base/ /app/input/
RUN mkdir -p /app/output && chmod -R a+rwX /app
