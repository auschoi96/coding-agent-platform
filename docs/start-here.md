# Start here

**This is the first page to read.** It tells you what the kit is, what it gives you, what you do first, and what each of its words means.
Reading it takes about 10 minutes. You don't need to know anything about the kit, only some Databricks.

**Who it's for:** a Databricks workspace admin who is setting the kit up, and anyone who will approve its changes. Developers, whose coding
agents the kit governs, have their own page: `docs/developers.md`.

## What the kit is, in one paragraph
Developers at your company use coding agents (Claude Code, Codex and others) to write code. Left alone, each agent talks to a model on its
own, with its own settings, and there's no one place to see or steer it. The kit puts those agents behind your Databricks workspace.
Every request goes through one front door that you own, to models you chose, and every change to the setup is a proposal that a person
approves. You get a web app (the Command Center) to see it all and a chat assistant to help you use it.

```
 A developer's coding agent ──▶ the gateway (in your workspace) ──▶ the models you chose
        (run with `ug`)                    │
                                           ├─▶ usage and session records, kept in your workspace
                                           ▼
 You, in the Command Center ◀── what's happening: usage, tests of the agents, deployments
        │
        └─ propose a change ──▶ a person approves it ──▶ the kit applies it ──▶ developers get it
```

## What you get
- **Control.** You choose which models developers can use and who may use them. You can turn a model off for everyone, through a
  change that a person approves. You don't chase individual laptops, so that one place decides what everyone uses.
- **Cost you can see.** Each person has a request limit per minute, and usage is recorded per person and per tool, so that you can see
  where the tokens go before the bill shows you.
- **Safety.** On a developer's machine, the kit's standard setting switches off the agent's bypass mode (the one that skips its permission
  prompts), allows only the approved add-on tools, and keeps credential files out of the agent's reach, so that an agent can do less damage by mistake. (With a device-management
  tool such as MDM these settings are enforced; without one they're best effort, as `docs/harness-tiers.md` explains.) Every change to
  the kit itself is a proposal a person reads and approves, so that nothing changes behind your back. The chat assistant can read and
  draft, but it can't approve or apply anything.
- **Evidence.** The kit can test the agents on tasks taken from your own work, and compare each new run with an earlier accepted one,
  so that you can tell whether a new model or setting made the agents better or worse.

**One thing to know now:** the full set of controls and the tests are built and proven for Claude Code. Other agents go through the
gateway and are governed as far as each allows (`docs/harness-tiers.md` says how far).

## Who does what
You may not do all of this yourself. These are the people the kit needs, and what each one does.

| Who | What they do, once | Why you need them |
|---|---|---|
| **Account admin** | Turns on a Databricks preview called "Enhanced Unity Gateway". | The kit's session records need it. |
| **Metastore admin** | Sets up the workspace's trace table (the record of every request) and lets the kit read it. | Usage and session views come from it. |
| **Workspace admin** (you, probably) | Runs the install notebook, then opens the Command Center. | The notebook runs with their rights. |
| **Approver** | A person in a group the install creates. Reads a proposed change and approves it. | The kit never changes itself without one. |
| **Developer** | Runs one command to start their coding agent through the gateway. | They're who it's all for. |

`docs/admin-playbook.md` section 1 has the exact lists.

## Before you start
Tick these before you begin. Each is explained in `docs/prerequisites.md`; if you can't tick one, stop there and ask the person in the
"Who does what" table who can.
- [ ] A Databricks workspace with Unity Catalog and serverless compute.
- [ ] A catalog for the kit to keep its tables in (you can create an empty one). Make it on storage your company manages, not Databricks
  Default Storage: skills can't be published from a Default Storage catalog, and a catalog's storage can't be changed later.
- [ ] The Unity Gateway previews are turned on (the account admin turns on Enhanced Unity Gateway; `docs/prerequisites.md` lists the rest).
- [ ] The trace table is set up (the metastore admin does this).
- [ ] The Claude models the kit uses are available in your region (`docs/prerequisites.md` has a check for this).
- [ ] You're a workspace admin, and you know who your approver will be (it can be you).

## Your first three steps
This is the install you do from inside Databricks, with no terminal. (Teams that prefer running the bootstrap notebook from a terminal as a
one-time serverless run, or managing everything from Git and CI, use `docs/quickstart.md` instead.) Plan on about 25 minutes of your time once the prerequisites are ready, and most of it is waiting
while the installer runs.

