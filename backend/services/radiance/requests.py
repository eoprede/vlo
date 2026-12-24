"""Request, media, and response contracts for the Radiance adapter."""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field, replace
from math import isfinite
from pathlib import Path
from types import MappingProxyType

from .capabilities import validate_capability_manifest
from .types import UNSET, RadianceCapabilityManifest, RadianceParameterDefinition

_MEDIA_KINDS = frozenset({"reference", "keyframe", "song_guide", "edit_image", "mask"})
_OPERATIONS = frozenset({"image", "edit", "video"})
_STRING_TYPES = frozenset({"string", "size", "aspect_ratio", "sampler", "schedule"})
_MEDIA_TYPES = frozenset({"image", "video", "audio", "lora", "mask", "reference"})


def _choice_equal(value: object, choice: object) -> bool:
    # Python considers ``False == 0``; JSON schema choices do not.
    if isinstance(value, bool) or isinstance(choice, bool):
        return type(value) is type(choice) and value == choice
    return value == choice


@dataclass(frozen=True)
class RadianceAssetReference:
    """A VLO asset ID and the semantics of its requested input."""

    asset_id: str
    kind: str = "reference"
    position: str | None = None
    options: Mapping[str, bool] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not isinstance(self.asset_id, str) or not self.asset_id.strip():
            raise ValueError("asset ID must be a non-empty string")
        if self.kind not in _MEDIA_KINDS:
            raise ValueError(f"unsupported Radiance media kind: {self.kind!r}")
        if self.position is not None:
            if self.kind != "keyframe" or self.position not in {"first", "last"}:
                raise ValueError("only first/last keyframes may have a position")
        if not isinstance(self.options, Mapping):
            raise TypeError("reference options must be a mapping")
        for key, value in self.options.items():
            if not isinstance(key, str) or not key or not isinstance(value, bool):
                raise ValueError("reference option names and values must be strings and booleans")
        object.__setattr__(self, "options", MappingProxyType(dict(self.options)))

    @property
    def media_kind(self) -> str:
        return self.kind


@dataclass(frozen=True)
class ResolvedRadianceMedia:
    """A validated backend asset path ready for multipart transport."""

    asset_id: str
    kind: str
    path: Path
    media_type: str
    filename: str | None = None
    position: str | None = None
    options: Mapping[str, bool] = field(default_factory=dict)

    def __post_init__(self) -> None:
        # Reuse the reference contract so an unresolved ID cannot acquire a
        # different kind while being resolved.
        RadianceAssetReference(self.asset_id, self.kind, self.position, self.options)
        if not isinstance(self.path, Path):
            object.__setattr__(self, "path", Path(self.path))
        if not isinstance(self.media_type, str) or not self.media_type.strip():
            raise ValueError("resolved media type must be a non-empty string")
        if self.filename is None:
            object.__setattr__(self, "filename", self.path.name)
        elif not isinstance(self.filename, str) or not self.filename.strip():
            raise ValueError("resolved media filename must be a non-empty string")

    @property
    def reference(self) -> RadianceAssetReference:
        return RadianceAssetReference(self.asset_id, self.kind, self.position, self.options)


@dataclass(frozen=True)
class RadianceGenerationRequest:
    """Provider-neutral input for one image, edit, or video request."""

    model: str
    prompt: str
    parameters: Mapping[str, object] = field(default_factory=dict)
    references: tuple[RadianceAssetReference, ...] = ()
    resolved_media: tuple[ResolvedRadianceMedia, ...] = ()
    operation: str = "image"

    def __post_init__(self) -> None:
        if not isinstance(self.model, str) or not self.model.strip():
            raise ValueError("generation model must be a non-empty string")
        if not isinstance(self.prompt, str):
            raise TypeError("generation prompt must be a string")
        if not isinstance(self.parameters, Mapping):
            raise TypeError("generation parameters must be a mapping")
        object.__setattr__(self, "parameters", MappingProxyType(dict(self.parameters)))

        references = tuple(self.references)
        if not all(isinstance(item, RadianceAssetReference) for item in references):
            raise TypeError("references must contain RadianceAssetReference values")
        object.__setattr__(self, "references", references)
        media = tuple(self.resolved_media)
        if not all(isinstance(item, ResolvedRadianceMedia) for item in media):
            raise TypeError("resolved_media must contain ResolvedRadianceMedia values")
        object.__setattr__(self, "resolved_media", media)

        operation = self.operation.strip().lower().replace("-", "_")
        if operation in {"image_edit", "edit_image"}:
            operation = "edit"
        if operation not in _OPERATIONS:
            raise ValueError(f"unsupported generation operation: {self.operation!r}")
        object.__setattr__(self, "operation", operation)

    @property
    def media(self) -> tuple[ResolvedRadianceMedia, ...]:
        return self.resolved_media

    def with_resolved_media(
        self, media: Iterable[ResolvedRadianceMedia]
    ) -> RadianceGenerationRequest:
        return replace(self, resolved_media=tuple(media))


