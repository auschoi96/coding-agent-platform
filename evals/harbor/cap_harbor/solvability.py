"""AST public-symbol advisory check for session-derived Harbor tasks (S3a).

Flags new public symbols (functions, classes, module-level constants) that hidden tests import or access from base-workspace modules
when those symbols do not yet exist in `environment/base/` and are not named in `instruction.md`. Advisory only — never blocks.

Covers (over `CAP_IMPORT_ROOTS` directories):
- `from mod import name`
- `import mod` followed by `mod.name` (with or without `as`)
- `import pkg.sub` followed by `pkg.sub.name` (chained attribute access)

Intentionally NOT covered (advisory scope cap):
- `__init__.py` re-exports, star imports (`from mod import *`), `importlib`, `getattr`, and aliases through assignment.
"""

from __future__ import annotations

import ast
import re
import sys
from collections.abc import Sequence
from pathlib import Path

CAP_IMPORT_ROOTS_RE = re.compile(r'^\s*(?:export\s+)?CAP_IMPORT_ROOTS\s*=\s*["\']?([^"\'\n#]+)["\']?', re.M)


def _module_name(root_dir: Path, py_file: Path) -> str:
    parts = list(py_file.relative_to(root_dir).with_suffix("").parts)
    if parts and parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(parts)


def _assigned_names(target: ast.expr) -> set[str]:
    if isinstance(target, ast.Name):
        return {target.id} if not target.id.startswith("_") else set()
    if isinstance(target, (ast.Tuple, ast.List)):
        return {n for elt in target.elts for n in _assigned_names(elt)}
    return set()


def _defined_public_symbols(tree: ast.AST) -> set[str]:
    names: set[str] = set()
    for node in getattr(tree, "body", ()):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and not node.name.startswith("_"):
            names.add(node.name)
        elif isinstance(node, ast.Assign):
            names.update(n for t in node.targets for n in _assigned_names(t))
        elif isinstance(node, ast.AnnAssign):
            names.update(_assigned_names(node.target))
        elif isinstance(node, ast.Import):
            names.update(n for a in node.names if not (n := a.asname or a.name.split(".", 1)[0]).startswith("_"))
        elif isinstance(node, ast.ImportFrom):
            names.update(n for a in node.names if a.name != "*" and not (n := a.asname or a.name).startswith("_"))
    return names


def _resolve_root_dirs(root: Path, import_roots: Sequence[str] | None) -> list[Path]:
    if not root.is_dir():
        return []
    base = root.resolve()
    dirs: list[Path] = []
    for rel in [r.strip() for r in (import_roots or (".",)) if r and r.strip()] or ["."]:
        p = (base / rel).resolve()
        if (p == base or base in p.parents) and p.is_dir() and p not in dirs:
            dirs.append(p)
    return dirs


def _inventory(root: Path, import_roots: Sequence[str] | None) -> tuple[dict[str, set[str]], set[str]]:
    """Map dotted module name -> public symbols defined under `import_roots`, plus top-level module names."""
    by_mod: dict[str, set[str]] = {}
    top_roots: set[str] = set()
    for scan_dir in _resolve_root_dirs(root, import_roots):
        for py_file in sorted(scan_dir.rglob("*.py")):
            if not (mod := _module_name(scan_dir, py_file)):
                continue
            top_roots.add(mod.split(".", 1)[0])
            try:
                tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
            except (OSError, SyntaxError, UnicodeDecodeError):
                by_mod.setdefault(mod, set())
                continue
            by_mod.setdefault(mod, set()).update(_defined_public_symbols(tree))
    return by_mod, top_roots


def _dotted_prefixes(mods: set[str]) -> set[str]:
    return {".".join(parts[:i]) for m in mods for parts in (m.split("."),) for i in range(1, len(parts))}


def _attr_chain(node: ast.Attribute) -> tuple[str, list[str]] | None:
    parts, cur = [node.attr], node.value
    while isinstance(cur, ast.Attribute):
        parts.append(cur.attr)
        cur = cur.value
    return (cur.id, list(reversed(parts))) if isinstance(cur, ast.Name) else None


def _mentioned_in_instruction(symbol: str, instruction_text: str) -> bool:
    return bool(re.search(rf"(?<![A-Za-z0-9_]){re.escape(symbol)}(?![A-Za-z0-9_])", instruction_text))


