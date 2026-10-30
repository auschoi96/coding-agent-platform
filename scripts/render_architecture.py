"""Render docs/architecture.svg (and .png via headless Chrome) from an explicit layout.

Usage: python scripts/render_architecture.py [--chrome PATH]
"""

from __future__ import annotations

import argparse
import html
import os
import shutil
import subprocess
import sys
from pathlib import Path

W, H = 2400, 1450
DOCS = Path(__file__).resolve().parent.parent / "docs"

INK = "#1B3139"
MUTED = "#5A6F77"
PALETTE = {
    "git": ("#EEF3F5", INK),
    "ship": (INK, "#FFFFFF"),
    "dbx": ("#FFF4F0", "#FF3621"),
    "dev": ("#F1F7EE", "#3C7A2A"),
    "band": ("#FFFFFF", "#BDCDD3"),
    "chip": ("#FFFFFF", "#FF3621"),
}

out: list[str] = []


def esc(s: str) -> str:
    return html.escape(s, quote=False)


def panel(x, y, w, h, title, fill="#FBFAF8", stroke="#BDCDD3", size=19):
    out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="14" fill="{fill}" stroke="{stroke}" stroke-width="2"/>')
    out.append(f'<text x="{x + 16}" y="{y + 30}" font-size="{size}" font-weight="700" fill="{INK}">{esc(title)}</text>')


def box(x, y, w, h, kind, title, lines=(), size=16):
    fill, stroke = PALETTE[kind]
    text = "#FFFFFF" if kind == "ship" else INK
    sub = "#D7E1E5" if kind == "ship" else MUTED
    out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="10" fill="{fill}" stroke="{stroke}" stroke-width="2"/>')
    n = 1 + len(lines)
    lh = size + 7
    top = y + h / 2 - (n - 1) * lh / 2 + size / 3
    cx = x + w / 2
    out.append(f'<text x="{cx}" y="{top}" text-anchor="middle" font-size="{size + 2}" font-weight="700" fill="{text}">{esc(title)}</text>')
    for i, line in enumerate(lines, start=1):
        out.append(f'<text x="{cx}" y="{top + i * lh}" text-anchor="middle" font-size="{size}" fill="{sub}">{esc(line)}</text>')


def arrow(points, label=None, at=None, dashed=False, anchor="middle"):
    d = "M " + " L ".join(f"{px} {py}" for px, py in points)
    dash = ' stroke-dasharray="9 7"' if dashed else ""
    out.append(f'<path d="{d}" fill="none" stroke="{MUTED}" stroke-width="2.4"{dash} marker-end="url(#arrow)"/>')
    if label:
        lx, ly = at
        out.append(
            f'<text x="{lx}" y="{ly}" text-anchor="{anchor}" font-size="15" font-style="italic" fill="{INK}" '
            f'paint-order="stroke" stroke="#FFFFFF" stroke-width="6">{esc(label)}</text>'
        )


def line(points, dashed=False):
    d = "M " + " L ".join(f"{px} {py}" for px, py in points)
    dash = ' stroke-dasharray="9 7"' if dashed else ""
    out.append(f'<path d="{d}" fill="none" stroke="{MUTED}" stroke-width="2.4"{dash}/>')


