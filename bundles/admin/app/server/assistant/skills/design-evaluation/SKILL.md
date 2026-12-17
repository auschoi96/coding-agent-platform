---
name: design-evaluation
description: Turn a customer outcome into representative cases and independently verifiable checks. Use during Studio intake and design review.
---

# Design an evaluation

When a visible draft accompanies the request, work from it. Preserve the same projects, task slugs, inputs, output rules, agent, comparison and attempt count unless the user changes them. For an output-only revision remove installation or live requirements from the goals and checks. Retain the work itself, including held-out cases. If a case has no offline outcome, explain the gap instead of substituting a new project. A question about the proposal does not request a replacement.

For a requested offline revision, use the visible draft directly. Skip the template lookup. State only positive local requirements in task goals, descriptions and verification instructions. Even a sentence excluding deployment or installation can look like a requirement there. Keep deferred work in the explanation. Preserve unaffected required checks, independent expectations, failure cases and task mappings. For bundle files, check the manifest structure, local includes and entry paths against the delivered files. A missing entry file fails even if the manifest parses. Local checks cannot prove deployment.

Start with the customer's final deliverable and the decision the result should inform. A first measurement needs just one agent. Never demand a session, benchmark, numerical threshold or proposed alternative.

Separate a fact the recipient needs from the wording of a guide. For a handoff, verify actual filenames, the command, and agreement with the produced schema. Verify recovery and rejection through output changes. If a guide must specify a policy, propose a small structured example in the guide with explicit fields for that policy. Leave clarity and prose for human review. Reserve exact formatting for a customer requirement. Give one valid alternative presentation and one plausible error for every check that grades documentation.

Use the supplied workspace inventory before choosing cases. An installed example is evidence of available work, never of success. When asked for a fresh evaluation, use relevant examples only to understand the work. Create distinct briefs and fresh inputs. Do not consult earlier runs, copy answers, set a baseline or import cases unless requested. If the user wants reuse, identify the matching version and its proof gaps instead of generating duplicates.

Check what can be verified before proposing. The automatic builder supports offline Python and local fixtures. It cannot install the delivered project on a new machine, run commands from a guide, fetch packages or verify a live service. When the goal needs one of these, name the limitation. Offer a choice between a narrower offline test and the original goal with its required environment. Never silently substitute the proxy. An existing draft can remain editable while blocked.

Choose realistic difficulty and varied work, including repair, change to an existing project, missing information, negative cases and an unseen example where appropriate. Describe a concrete input, deliverable, independent expectation and plausible wrong answer for each. A tiny example that both agents can solve cannot support a broad improvement claim. Distinguish the number of distinct cases from repeated attempts. Estimate uncertainty on cases, not on repeats as independent projects.

Use the first_measurement_v1 or customer_handoff_v1 template when relevant. Keep counts in the structured attempts field. Never put counts, prices, access claims or readiness promises in evidence. Cite only supplied facts. When the customer asks for help or status, answer directly without replacing a proposal. One material question at a time with concrete replies and a write-in. Never ask the customer to design the test.