def check_symbols(
    base_dir: Path, hidden_dir: Path, instruction_text: str, *, import_roots: Sequence[str] | None = None, module_roots: Sequence[str] | None = None
) -> list[str]:
    """Return sorted advisory warnings for new public symbols referenced in `hidden_dir` that are absent from `instruction_text`."""
    by_mod, top_roots = _inventory(Path(base_dir), import_roots)
    hidden_by_mod, _ = _inventory(Path(hidden_dir), import_roots)
    extra = {r.strip().split(".", 1)[0] for r in (module_roots or ()) if r and r.strip()}
    roots = top_roots | extra
    if not roots or not Path(hidden_dir).is_dir():
        return []

    known_mod_or_pkg = set(by_mod) | _dotted_prefixes(set(by_mod))
    hidden_mods = set(hidden_by_mod) | _dotted_prefixes(set(hidden_by_mod))
    warnings: list[str] = []
    seen: set[tuple[str, str]] = set()

    for py_file in sorted(Path(hidden_dir).rglob("*.py")):
        rel = py_file.relative_to(hidden_dir).as_posix()
        try:
            tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=str(py_file))
        except (OSError, SyntaxError, UnicodeDecodeError) as e:
            warnings.append(f"advisory: could not parse {rel} ({e})")
            continue

        aliases: dict[str, str] = {}
        imported_mods: set[str] = set()
        referenced: list[tuple[str, str]] = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for a in node.names:
                    parts = a.name.split(".")
                    if parts[0] in roots:
                        imported_mods.update(".".join(parts[:i]) for i in range(1, len(parts) + 1))
                        aliases[a.asname or parts[0]] = a.name if a.asname else parts[0]
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module and node.module.split(".", 1)[0] in roots:
                for a in node.names:
                    if a.name == "*" or a.name.startswith("_"):
                        continue
                    sub_mod = f"{node.module}.{a.name}"
                    if sub_mod in known_mod_or_pkg:
                        imported_mods.add(sub_mod)
                        aliases[a.asname or a.name] = sub_mod
                    else:
                        referenced.append((node.module, a.name))

        nested_attrs = {id(n.value) for n in ast.walk(tree) if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Attribute)}
        mod_prefixes = known_mod_or_pkg | imported_mods
        for node in ast.walk(tree):
            if isinstance(node, ast.Attribute) and id(node) not in nested_attrs and (chain := _attr_chain(node)) is not None:
                root_id, attrs = chain
                if root_id in aliases:
                    cur = aliases[root_id]
                    for attr in attrs:
                        nxt = f"{cur}.{attr}"
                        if nxt in mod_prefixes:
                            cur = nxt
                        else:
                            if not attr.startswith("_"):
                                referenced.append((cur, attr))
                            break

        for mod, sym in referenced:
            if (mod, sym) in seen or mod in hidden_mods or f"{mod}.{sym}" in hidden_mods or sym in by_mod.get(mod, ()) or f"{mod}.{sym}" in known_mod_or_pkg:
                continue
            if not _mentioned_in_instruction(sym, instruction_text):
                seen.add((mod, sym))
                warnings.append(f"advisory: {rel} references new public symbol '{mod}.{sym}' absent from environment/base/ and not named in instruction.md")
    return sorted(warnings)


def _import_roots_from_test_sh(task_dir: Path) -> list[str]:
    test_sh = task_dir / "tests" / "test.sh"
    if not test_sh.is_file():
        return ["."]
    matches = CAP_IMPORT_ROOTS_RE.findall(test_sh.read_text(encoding="utf-8", errors="replace"))
    return matches[-1].split() if matches and matches[-1].split() else ["."]


def check_task(task_dir: Path) -> list[str]:
    """Run the AST public-symbol advisory check on a Harbor task directory."""
    task_dir = Path(task_dir)
    inst_path = task_dir / "instruction.md"
    instruction = inst_path.read_text(encoding="utf-8", errors="replace") if inst_path.is_file() else ""
    return check_symbols(task_dir / "environment" / "base", task_dir / "tests" / "hidden", instruction, import_roots=_import_roots_from_test_sh(task_dir))


def main(argv: list[str] | None = None) -> None:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1:
        print("usage: python3 -m cap_harbor.solvability <task-dir>", file=sys.stderr)
        sys.exit(2)
    for w in check_task(Path(args[0])):
        print(w)


if __name__ == "__main__":
    main()