1. **Get the release into your workspace.** The kit comes as a release: a zip file, and a file holding a 64-character code, the anchor,
   that proves the zip is the one you meant.
   - Download both from the release page (your Databricks account team gives you its link).
   - In your workspace, import the file `ops/bootstrap.py` from the zip as a notebook, and attach serverless compute to it. (A notebook
     is a page of code that runs in Databricks; this one only does the steps that need an admin. The zip's `ops/recovery.py` is for
     unusual cases; you won't need it now.)
   - Run all once. The boxes you fill in (called widgets) appear, and nothing is changed.
   - Set the `catalog` box, choose mode `install`, and run all again. It creates only the folder for the release, then asks for the zip.
     *You'll know it worked when* the notebook stops and tells you which file to upload, and where.
   - Upload the zip there, in Catalog Explorer. The next run finds it.
2. **Run the installer.** Paste the anchor into the `release` box, fill in the others, and run all again. The notebook says which it
   needs: the `warehouse` box takes a SQL warehouse's ID (on the warehouse's page, a code like `42b7bf9d65a63468`, not its name), the
   `trace_table` box takes the trace table's full name (`catalog.schema.table`), and sometimes it prints a word to type into the `confirm`
   box to accept one change.
   Mode `check` only reads: it tells you what's ready and what isn't, and changes nothing, so you can run it as often as you like. Mode
   `install` verifies the release and runs its checks before it creates anything beyond the folder that holds the zip, then installs.
   *You'll know it worked when* the notebook ends with three lines: a status, what to do next, and a link. If it needs something from
   you, it says what.
3. **Open the Command Center.** Follow the link. The first time, Databricks asks you to allow the app to act as you. Allow it.
   The first load can take 10 to 30 seconds while its warehouse starts; the page says so.
   *You'll know it worked when* the Value page loads: it's the first page, and it shows what to set up first until your own tests
   and sessions fill it. Overview, the operations view, is one click away.

If the notebook stops, read the line it ends with and fix what it says: that's what it's for. Its rows are labelled `STOP` (it can't
continue until this is fixed), `FIX` (something needs a change, sometimes by someone else) and `TODO` (a step still waiting for you,
such as a word to type to accept a change).

## A new install is empty, on purpose
After the install, most pages show little or nothing. That's expected: the kit shows what it measures, and nothing has happened yet.
- **No usage or sessions** until developers start using their coding agents.
- **No benchmark** until you add tasks taken from your own work, so that the tests mean something to you.
- **No baseline** until you run the tests and accept a run you trust. Later runs are compared with it.

What to do next, in order (the admin playbook, `docs/admin-playbook.md`, has the details of each):
1. **Share the developer page** the install wrote for you. The notebook's "developer page" row gives its path: in the kit catalog's
   `cap_ops` schema, `releases` volume, folder `developers`. A developer's first session shows on the Fleet page about 25 minutes after
   it starts: the gateway's records arrive about 20 minutes late, and the Command Center shows new data within about 5 minutes after that.
