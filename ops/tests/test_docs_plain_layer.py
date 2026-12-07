"""The docs' plain layer (docs/start-here.md, and the README above its "Technical reference") stays plain. A newcomer reads these first, so
the checks are mechanical: every kit word the glossary must define is defined once, with a "you'll meet it"; none of the labels only
the kit's builders know appears (ticket numbers, milestone labels, gap numbers, test-run names, the internal product name); every
relative link resolves, anchors included; the README carries no numbered step list that names a notebook mode (the walkthrough is
start-here's alone, so two copies can't drift); and an unfilled placeholder can't reach a release, because release.yml refuses a tag
while the marker is in the page."""
import re

from conftest import REPO

START = REPO / "docs/start-here.md"
README = REPO / "README.md"
TERMS = ["Coding agent / harness", "`ug`", "Gateway", "Model service", "Kit catalog", "Release", "Anchor", "Bootstrap notebook",
         "Service principal", "Command Center", "Assistant", "Change set", "Plan", "Approver", "Policy tier", "Trace table",
         "Test (eval) and trial", "Benchmark", "Baseline", "Canary", "Probe", "Confirm word", "Release page", "Skill",
         "Value"]
_INTERNAL_NAME = "Is" + "aac"
BANNED = re.compile(rf"#\d+|\bM\d+\b|\bPR-\d|\bgaps? \d+\b|clean room|\b{_INTERNAL_NAME}\b|\bmilestone\b", re.I)
PLACEHOLDER = "[PLACEHOLDER"


def plain_layer() -> dict[str, str]:
    return {"docs/start-here.md": START.read_text(), "README.md": README.read_text().split("\n## Technical reference")[0]}


def slug(heading: str) -> str:
    return re.sub(r"\s", "-", re.sub(r"[^a-z0-9 -]", "", heading.strip("# ").lower()))


def test_the_glossary_defines_each_kit_word_once_with_where_you_meet_it():
    text = START.read_text().split("## Words you'll meet")[1].split("\n## ")[0]
    rows = re.findall(r"^\| \*\*(.+?)\*\* \| (.+?) \| (.+?) \|$", text, re.M)
    assert sorted(term for term, _, _ in rows) == sorted(TERMS)  # each word once, and no word the list doesn't know
    assert all(meaning.strip() and meet.strip() for _, meaning, meet in rows)


def test_the_plain_layer_has_none_of_the_labels_only_the_builders_know():
    assert BANNED.search(f"Matches {_INTERNAL_NAME} parity")
    found = {name: sorted(set(BANNED.findall(text))) for name, text in plain_layer().items() if BANNED.search(text)}
    assert not found, found


def test_every_relative_link_in_the_plain_layer_resolves_anchors_included():
    for name in ("docs/start-here.md", "README.md", "docs/writing-docs.md"):
        base = (REPO / name).parent
        text = (REPO / name).read_text()
        text = text.split("\n## Technical reference")[0] if name == "README.md" else text
        for target in re.findall(r"\]\(([^)\s]+)\)", text):
            if target.startswith(("http", "#")):
                continue
            path, _, anchor = target.partition("#")
            assert (base / path).is_file(), f"{name} links {target}"
            if anchor:
                assert anchor in {slug(h) for h in re.findall(r"^#+ .*$", (base / path).read_text(), re.M)}, f"{name}: {target}"


def test_an_unfilled_placeholder_in_the_plain_layer_blocks_a_release():
    release = (REPO / ".github/workflows/release.yml").read_text()
    assert PLACEHOLDER in release and all(name in release for name in plain_layer())  # release.yml greps every plain-layer page, marked or not


def test_the_readme_has_no_numbered_steps_that_name_a_notebook_mode():
    steps = [line for line in README.read_text().splitlines() if re.match(r"\s*\d+\. ", line) and re.search(r"\bmode\b", line)]
    assert not steps, steps
