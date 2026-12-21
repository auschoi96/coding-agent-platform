# Verifying Codex Ontology replies

The first-round spending check requires a successful search or page response in a new, scored trial of a case that needs the published definition. It checks the sealed task, the candidate setup and the original request. An available tool and a domain listing alone do not establish a lookup. The business grader decides the reward independently.

## Reproduction

An isolated Linux container ran Codex 0.166.0 against loopback-only synthetic Responses and MCP services. The scripted responses requested a search and a knowledge page. No live model, user session or customer data was involved. Both tools returned JSON. Codex recorded the following form for the first reply.

```text
Wall time: 0.0098 seconds
Output:
{"snippets":[],"pages":[{"name":"pages/synthetic","display_name":"Sample","description":"Synthetic definition"}],"errors":[]}
```

Harbor 0.26.0 (`harbor-framework/harbor@3cb627394b95d3ae605f31e0d694edf508cf4b7b`, `src/harbor/agents/installed/codex.py`) retained the timing line and output header. The previous reader recovered both tool names but returned an empty set of confirmed replies. The corrected reader confirmed the two replies on the same capture. This reproduction explains how legitimate replies could be missed. It cannot establish the content of any other run.

## Evidence limits

The reader accepts that exact Codex timing format only at the beginning of the reply. It requires the identical native output from the same call and session and checks the structured payload. It never searches free text for embedded data. A missing original, changed response, refusal, error or empty search does not qualify.

The regression tests use the pinned Harbor converter and a reduced synthetic fixture. They also exercise the decision on a scored case with a zero reward. The matched lookup allows the comparison to continue and leaves that zero unchanged.

```sh
python -m pytest tests/harbor/test_ontology_lookup.py tests/harbor/test_studio_lookup_gate.py
```

## Explaining an individual case in Studio

A separate read-only check reproduced a failure when a reviewer asked about one case in a 14-case study. Reading the entire saved matrix exceeded the 16 KiB tool response limit. The revised Studio tool can list case names and read the selected case with its linked metrics from the open revision. It uses the signed-in reviewer's existing access and cannot read trial files.

In a local replay with the saved design, the complete matrix was still refused. The selected case fit in 2,989 bytes, including the published rule, competing interpretation, three required checks and two report-only measures. This describes the intended grading criteria. A separate proof or measurement is needed to say how a submission performed.
