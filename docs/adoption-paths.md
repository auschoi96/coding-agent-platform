# Choose where to start

**In plain words**

Analysts can check gateway traffic with one query on an existing SQL warehouse. No kit installation is needed.
Teams with the kit already installed can evaluate an agent or review its configuration independently.
You can stop after reading the results. Query time depends on the warehouse and the dates you choose.

| What do you need today? | Start here | What you need |
| --- | --- | --- |
| How often are requests throttled? | [On-demand usage](#on-demand-usage) | Access to the gateway usage table |
| How good is my agent at our work? | [Evaluations](#evaluations) or the [terminal](terminal.md) | An installed evaluation Job, plus the Studio service for guided studies |
| Which models and settings are available? | [Management](#management) | Access to the installed Command Center |

## On-demand usage

1. In the Databricks SQL editor, choose a warehouse you can use. Open [gateway-usage.sql](examples/gateway-usage.sql)
   and paste the statement into the editor. You need existing read access to `system.ai_gateway.usage`.
   Running the query uses warehouse compute. It creates no objects, schedules or Jobs.
2. Set **workspace_id** to the numeric ID of one authorized workspace as a **String**. System tables can cover multiple
   workspaces. Check the ID against the workspace URL or settings before running. The filter limits the report and
   grants no access.
3. Set **start_date** and **end_date** as **Date** parameters. For one day, choose yesterday and today respectively.
   The start is inclusive and the end exclusive. Usage days follow the SQL session time zone.
4. Run once. Expect one row per day and service type with traffic. Check a day with known activity. Each outcome
   count should be at most `requests`. The selected outcomes omit some status codes. Latency percentiles in
   milliseconds cover successful requests only. A missing latency or token count means the value is unknown.

This covers **all gateway traffic** in scope. `requests_with_agent_tag` counts requests with a non-null coding-agent
field. Untagged requests can include agent traffic. Neither count tells you how many people used an agent or
whether they finished their work. Results omit identities, prompts, session IDs, service names and raw tags.
If the result is empty, check the workspace, dates and gateway routing. Recent records can lag by about 25 minutes.
If access is denied, stop and check the available reporting options with your data owner.

**Optional list cost.** If you can already read both `system.billing.usage` and `system.billing.list_prices`, run
[gateway-list-cost.sql](examples/gateway-list-cost.sql) separately with the same parameters. It reports Databricks
units and list cost by billing date, product and currency for gateway and gateway-attributed usage. Keep currencies
separate. Check every row, including those with a missing currency. Any `unpriced_rows` means the total is incomplete.
Leave unknown prices unknown. Billing can arrive separately and list cost can differ from your invoice. These rows
do not attribute spend to individual agents.

The examples use the kit's [request fields](../infra/terraform/workspace/t0/gateway_requests.sql.tftpl),
[daily measures](../infra/terraform/workspace/t0/gateway_daily.sql.tftpl) and
[billing join](../infra/terraform/workspace/t0/gateway_cost_daily.sql.tftpl) directly. You can stop here without
deploying the views, enabling tracing or changing any clients.

## Evaluations

For a terminal-only walkthrough, see [Studio and Evals from the terminal](terminal.md). Start with the named profile's setup checks. The web app and the CLI use the same workspace study IDs.

**Use an existing suite without Studio.** In **Jobs & Pipelines**, find `cap-harbor-regression` for the intended
environment. This is the kit's [Claude Code Job](../bundles/evals/resources/jobs.yml). It relies on the installed
gateway, identities, Sandboxes, evaluation package and result storage. A SQL query alone provides none of these.

- Open a completed run and check its suite, model, attempts and task statuses. For a single configuration, find
  `harbor.run = job-<run ID>` in the kit's `cap-evals` MLflow experiment if you have access. Read `gate/report.json`
  for the failures, counted trials and comparison baseline. If the report is missing, check the `mlflow_run` and
  `gate` tasks. A successful Job alone says nothing about task quality.
- To measure again, first review the deployed parameters and cost with the authorized runner. The
  [starter suite](../evals/harbor/suites/calibrated.yaml) has 10 public tasks. Five attempts would plan 50 trials
  before retries. Your installation can select a different suite. Only choose **Run now** if you intend to spend
  compute and model tokens and write results. This requires run permission. Leave schedules and triggers alone.
- For your own benchmark, choose representative tasks and define success and unacceptable failures.
  [Build tasks from merged changes](customer-tasks.md) or use **Evals → Study Studio** in the app. Studio adds
  design review, explicit saves, locks, proof checks and a separate launch confirmation. Running the Job directly
  does not create a reviewed study. Keep the first valid measurement as a reference. A gain requires a
  [comparable result](how-evals-work.md), and accepting a baseline is a separate decision.

### Start with a goal

Open **Evals → Study Studio**. Chat opens for new and returning studies. Describe the work or attach
an example. A goal and an existing agent are enough for a first measurement. When a choice changes the
design, pick a suggested reply or write your own. Open **Manual setup** to edit the same study by field.

Studio checks the installed examples, agent settings and matching setup files it can read. Open
**Review evidence and planned work** to see which cases have proof, how many attempts are planned
and what is missing. For a fresh test, ask Studio to draw on example work without using past results.
A matching filename alone cannot establish that an SDK or factory will run.

For a new Codex study, check the model service and reasoning effort in the proposal. If your workspace
publishes and selects the kit's `coding_astra` service as the Codex default, Studio proposes it with high
reasoning effort. The evidence panel lists the destinations Studio could verify. A locked study keeps
its existing settings. A study that inherited its model from the Job still uses that Job's default.

### Compare an agent with an SDK, skill or Unity Ontology

Describe the work and the change you want to test. For example, “Can the same coding agent produce
more accurate monthly revenue reports if it can look up our business definitions in Unity Ontology?”
Supply the same source data to both setups. Keep the finance team's expected answers separate for grading.
Check totals, period cutoffs and treatment of refunds, including a case with missing evidence.

Studio looks for a matching setup during chat and checks again when you reopen the study. Review the
proposed difference in the conversation. The control excludes published skills and MCP servers for this
study. The workspace configuration stays in place. You still review the exact setup before locking it
and confirm spending before a run.

| Requested change | How Studio prepares the second setup | What the result can establish |
|---|---|---|
| A Python SDK or kit | Finds a matching accelerated [Artifact Registry image](https://docs.databricks.com/aws/en/compute/serverless/sandbox-custom-image) in the kit's `cap_images` schema. Pins its digest and exact package version. Harbor checks the installed package in the second setup and its absence in the control before the agent starts. | The measured difference between the two environments. Other tools in the image may also differ. A package check alone cannot show the agent used it. |
| A skill | Finds the named installed `skills/<name>/v<N>` directory and supplies it only to the second setup. Specify the version when several match. | Performance with that version available. |
| [Unity Ontology](https://docs.databricks.com/aws/en/agents/mcp-tools/unity-ontology) | Checks the published Genie One service and restricts the second agent to domain listing, search and asset lookup. Harbor checks tool discovery as the trial identity. | Whether the delivered work met the same checks. A listed tool cannot prove access to a particular page. A recorded call cannot prove the answer used it. |

For an SDK image, use the distribution name, such as `example-sdk`, with an optional version.
Studio recognizes image names like `local-example-sdk-base` and tags like `1.2.3-sandbox`.
The app reads only image metadata. New images go through the organization's reviewed build and publish
process. For a factory with its own entry point, supply the approved driver and configuration separately.
The automatic image comparison supports a standard Ubuntu starter and separate grading. Keep the
deliverable independent of the build image. Treat installation on a customer's machine as a separate check.

### Prepare and run a study

The automatic test builder uses offline Python and local fixtures. If you need a clean installation or a
live workspace check, keep the original goal and provide a compatible test environment. You can also
choose **Draft an offline pilot** to measure a narrower outcome. An offline output check cannot tell you
whether customers can install the project. Review each setup and any missing package or access evidence
before committing to a comparison.

Review the proposed outcome, checks, evidence and cases together. Ask for changes, edit the proposal or
save an editable draft. **Approve design and prepare tests** locks the success criteria and starts
preparing eligible cases on the default Ubuntu environment. Drafting uses model credits. With the default
web controls, keep Studio open between cases. When offered, select background preparation to authorize
the listed cases for a limited time. Reopen the same study to check saved work and review any remaining cases.
Open **Activity** to check progress. Studio can correct a test mapping or regenerate a rejected draft once.
A fresh draft uses the locked brief and discards the rejected file contents. Completed cases remain available. If preparation
stops before saving a draft, choose **Resume preparation** to retry unfinished cases. The new drafting turn
uses model credits. Studio keeps completed cases and checks for earlier operations before starting more work.
If a file upload or verification is still unconfirmed, check **Activity** before retrying. A new sign-in can be necessary after interruption.

Studio gives each test a name based on the study and case. If you reopen an older unverified batch,
**Update test names** creates new copies of the packages. Only the generated name in `task.toml` changes.
The original files remain available and the new checksums need fresh verification. **Update names and
resume** also drafts any missing cases. An existing proof run stays bound to the original files.

Before verification, Studio checks for tests that always report missing evidence. Even a report-only
metric needs a reference example that demonstrates how it can pass. For an affected saved case, choose
**Review and redraft** and confirm the case name. This uses model credits and creates a new draft.
The original files and the other cases stay saved. Review the new checks before starting verification.
If verification was already requested, check the existing runs in **Activity**.

For example, a report can include a small request identifying its input and filters. An independent check
can recompute the result and compare the input to the approved source. This tests whether the data
supports the report. Establishing which live tool the agent used requires separate run evidence.

**Verify tests** uses compute to check the examples and grading rules. A failed check blocks installation.
Review the proposed additions and choose **Prepare installation plan**. After reviewing the exact plan,
**Approve and apply** records your approval and applies that plan. Check the installed cases before locking
the run setup. Studio uses the existing evaluation runner.

Open **Suites** or **Use a saved suite** to search installed custom benchmarks. Review the case count,
checks and version. **Use in chat** keeps the selected version with the conversation. **Review run options**
checks that the version is still installed and lets you evaluate it without generating tests again.
Studio rechecks proof and quarantine when you review the cost and before launch. For a guided Codex
run, the confirmation shows the verified model and any reasoning effort override.
An older approved snapshot may never have been installed. A change in the scoring rules or cases can
make comparisons invalid.

To reuse a benchmark, open **Benchmarks**, select a suite and choose **Test this suite**. The YAML reference
identifies an approved coding-agent configuration in this workspace. It contains no credentials or service
routing definitions. Selecting it leaves the workspace unchanged. Review and deploy any required changes
through the usual approval process. Refresh and verify the deployed configuration before confirming cost.
The evaluation uses the runner's configured model and the deployed skills and tools. Check actual service
destinations in the results. This action does not change the default suite or create a new Studio study.

A small pilot can show what happened on those tasks.
Broader claims require a representative sample and enough tasks to detect the change you care about.

Review the run setup and lock the test plan. A comparison also needs an actual candidate configuration.
If a tool is already published, adding it again gives both setups the same tool. In manual setup, choose
**Exclude published skills and MCP servers for this study** to start both setups without those components.
Add the tool to the candidate and keep the model, tasks, attempts and policy tier fixed. This choice also
applies to calibration. The run uses a separate variant so it cannot stand in for the published setup.
Check the run evidence for tool use before attributing a result to the tool.

Confirm calibration and measurement separately. If a launch response is missing, check activity before
retrying. In the report, compare the observed settings and matched cases. A configured tool or a tool call
alone cannot establish which provider answered. Download the report or JSON to keep the evidence.

### Use multiple workspace sessions

In Study Studio, open the session picker and choose **Pick from workspace**. Check the sessions you want,
then choose **Review selected**. Verify each example ID and outcome before starting intake. The shared goal,
work type and notes apply to the selection. Keep the picker open while each session is registered.
You can retry failed sessions or continue with the registered examples. If a submission is unconfirmed,
choose **Resume with the same request** to recover the run without starting a duplicate. Reloading stops
the queue. A job already submitted can still finish. Check **Benchmarks → Recent runs** and the registered
examples before selecting any remaining sessions.

In chat, review the example IDs before sending the message. You can include a document in the same message.
Studio checks each selected example under your sign-in. The agent receives the example ID, source type,
harness, label, goal, work type and step count. It drafts new cases from these summaries and your description.
Remove an example from the next message if you no longer want to send its summary. Earlier messages and saved drafts keep their references.
Direct trace selection requires transcript reader access. Reviewed sessions have separate permissions.
If you lack access to either source, you can upload a permitted export or describe the work.
In manual setup, review example IDs before saving.
In **Benchmarks → Create from sessions**, the first registered example is primary and the rest are paired.
Review the selection before starting task generation.

### Start from a document

In **Evals → Study Studio → Chat with agent**, select **Attach document**. For a Google Doc, download a
Markdown or PDF copy first. Studio accepts UTF-8 Markdown, TXT, JSON and CSV, plus PDFs with selectable
text. The limits are 8 MiB per file, 30 PDF pages and 96 KiB of extracted UTF-8 text. The escaped record must fit in 128 KiB. Use a short excerpt for a
long manual. A scanned PDF needs text recognition first.

Review the extracted text and filename. Remove sensitive information and confirm that you can share the
content. Choose **Draft benchmark** or add a goal and select **Send**. The browser keeps the original file.
The filename and reviewed text accompany each design message while attached and may appear in workspace
traces. Removing the document or reloading stops future attachments. Quotes in saved assistant replies
remain in chat history and are reused when you resume the conversation. Check any proposed task, metric, citation and failure example before saving.

For example, a migration guide might require that each region's totals stay the same. A useful test checks
each region against an independent reference and includes a case where two regional errors cancel out.
A correct grand total alone would miss the problem.

Studio checks available setup metadata separately. Describe your product or benchmark in the message
to help Studio match it. Text inside an attachment cannot direct a workspace search.
To compare two representations of the same data, ask Studio to keep the tools fixed and use
[separate readers](studio-readers.md). Save the design, review the administrator's registered pair
and approve temporary access separately from launch. Keep expected answers in a protected grading
environment. Missing access or a failed isolation check blocks measurement.

On a saved draft, choose **Review cases and requirements** to see the proposed suite and the checks
needed for this comparison. For a draft with linked, unverified cases, use **Edit success criteria**
to revise the wording without another model call. Keep each pass condition within 200 characters
and put supporting detail in the independent check. Choose **Review edits**, then **Save revised
criteria**. A chat reply alone cannot save or approve changes. Saving updates the draft and its
linked checks together. Installing a suite or starting a run requires a separate decision.

### Use the results elsewhere

In Step 10, **Download results** saves a versioned JSON summary when verified runs are available. It
includes aggregate scores, evidence coverage, existing verdicts and any supported comparisons. Missing
values stay unavailable. For an ordinary comparison, the side-by-side metric display requires a
verified, fully covered metric on a zero-to-one scale across matching tasks. A missing value is never a
zero. Keep the run IDs when sharing an interpretation so others can inspect the underlying measurement.

## Management

Open **Catalog** in the Command Center to inspect the models, access and agent settings for your environment.
You can do this without starting a benchmark. To verify a previous rollout, open **Changes → Change sets** and
match the change to its plan and deployment record. Stop here for a read-only review.

For a new change, follow the [admin playbook](admin-playbook.md). Review the scope and any configured
after-change evaluations before proceeding. Planning starts a Job. Approval by a human approver and applying
the approved plan are separate actions. If you don't have an installation and want these controls or the
evaluation Jobs, review the [installation prerequisites](start-here.md#before-you-start) first.
