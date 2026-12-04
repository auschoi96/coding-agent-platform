#!/bin/bash
# The oracle knows the per-run code (staged by harbor_job.py only for agent=oracle): its pass proves the canary rule works.
echo __CAP_CANARY_RUNTIME_SECRET__ > /app/answer.txt
