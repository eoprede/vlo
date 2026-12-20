"""Admission locality for native model work.

Radiance owns remote model execution. VLO's own SAM, audio, and extension
workloads still use the shared local-GPU coordinator, so the resource key is
kept independent of any provider-specific connection settings.
"""

from __future__ import annotations

from services.model_work.ledger import LOCAL_GPU_RESOURCE


def local_resource_key() -> str:
    """The admission resource used by native local workloads."""
    return LOCAL_GPU_RESOURCE