@dataclass(frozen=True)
class RadianceImageEvent:
    """One normalized image SSE event, retaining its complete payload."""

    event: str
    data: Mapping[str, object] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not isinstance(self.event, str) or not self.event.strip():
            raise ValueError("image event name must be a non-empty string")
        if not isinstance(self.data, Mapping):
            raise TypeError("image event data must be a mapping")
        object.__setattr__(self, "data", MappingProxyType(dict(self.data)))

    @property
    def type(self) -> str:
        return self.event

    @property
    def payload(self) -> Mapping[str, object]:
        return self.data


@dataclass(frozen=True)
class RadianceVideoJob:
    """Normalized asynchronous video job state."""

    id: str
    status: str
    progress: float = 0.0
    raw: Mapping[str, object] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not isinstance(self.id, str) or not self.id.strip():
            raise ValueError("video job ID must be a non-empty string")
        if not isinstance(self.status, str) or not self.status.strip():
            raise ValueError("video job status must be a non-empty string")
        if isinstance(self.progress, bool) or not isinstance(self.progress, (int, float)):
            raise TypeError("video job progress must be numeric")
        if not isfinite(self.progress):
            raise ValueError("video job progress must be finite")
        object.__setattr__(self, "progress", float(self.progress))
        if not isinstance(self.raw, Mapping):
            raise TypeError("video job raw payload must be a mapping")
        object.__setattr__(self, "raw", MappingProxyType(dict(self.raw)))

    @property
    def job_id(self) -> str:
        return self.id

    @classmethod
    def from_mapping(cls, raw: Mapping[str, object]) -> RadianceVideoJob:
        if not isinstance(raw, Mapping):
            raise TypeError("video job payload must be a mapping")
        nested = raw.get("job")
        source = nested if isinstance(nested, Mapping) else raw
        job_id = source.get("id", source.get("job_id"))
        if not isinstance(job_id, str) or not job_id.strip():
            raise ValueError("video job payload is missing an ID")
        status = source.get("status", source.get("state", "unknown"))
        if not isinstance(status, str) or not status.strip():
            raise ValueError("video job payload has an invalid status")
        raw_progress = source.get("progress", source.get("percent", 0.0))
        if raw_progress is None:
            raw_progress = 0.0
        if isinstance(raw_progress, bool):
            raise TypeError("video job progress must be numeric")
        try:
            progress = float(raw_progress)  # type: ignore[arg-type]
        except (TypeError, ValueError) as exc:
            raise ValueError("video job progress must be numeric") from exc
        if "percent" in source and "progress" not in source:
            progress /= 100.0
        if not isfinite(progress):
            raise ValueError("video job progress must be finite")
        return cls(job_id, status, progress, raw)


def _validate_value(parameter: RadianceParameterDefinition, value: object) -> None:
    label = f"parameter {parameter.name!r}"
    if value is None:
        if not parameter.nullable:
            raise ValueError(f"{label} is not nullable")
        return

    data_type = parameter.data_type
    valid = True
    if data_type in _STRING_TYPES:
        valid = isinstance(value, str)
    elif data_type == "integer":
        valid = type(value) is int
    elif data_type == "number":
        valid = type(value) in (int, float) and isfinite(value)
    elif data_type == "boolean":
        valid = type(value) is bool
    elif data_type == "array":
        valid = isinstance(value, (list, tuple))
    elif data_type == "object":
        valid = isinstance(value, Mapping)
    elif data_type in _MEDIA_TYPES:
        valid = isinstance(value, (ResolvedRadianceMedia, Path, str, bytes))
    elif data_type == "enum":
        valid = True
    if not valid:
        raise ValueError(f"{label} does not match {data_type}")

    if data_type in {"integer", "number"}:
        if parameter.minimum is not None and value < parameter.minimum:
            raise ValueError(f"{label} is below its minimum")
        if parameter.maximum is not None and value > parameter.maximum:
            raise ValueError(f"{label} exceeds its maximum")

    if parameter.choices and not any(
        _choice_equal(value, choice) for choice in parameter.choices
    ):
        raise ValueError(f"{label} is not an allowed choice")


