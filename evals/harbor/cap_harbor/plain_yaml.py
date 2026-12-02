"""Plain YAML, PR-10c's binding check: YAML that PyYAML (Harbor, the gate) and Terraform's yamldecode (cap-deploy, which checks a change
set's files before the approver signs off) read alike. cap-deploy refuses the rest with a text scan (ops/cap_kit_ops/changes.py
check_plain_yaml); this is the same rule on PyYAML's own events and nodes, run where PyYAML reads the file: harbor_job.py's --suite,
and gate.py's profile, accepted.yaml and prices.yaml. evals/harbor/tests/fixtures/plain-yaml-cases.json keeps the two in step.

Refused:
- a control character, a byte-order mark or a line break other than \\n;
- on the parse events, before anything is composed (an alias bomb is never expanded): an alias, an anchor, an explicit tag, a
  directive, an explicit document start or end, and more than one document;
- on the composed nodes: a key that isn't a plain or quoted text scalar to PyYAML (true, 1, .inf, {true}, a merge key, a complex
  key); an unquoted scalar Terraform reads differently: y/n/yes/no/on/off, a number-like scalar that isn't a plain decimal (0777,
  0o17, 1:30, 1_000, 1e3, +1, dates, .inf, .nan), and `=` or `<<` as a value.
"""

import bisect
import re
import unicodedata

# Two-tier invisible-Unicode rule (Co-owner + M17, 2026-12-01; kept in step with ops/cap_kit_ops/changes.py and
# bundles/admin/app/server/input-edits.ts via evals/harbor/tests/fixtures/plain-yaml-cases.json):
# 1. YAML config values (kit.yaml, envs/) refuse ALL Unicode Format (Cf, including ZWJ/ZWNJ/bidi), Default_Ignorable_Code_Point
#    (including Tags U+E0000..U+E0FFF), and Private-Use (Co, all planes) characters, both raw and backslash-escaped in double-quoted
#    scalars, naming 1-based line and U+XXXX.
# 2. Skill text (checked separately in cap-deploy) refuses Tag, bidi, and Co while allowing other Cf (e.g. ZWNJ/ZWJ), and approval
#    surfaces (changes.report() and ChangeSet.tsx) visibly escape EVERY Cf/Default_Ignorable/Co/Cc character as <U+XXXX>.
BAD_CHARS = re.compile("[\x00-\x08\x0b-\x1f\x7f\x85\u2028\u2029\ufeff]")
BOOLISH = re.compile(r"(?i)y|n|yes|no|on|off")
PLAIN_NUMBER = re.compile(r"-?(0|[1-9][0-9]*)([.][0-9]+)?")
NUMBERISH = re.compile(r"[-+]?[.]?[0-9]")
TAG = "tag:yaml.org,2002:"

UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES: tuple[tuple[int, int], ...] = (
    (0x00AD, 0x00AD),
    (0x034F, 0x034F),
    (0x0600, 0x0605),
    (0x061C, 0x061C),
    (0x06DD, 0x06DD),
    (0x070F, 0x070F),
    (0x0890, 0x0891),
    (0x08E2, 0x08E2),
    (0x115F, 0x1160),
    (0x17B4, 0x17B5),
    (0x180B, 0x180F),
    (0x200B, 0x200F),
    (0x202A, 0x202E),
    (0x2060, 0x206F),
    (0x3164, 0x3164),
    (0xFE00, 0xFE0F),
    (0xFEFF, 0xFEFF),
    (0xFFA0, 0xFFA0),
    (0xFFF0, 0xFFFB),
    (0x110BD, 0x110BD),
    (0x110CD, 0x110CD),
    (0x13430, 0x1343F),
    (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A),
    (0xE0000, 0xE0FFF),
)
_PINNED_UNICODE_15_1_STARTS: tuple[int, ...] = tuple(lo for lo, _ in UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES)


def _is_pinned_unicode_15_1_cf_or_default_ignorable(cp: int) -> bool:
    idx = bisect.bisect_right(_PINNED_UNICODE_15_1_STARTS, cp) - 1
    if idx < 0:
        return False
    lo, hi = UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES[idx]
    return lo <= cp <= hi


def _is_invisible_unicode(ch: str) -> bool:
    """Format (Cf), Default_Ignorable_Code_Point (incl. Tags U+E0000..U+E0FFF), and Private-Use (Co, all planes) under Unicode 15.1+."""
    return unicodedata.category(ch) in {"Cf", "Co"} or _is_pinned_unicode_15_1_cf_or_default_ignorable(ord(ch))


