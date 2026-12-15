# Writing the kit's docs

For anyone who edits a page in `docs/`, the README, or the install notebook's and the admin skill's first messages. The reader these
pages are written for knows Databricks, but has never heard of the kit. Write for them first. Keep the technical detail below it, exactly.

## The two layers
- **The plain layer** is what a stranger reads first: a page's "In plain words", the reason before each major step, and
  [`start-here.md`](start-here.md). It says what something is for, who it's for and how long it takes.
- **The technical layer** is every command, version, file name and limit. It stays exact. Don't reword it to sound friendlier.

## Rules for the plain layer
1. **Plain verbs, short sentences.** Say "turn on", not "enable the feature flag". One idea to a sentence.
2. **Define a kit word where it first appears,** or link to [the glossary](start-here.md#words-youll-meet). If you add a word, add it to
   the glossary in the same change.
3. **No ticket numbers, milestone labels, gap numbers, or the names of test runs** (no `#123`, `M17`, "gap 46", "clean room"). They mean
   nothing to the reader. Link to the page that has the detail instead.
4. **No unexplained acronym.** Spell it out once, or leave it out.
5. **Say what you'll see when it works.** "You'll know it worked when the Overview page loads."
6. **Say what to do when it doesn't.** Name the next step, not only the problem.
7. **Give the reason before the step.** "Why this step exists" is one or two sentences.
8. **Every benefit gets a "so that", and only claims what's proven.** If a control is proven for one agent only, say so. If it's best
   effort without a tool, say so. Don't write "instantly" or "automatically" unless a test or a run shows it.
9. **Times come from a run, and say where the clock starts.** "About 25 minutes once the prerequisites are ready."

## Every adopter page opens the same way
A short **In plain words** at the top, three to five lines: what the page is for, who it's for, and how long it takes.

## Check your change
- Run the tests that read the docs: `tests/ops/test_bootstrap.py` pins the quickstart's command blocks and the prerequisites'
  checks, so a rewording near them can break a test.
- Read the plain layer aloud once. If you stumble, the reader will.