2. **Make your first benchmark** on the Benchmarks page, from a real session: Source, then Label & Intake, then Preview & Generate (it
   shows what generating will cost before it spends anything), then Review Proof, then Adopt, which drafts a change set you approve. In
   the second step you can name, in plain words, what the benchmark should measure. Benchmarks created with this wizard populate the
   **Evals** page; to populate the **Value** home page with an organizational value claim, follow the seeded value-suite flow ("Build a
   value suite" on the Evals page).
3. **Run the tests on it.** "Measure it first", on a part in Parts & access, runs one test of a model or setting against what's live.
   It's off until a change set turns it on, and each run spends model tokens, within a cap per run and per day.
4. **Accept a baseline:** on the Evals page, "Promote to Baseline" a run you trust. Later runs are compared with it.
5. **Make a change and measure it.** When you approve a change, name the test run you relied on in "Eval run this approval relied on".
   Once you have a seeded value suite, the Value page shows the change, the test's verdict on it, and developers' sessions before and after.

## Changing things later
You change the kit by proposing a change, not by editing settings. A proposal is called a **change set**. A new release of the kit works the same way: either run the bootstrap notebook in mode `upgrade` with the new release's anchor, or (for an ordinary release, without importing a notebook) stage the verified release, point the deploy Job at it, and draft the upgrade with the `cap-draft-change` Job (`docs/admin-playbook.md` section 7). Either way, the kit plans the move as a change set and you approve and apply it in the Command Center. The assistant in the Command
Center can draft most kinds of change for you when you ask (models and who may use them, harness settings, add-on tools, skills,
test prices and suites, and rolling a part back), and nothing is drafted until you confirm its card. The kit then shows a plan:
exactly what would change. A person reads it and approves it, and then the kit applies it. Nothing changes before the approval.
**Value** (the first page) is where you see whether a change paid off: a test you ran on it, linked when you approved it, shows the
cause; developers' sessions before and after show what happened, but other things change too, so the page labels those as observed.

## For developers
A developer starts a coding agent with one command and signs in once. `docs/developers.md` explains what that gives you and what changes
on your machine. Read `docs/developer-machine.md` before installing on a machine that already has another coding-agent setup.

To see how a test decides its verdict, read [How evals work](how-evals-work.md).

## Words you'll meet
| Word | What it means | You'll meet it |
|---|---|---|
| **Coding agent / harness** | A program that writes code with a model's help, such as Claude Code or Codex. The kit calls them harnesses. | Everywhere |
| **`ug`** | Short for Unity Gateway: the command developers run to start a harness signed in through your workspace. | Developer page |
| **Gateway** | The front door in your workspace that every model request goes through. It applies limits and records usage. | Parts & access, Overview |
| **Model service** | A named entry in the gateway that developers actually call, with its limits and its fallback model. | Parts & access |
| **Kit catalog** | The Unity Catalog catalog where the kit keeps its tables, files and settings. | Install |
| **Release** | One sealed copy of the kit, as a zip file, named by a short code. | Install, upgrades |
| **Anchor** | The 64-character code that proves a zip is the real release. It comes with the zip, from the release page your Databricks account team points you to. You paste it into the notebook. | Install, upgrades |
| **Release page** | Where a release's zip and its anchor file are published. Your Databricks account team tells you where it is. | Install, upgrades |
| **Bootstrap notebook** | The Databricks notebook that does the steps only an admin can do. A second notebook handles unusual cases. | Install |
| **Service principal** | An identity for software rather than a person. The kit makes four: one deploys the kit (it holds admin rights, so treat its secrets with care), one probes, one runs the tests, and one is what a test agent runs as. | Install, Overview |
| **Command Center** | The kit's web app: Value (the first page), Overview, Evals, Fleet, Parts & access, Change sets, Benchmarks, Deployments and Changes. In Databricks it's the app named `cap-admin`. | After install |
| **Value** | The Command Center's first page: did a change improve real work, and at what cost. A test's verdict on a change shows that the change caused a result; numbers from developers' live sessions are only observed, and the page labels them so. | Command Center |
| **Assistant** | The chat drawer in the Command Center. It answers questions and drafts changes. It can't approve or apply. | Command Center |
| **Change set** | A proposed change to the kit's settings, written down so a person can read exactly what would change. | Changing things |
| **Plan** | What applying a change set would do, listed before anything happens. | Change sets |
| **Approver** | A person in the approvers group. Only they can approve a change set. | Change sets |
| **Confirm word** | A word the notebook prints that you type into its `confirm` box to accept one specific change. It names what you're accepting, so a plain "yes" or a word from another run does nothing. | Install, upgrades |
| **Policy tier** | A ready-made set of settings for developers' machines. "Standard" is the kit's default. | Developer machine |
| **Trace table** | A Databricks table that records every gateway request, including what was asked and answered. Treat it as sensitive. | Install |
| **Test (eval) and trial** | A test measures how well an agent does real tasks. A trial is one agent run on one task, in a Sandbox (an isolated Databricks environment). | Evals |
| **Benchmark** | The set of tasks you've taken from your own work, used for tests. | Benchmarks |
| **Baseline** | An accepted earlier run. New runs are compared with it, and the result is a label such as Better, Worse or Broken. | Evals |
| **Canary** | A test the kit runs every night on the default tasks, to warn you early if the agents got worse (like the canary in a mine). It's off until you turn it on, because it spends model tokens. | Overview |
| **Skill** | A versioned folder of instructions (a `SKILL.md` file and what it needs) that the kit rolls out to developers' agents. | Change sets |
| **Probe** | A small scheduled request that checks the gateway still answers. Teams that run the kit from Git and CI set these up; an install from inside Databricks runs none, and the Overview card says so. | Overview |

## If something goes wrong
1. **Read what the notebook or the page says.** It names the problem and the next step.
2. **Look it up** in `docs/admin-playbook.md`, section "When things go wrong".
3. **Ask your Databricks account team.** They can help with anything the notebook, the page and the playbook don't answer.
