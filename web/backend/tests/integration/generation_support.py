"""Explicit admission for standalone synthetic generation tests without a deployment."""
from dataclasses import dataclass


@dataclass(frozen=True)
class SyntheticAdmission:
    ready: bool = True

    def admission(self):
        return 'synthetic-only' if self.ready else None
