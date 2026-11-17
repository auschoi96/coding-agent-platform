"""Price plans."""
from dataclasses import dataclass, field


@dataclass
class Plan:
    name: str
    flat_cents: int = 0
    tiers: list = field(default_factory=list)
