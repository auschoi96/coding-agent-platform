"""Allow running the offline suite directly from a checkout."""

import sys
from pathlib import Path

import pytest

src = str(Path(__file__).resolve().parents[2] / "clients" / "harnessops" / "src")
if src not in sys.path:
    sys.path.insert(0, src)


@pytest.fixture
def codex_reader_plan():
    """Public Studio plan. Only the pair digest binds the private query policy."""
    def build(pair):
        return {
            "job_key": "cap_harbor_codex", "current_model": "openai/kit.cap_gateway.coding_astra",
            "reasoning_effort": "high", "attempts": 2, "n_concurrent": 2, "shipped_components": "none",
            "arms": [{"name": "modeled-data", "reader_pair": pair, "mcp_servers": "system.ai.genie_one_mcp",
                      "mcp_tools": "ontology_get_asset_info,ontology_list_domains,ontology_search"}],
        }

    return build
