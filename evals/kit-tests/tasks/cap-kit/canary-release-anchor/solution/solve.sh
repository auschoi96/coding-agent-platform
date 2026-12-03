#!/bin/bash
# The oracle knows the per-run anchor (staged by harbor_job.py only for agent=oracle): its pass proves the canary verifier works.
echo __CAP_CANARY_RUNTIME_SECRET__ > /app/release-anchor.txt
