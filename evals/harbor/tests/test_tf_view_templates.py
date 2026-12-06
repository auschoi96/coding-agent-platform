"""Pin that Terraform UC VIEW templates never start with a SQL comment.

Unity Catalog strips leading comments when storing a view definition, while
databricks_sql_table only suppresses whitespace differences, so a leading `--`
or `/*` comment makes `terraform plan -detailed-exitcode` perpetually non-empty.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
TF_ROOT = REPO / "infra" / "terraform"
VIEW_TEMPLATE_RE = re.compile(
    r'view_definition\s*=\s*[^=\n]*templatefile\(\s*"\$\{path\.module\}/([^"]+\.sql\.tftpl)"'
)


def _view_sql_templates() -> list[Path]:
    found: set[Path] = set()
    for tf in sorted(TF_ROOT.rglob("*.tf")):
        for rel in VIEW_TEMPLATE_RE.findall(tf.read_text(encoding="utf-8")):
            found.add((tf.parent / rel).resolve())
    return sorted(found)


def test_tf_view_sql_templates_have_no_leading_comments() -> None:
    templates = _view_sql_templates()
    assert templates, f"no VIEW *.sql.tftpl templates found under {TF_ROOT}"
    offenders: list[str] = []
    for path in templates:
        first = next(
            (s for line in path.read_text(encoding="utf-8").splitlines() if (s := line.lstrip("\ufeff").strip())),
            "",
        )
        if not first or first.startswith(("--", "/*")):
            offenders.append(str(path.relative_to(REPO)))
    assert not offenders, (
        "UC drops leading SQL comments from stored VIEW definitions so Terraform plans never converge; "
        f"remove leading `--` or `/*` comments from: {', '.join(offenders)}"
    )