def problems(text: str) -> list[str]:
    """Each way the text isn't plain YAML, with its line; [] when it is. A text PyYAML can't parse is one problem, naming the error."""
    import yaml

    bad = BAD_CHARS.search(text)
    if bad:
        return [f"line {text.count(chr(10), 0, bad.start()) + 1}: character U+{ord(bad.group()):04X} (a control character, a byte-order "
                "mark or a line break other than \\n), which the two parsers split or read differently"]
    for pos, ch in enumerate(text):
        if _is_invisible_unicode(ch):
            return [f"line {text.count(chr(10), 0, pos) + 1}: character U+{ord(ch):04X} (an invisible format, tag or private-use "
                    "character), which hides text from approvers"]
    documents = 0
    try:
        for event in yaml.parse(text, Loader=yaml.SafeLoader):
            where = f"line {event.start_mark.line + 1}"
            if isinstance(event, yaml.AliasEvent):
                return [f"{where}: an alias (*{event.anchor}): write the value out"]
            if getattr(event, "anchor", None):
                return [f"{where}: an anchor (&{event.anchor}): write the value out"]
            if isinstance(event, (yaml.ScalarEvent, yaml.CollectionStartEvent)) and event.tag is not None:
                return [f"{where}: a tag ({event.tag}): leave it out, and quote the value if it's text"]
            if isinstance(event, yaml.DocumentStartEvent):
                documents += 1
                if event.explicit or event.version or event.tags:
                    return [f"{where}: a directive or document marker: one document a file, with neither"]
            if isinstance(event, yaml.DocumentEndEvent) and event.explicit:
                return [f"{where}: a document end marker (...): leave it out"]
        if documents > 1:
            return ["more than one document: one a file"]
        root = yaml.compose(text, Loader=yaml.SafeLoader)
        found: list[str] = []
        walk(root, found)
    except yaml.YAMLError as error:
        return [f"isn't YAML ({str(error).splitlines()[0] if str(error) else type(error).__name__})"]
    except (RecursionError, ValueError) as error:  # nesting too deep, or an escape PyYAML can't decode (the verifier, #250)
        return [f"isn't YAML that can be checked ({type(error).__name__})"]
    return found


def walk(node, found: list[str]) -> None:
    import yaml

    if isinstance(node, yaml.MappingNode):
        seen_keys: set[str] = set()
        for key, value in node.value:
            where = f"line {key.start_mark.line + 1}"
            if not isinstance(key, yaml.ScalarNode):
                found.append(f"{where}: a key that isn't a scalar: write it as text")
            elif key.value == "<<":  # quoted or escaped too: Terraform merges it, over the keys before it; PyYAML keeps it as text
                found.append(f"{where}: a merge key (<<), quoted or not: write the keys out")
            elif key.tag != TAG + "str":  # a plain true, null, 1 or .inf resolves to bool, null, int or float
                found.append(f"{where}: the key {key.value!r} unquoted, which PyYAML reads as {key.tag.removeprefix(TAG)} and Terraform as "
                             "text: quote it")
            else:
                if key.value in seen_keys:
                    found.append(f"{where}: duplicate key {key.value!r}")
                else:
                    seen_keys.add(key.value)
                scalar(key, found)
            walk(value, found)
    elif isinstance(node, yaml.SequenceNode):
        for item in node.value:
            walk(item, found)
    elif isinstance(node, yaml.ScalarNode):
        scalar(node, found)


def scalar(node, found: list[str]) -> None:
    """An unquoted scalar's text against what the two parsers do with it; quoted scalars are text to both (still checked for escaped Cf/Co/Tag)."""
    where = f"line {node.start_mark.line + 1}"
    for ch in node.value:
        if _is_invisible_unicode(ch):
            found.append(f"{where}: character U+{ord(ch):04X} (an invisible format, tag or private-use character), which hides text from approvers")
            return
    if node.style is not None:
        return
    text, kind = node.value, node.tag.removeprefix(TAG)
    if BOOLISH.fullmatch(text):
        found.append(f"{where}: {text!r} unquoted, which Terraform and PyYAML read differently: quote it, or write true or false")
    elif (NUMBERISH.match(text) or kind in ("int", "float", "timestamp")) and not PLAIN_NUMBER.fullmatch(text):
        found.append(f"{where}: {text!r} unquoted, which Terraform and PyYAML read differently: quote it, or write a plain number such "
                     "as 42 or 0.5")
    elif kind in ("value", "merge"):
        found.append(f"{where}: {text!r} unquoted, which PyYAML refuses as a value: quote it")