def _reference_family(item: ResolvedRadianceMedia) -> str:
    media_type = item.media_type.lower()
    if media_type.startswith("video/"):
        return "video"
    if media_type.startswith("audio/"):
        return "audio"
    return "image"


def _media_field(operation: str, item: ResolvedRadianceMedia, indexes: dict[str, int]) -> str:
    kind = item.kind
    if operation == "video":
        if kind == "reference":
            family = _reference_family(item)
            index = indexes.get(family, 0) + 1
            indexes[family] = index
            return f"ref_{family}_{index}"
        if kind == "keyframe":
            return "last_frame" if item.position == "last" else "first_frame"
        if kind == "song_guide":
            return "guide_audio"
        if kind == "edit_image":
            return "input_reference"
        return "mask"

    if kind in {"reference", "edit_image"}:
        # Radiance's image-edit endpoint accepts repeated `image` file parts.
        return "image"
    if kind == "song_guide":
        return "guide_audio"
    return kind


def _video_task(media: tuple[ResolvedRadianceMedia, ...]) -> str | None:
    if any(item.kind == "mask" for item in media):
        raise ValueError("mask media is only supported for image edits")
    references = [item for item in media if item.kind == "reference"]
    edit_images = [item for item in media if item.kind == "edit_image"]
    keyframes = [item for item in media if item.kind == "keyframe"]
    guides = [item for item in media if item.kind == "song_guide"]
    if references and (edit_images or keyframes):
        raise ValueError("reference media and keyframes/input references are mutually exclusive")
    if len(edit_images) > 1:
        raise ValueError("a video request accepts at most one input reference")
    if len(guides) > 1:
        raise ValueError("a video request accepts at most one guide_audio part")

    positions = [item.position or "first" for item in keyframes]
    if len(set(positions)) != len(positions):
        raise ValueError("a video request accepts at most one first_frame and last_frame")
    if references:
        return "ref2va"
    if edit_images:
        return "i2va"
    if keyframes:
        if set(positions) == {"first", "last"}:
            return "fl2va"
        return "i2va" if positions == ["first"] else "l2va"
    return None