def build() -> str:
    out.append(f'<rect width="{W}" height="{H}" fill="#FFFFFF"/>')
    out.append(f'<text x="30" y="46" font-size="30" font-weight="700" fill="{INK}">Coding-Agent Platform Kit — an "Isaac-in-a-box" for enterprises on Databricks</text>')
    out.append(
        f'<text x="30" y="78" font-size="18" fill="{MUTED}">Roll out Claude Code, Codex, Pi or other harnesses org-wide · governed by Unity Gateway + Unity Catalog · '
        "deployed by DABs + Terraform · evaluated with MLflow · observable end to end</text>"
    )

    # ① Git
    panel(30, 140, 360, 700, "① Source of truth — Git repo")
    box(50, 190, 320, 110, "git", "config/<env>/", ["coding-agent-config.json", "API-native · one per home workspace"])
    box(50, 315, 320, 130, "git", "policies/<harness>/", ["Claude managed-settings.d drop-ins", "Codex requirements.toml", "Gemini settings · Pi models"])
    box(50, 460, 320, 100, "git", "bundles/ · infra/terraform/", ["workspace (DABs) + account IaC"])
    box(50, 575, 320, 130, "git", "marketplace/", ["plugins + skills · OWNERS", "beta / stable · validators", "routing evals · kill list"])
    box(50, 720, 320, 100, "git", "evals/", ["task suites · judges · rubrics"])

    # ② Deploy & distribute
    panel(430, 140, 340, 700, "② Deploy & distribute")
    box(450, 190, 300, 200, "ship", "GitHub Actions", ["validate → plan (PR comment)", "→ deploy dev → eval gate", "→ promote staging / prod", "drift detect · kill switch"])
    box(450, 430, 300, 150, "ship", "capctl", ["render · apply gateway", "doctor · debug-bundle", "append-only change log"])
    box(450, 620, 300, 200, "ship", "MDM bootstrap", ["root · every 4h · pinned CLIs", "kit drop-ins, then ug configure", "(pulls the published config)", "verify · device heartbeat"])

    # ③ Surfaces
    panel(810, 140, 340, 700, "③ Developer & automation surfaces")
    box(830, 190, 300, 170, "dev", "Bots & background agents", ["Agent Bricks runtime", "bot service principals"])
    box(830, 390, 300, 170, "dev", "CI & synthetic probes", ["claude -p · codex exec · pi -p", "service principals", "traces → MLflow"])
    box(830, 590, 300, 190, "dev", "Developer laptops", ["ug claude · codex · pi", "gemini · opencode", "per-user OAuth"])

    # ④ Databricks
    panel(1190, 140, 1180, 1000, "④ Databricks — gateway home workspace (one per env / region)", fill="#FFFBF9", stroke="#FF3621")
    panel(1210, 190, 1140, 290, "Governance & access", fill="#FFFFFF", size=17)
    box(1230, 230, 520, 230, "dbx", "Unity Gateway", ["org model services · BYO providers", "MCP services · skills access", "grants / ABAC · rate limits", "budgets · smart routing · tags"])
    box(1770, 230, 270, 230, "dbx", "Coding-agent config", ["models · MCP · skills", "tracing · headers", "Beta · REST"])
    box(2060, 230, 270, 230, "dbx", "Unity Catalog", ["UC skills · connections", "eval datasets", "grants · lineage"])

    panel(1210, 510, 1140, 330, "Telemetry · evaluation · observability", fill="#FFFFFF", size=17)
    box(1230, 550, 260, 130, "dbx", "Trace ingest App", ["OTLP · user OAuth", "identity stamp · redaction"])
    box(1510, 550, 260, 130, "dbx", "MLflow experiments", ["UC trace storage"])
    box(1790, 550, 540, 130, "dbx", "system.ai_gateway.usage", ["sessions · subagents · agent + version · status", "billing · audit"])
    box(1230, 700, 540, 120, "dbx", "MLflow evals", ["L1 routing · L2 task suites", "L3 session judges · L4 judge alignment"])
    box(1790, 700, 540, 120, "dbx", "Observability & debugging", ["SLIs/SLOs · dashboards · alerts · probes", "drift · heartbeat · Genie 'debug a session'"])

    panel(1210, 880, 1140, 240, "Optional modules — point at existing, or create  (registered as MCP services / tools)", fill="#FFFFFF", size=17)
    chips = [
        ("Lakebase", "agent state / memory"),
        ("AI Search MCP", "code + doc retrieval"),
        ("Custom MCP on Apps", "UC connection + grants"),
        ("UC functions · Genie", "governed tools"),
        ("Agent Bricks", "agents + managed memory"),
        ("Omnigent + Sandbox", "hosted sessions (AWS/Azure)"),
        ("VibeScaler", "SME judge workshops"),
        ("ail (optional)", "improvement loop"),
    ]
    cw, ch, gap = 266, 80, 12
    for i, (t, s) in enumerate(chips):
        r, c = divmod(i, 4)
        box(1230 + c * (cw + gap), 925 + r * (ch + gap), cw, ch, "chip", t, [s], size=15)

    # Bottom band
    panel(30, 1170, 2340, 210, "Cross-cutting controls", fill="#F7F9FA", stroke="#BDCDD3")
    band = [
        ("Identity", ["IdP-synced groups: developers, pilot, admins, skill authors", "SPs: provisioning (MDM) · CI (OIDC) · probe · bots", "per-user OAuth after handoff · SCIM offboarding"]),
        ("Security & supply chain", ["pinned harness versions · auto-update off", "MCP allowlist by URL / command", "egress block on direct vendor APIs", "redaction · retention · data residency"]),
        ("DevOps & change management", ["one owner per resource: DAB · Terraform", "capctl · marketplace workflow · MDM", "PR plan → approvals → staged promotion", "rollback = re-apply previous revision"]),
        ("Rollout levers (cohorts)", ["models → group grants on model services", "harness + kit files → MDM cohorts", "plugins → beta / stable channels", "config → staging → prod workspace"]),
    ]
    bw = 563
    for i, (t, ls) in enumerate(band):
        box(50 + i * (bw + 12), 1212, bw, 150, "band", t, ls, size=15)

    # Arrows (solid = deploy / request path, dashed = pull / feedback loop)
    arrow([(390, 250), (450, 250)], "PR", (420, 240))
    arrow([(600, 390), (600, 430)])
    arrow([(600, 580), (600, 620)], "render", (640, 607), anchor="start")
    arrow([(600, 190), (600, 108), (1500, 108), (1500, 140)], "terraform · databricks bundle deploy", (1050, 100))
    arrow([(750, 505), (790, 505), (790, 124), (1905, 124), (1905, 230)], "capctl apply gateway config (published)", (1640, 118))
    arrow([(750, 700), (830, 700)], "install", (790, 690))
    for y in (275, 475, 640):
        line([(1130, y), (1162, y)])
    line([(1162, 275), (1162, 640)])
    arrow([(1162, 300), (1230, 300)], "models · MCP · skills", (1196, 288))
    arrow([(1130, 710), (1178, 710), (1178, 615), (1230, 615)], "client spans", (1205, 700), anchor="start")
    arrow([(1490, 615), (1510, 615)])
    arrow([(1700, 460), (1700, 500), (2060, 500), (2060, 550)])
    arrow([(1640, 680), (1640, 700)])
    arrow([(2060, 680), (2060, 700)])
    arrow([(1770, 760), (1790, 760)])
    line([(1500, 820), (1500, 860)], dashed=True)
    arrow([(2060, 820), (2060, 860), (410, 860), (410, 330), (450, 330)], "eval gate · promotion report · alerts · rollback · kill switch", (800, 853), dashed=True)
    arrow([(1220, 1000), (1200, 1000), (1200, 430), (1230, 430)], dashed=True)

    # Legend
    out.append(f'<path d="M 40 1412 L 110 1412" stroke="{MUTED}" stroke-width="2.4" marker-end="url(#arrow)"/>')
    out.append(f'<text x="122" y="1418" font-size="16" fill="{INK}">deploy / request path</text>')
    out.append(f'<path d="M 330 1412 L 400 1412" stroke="{MUTED}" stroke-width="2.4" stroke-dasharray="9 7" marker-end="url(#arrow)"/>')
    out.append(f'<text x="412" y="1418" font-size="16" fill="{INK}">feedback loop / registration</text>')
    out.append(
        f'<text x="2370" y="1418" text-anchor="end" font-size="15" fill="{MUTED}">'
        "Isaac practices mapped: usage limits → budgets · plugin marketplace → marketplace/ · kill switch · bots → SPs · isaac rage → debug-bundle</text>"
    )

    defs = (
        '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse">'
        f'<path d="M 0 0 L 10 5 L 0 10 z" fill="{MUTED}"/></marker></defs>'
    )
    body = "\n".join(out)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}" '
        f'font-family="Helvetica, Arial, sans-serif">\n{defs}\n{body}\n</svg>\n'
    )


def find_chrome(explicit: str | None) -> str | None:
    if explicit:
        return explicit
    for name in ("chrome-headless-shell", "google-chrome", "chromium"):
        if shutil.which(name):
            return shutil.which(name)
    cache = Path.home() / ".cache" / "puppeteer" / "chrome-headless-shell"
    hits = sorted(cache.glob("*/*/chrome-headless-shell")) if cache.exists() else []
    return str(hits[-1]) if hits else None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--chrome")
    args = ap.parse_args()
    DOCS.mkdir(exist_ok=True)
    svg = DOCS / "architecture.svg"
    svg.write_text(build(), encoding="utf-8")
    chrome = find_chrome(args.chrome)
    if not chrome:
        print(f"wrote {svg}; no headless Chrome found, skipping PNG", file=sys.stderr)
        return 0
    png = DOCS / "architecture.png"
    subprocess.run(
        [chrome, "--headless", "--disable-gpu", "--hide-scrollbars", f"--window-size={W},{H}",
         "--force-device-scale-factor=2", f"--screenshot={png}", svg.as_uri()],
        check=True, capture_output=True, env={**os.environ},
    )
    print(f"wrote {svg} and {png}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
