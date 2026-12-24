"""Capability providers.

Local model runtimes are registered by descriptor and share
:class:`DescriptorProvider`. A capability that does not fit the descriptor
shape implements :class:`CapabilityProvider` directly.
"""

from .base import CapabilityProvider, ProviderReport
from .descriptor import DescriptorProvider


__all__ = [
    "CapabilityProvider",
    "DescriptorProvider",
    "ProviderReport",
]
