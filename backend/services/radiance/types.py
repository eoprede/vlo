"""Immutable contracts for Radiance model capability manifests."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Final


class _Unset:
    """Distinguish an absent default from an explicit JSON ``null``."""

    __slots__ = ()

    def __repr__(self) -> str:
        return "UNSET"


UNSET: Final = _Unset()


@dataclass(frozen=True)
class RadianceParameterDefinition:
    """UI and request metadata for one model-supported parameter."""

    name: str
    data_type: str
    api_field: str | None = None
    required: bool = False
    default: object = UNSET
    minimum: int | float | None = None
    maximum: int | float | None = None
    choices: tuple[object, ...] = ()
    advanced: bool = False
    depends_on: tuple[str, ...] = ()
    nullable: bool = False

    def __post_init__(self) -> None:
        # A parameter's API field normally has the same name. Keeping the
        # optional constructor argument makes small hand-built manifests easy
        # to write without losing that default during normalization.
        if self.api_field is None:
            object.__setattr__(self, "api_field", self.name)

    @property
    def type(self) -> str:
        """Alias for consumers that use the Radiance payload's ``type`` key."""

        return self.data_type

    @property
    def request_field(self) -> str | None:
        """Alias for the field used when constructing a request."""

        return self.api_field

    @property
    def dependencies(self) -> tuple[str, ...]:
        """Alias for the parameter dependencies."""

        return self.depends_on


@dataclass(frozen=True)
class RadianceCapabilityManifest:
    """A versioned, model-bound description of Radiance capabilities."""

    model: str
    schema_version: int = 1
    parameters: tuple[RadianceParameterDefinition, ...] = ()
    capabilities: Mapping[str, bool] = field(default_factory=dict)
    model_revision: str | None = None
    server_version: str | None = None


__all__ = [
    "UNSET",
    "RadianceCapabilityManifest",
    "RadianceParameterDefinition",
]