def _build_payload(
    request: RadianceGenerationRequest,
    manifest: RadianceCapabilityManifest,
    media: Iterable[ResolvedRadianceMedia] | None,
    operation: str,
    stream_default: bool | None = None,
) -> dict[str, object]:
    validate_capability_manifest(manifest)
    if manifest.model != request.model:
        raise ValueError("capability manifest model does not match the request model")

    media_items = tuple(request.resolved_media if media is None else media)
    if not all(isinstance(item, ResolvedRadianceMedia) for item in media_items):
        raise TypeError("media must contain ResolvedRadianceMedia values")
    if request.references and not media_items:
        raise ValueError("asset references require resolved media")
    if request.references and len(request.references) != len(media_items):
        raise ValueError("resolved media must match the requested references")
    if request.references:
        for reference, resolved in zip(request.references, media_items):
            if (
                reference.asset_id != resolved.asset_id
                or reference.kind != resolved.kind
                or reference.position != resolved.position
            ):
                raise ValueError("resolved media does not match the requested references")

    definitions = {parameter.name: parameter for parameter in manifest.parameters}
    parameters = dict(request.parameters)
    if (
        stream_default is not None
        and "stream" in definitions
        and "stream" not in parameters
    ):
        # Streaming is a transport option, but it still belongs to the
        # capability schema so aliases and explicit UNSET values are honored.
        parameters["stream"] = stream_default
    payload: dict[str, object] = {}
    supplied: set[str] = set()
    for name, value in parameters.items():
        if value is UNSET:
            continue
        parameter = definitions.get(name)
        if parameter is None:
            raise ValueError(f"unknown parameter {name!r}")
        _validate_value(parameter, value)
        payload[parameter.api_field] = value
        supplied.add(name)

    # Model and prompt are core request fields even when a minimal manifest
    # does not declare them; declared manifests still control their wire names.
    for name, value in (("model", request.model), ("prompt", request.prompt)):
        parameter = definitions.get(name)
        if parameter is not None:
            _validate_value(parameter, value)
            field_name = parameter.api_field
        else:
            field_name = name
        if field_name in payload and payload[field_name] != value:
            raise ValueError(f"request field {field_name!r} is defined more than once")
        payload[field_name] = value
        supplied.add(name)

    continuation_parameter = definitions.get("continuation_id")
    continuation_field = (
        continuation_parameter.api_field
        if continuation_parameter is not None
        else "continuation_id"
    )
    # Null/empty continuation_id means "no continuation", matching the
    # parameter's optional nullable contract.
    continuation_supplied = "continuation_id" in supplied and payload.get(
        continuation_field
    ) not in (None, "")
    if continuation_supplied:
        if operation != "video":
            raise ValueError("continuation_id is only supported for video requests")
        if any(
            item.kind == "keyframe" and item.position != "last"
            for item in media_items
        ):
            raise ValueError(
                "continuation_id cannot be combined with a first_frame keyframe"
            )

    video_task = _video_task(media_items) if operation == "video" else None
    if video_task is not None:
        task_parameter = definitions.get("task")
        task_field = task_parameter.api_field if task_parameter is not None else "task"
        if task_field in payload and payload[task_field] != video_task:
            raise ValueError(f"request task does not match its media: expected {video_task!r}")
        payload[task_field] = video_task
        supplied.add("task")

    indexes: dict[str, int] = {}
    media_fields: list[tuple[str, ResolvedRadianceMedia]] = []
    for item in media_items:
        field_name = _media_field(operation, item, indexes)
        media_fields.append((field_name, item))
        for parameter in manifest.parameters:
            api_field = parameter.api_field
            if api_field == field_name or (
                field_name.startswith(f"{api_field}_")
                and field_name[len(api_field) + 1 :].isdigit()
            ):
                supplied.add(parameter.name)

    for parameter in manifest.parameters:
        if not parameter.required or parameter.default is not UNSET or parameter.name in supplied:
            continue
        raise ValueError(f"required parameter {parameter.name!r} is unset")

    for name in supplied:
        parameter = definitions.get(name)
        if parameter is None:
            continue
        for dependency in parameter.depends_on:
            dependency_definition = definitions[dependency]
            if dependency not in supplied and dependency_definition.default is UNSET:
                raise ValueError(f"parameter {name!r} requires {dependency!r}")

    for field_name, item in media_fields:
        if field_name not in payload:
            payload[field_name] = item
            continue
        existing = payload[field_name]
        if isinstance(existing, ResolvedRadianceMedia):
            payload[field_name] = [existing, item]
        elif isinstance(existing, list) and all(
            isinstance(entry, ResolvedRadianceMedia) for entry in existing
        ):
            existing.append(item)
        else:
            raise ValueError(f"media field {field_name!r} conflicts with a parameter")
    return payload


def build_image_request(
    request: RadianceGenerationRequest,
    manifest: RadianceCapabilityManifest,
    media: Iterable[ResolvedRadianceMedia] | None = None,
) -> dict[str, object]:
    """Build a schema-validated payload for image generation or editing."""

    operation = (
        "edit"
        if request.operation == "edit"
        or request.references
        or request.resolved_media
        or media is not None
        else "image"
    )
    return _build_payload(request, manifest, media, operation, stream_default=True)


def build_video_request(
    request: RadianceGenerationRequest,
    manifest: RadianceCapabilityManifest,
    media: Iterable[ResolvedRadianceMedia] | None = None,
) -> dict[str, object]:
    """Build a schema-validated payload with ordered multipart media fields."""

    return _build_payload(request, manifest, media, "video")


__all__ = [
    "RadianceAssetReference",
    "RadianceGenerationRequest",
    "RadianceImageEvent",
    "RadianceVideoJob",
    "ResolvedRadianceMedia",
    "build_image_request",
    "build_video_request",
]
