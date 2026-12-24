"""Normalization and validation of Radiance capability manifests.

Radiance responses are mappings rather than VLO objects.  This module is the
boundary that turns those mappings into immutable, model-bound contracts so
later request construction never has to interpret provider-specific metadata.
"""

from __future__ import annotations

from collections.abc import Mapping
from math import isfinite
from threading import RLock

from .types import UNSET, RadianceCapabilityManifest, RadianceParameterDefinition

SUPPORTED_SCHEMA_VERSION = 1

_PARAMETER_KEYS = ("parameters", "parameter_definitions", "parameterDefinitions")
_CAPABILITY_KEYS = ("capabilities-cache", "capabilities_cache", "capabilities")
_SCHEMA_KEYS = ("schema_version", "schemaVersion")
_RESERVED_KEYS = frozenset(
    {
        *_PARAMETER_KEYS,
        *_CAPABILITY_KEYS,
        *_SCHEMA_KEYS,
        "model",
        "version",
    }
)
_MISSING = object()

_TYPE_ALIASES = {
    "str": "string",
    "string": "string",
    "text": "string",
    "prompt": "string",
    "int": "integer",
    "integer": "integer",
    "float": "number",
    "double": "number",
    "number": "number",
    "bool": "boolean",
    "boolean": "boolean",
    "enum": "enum",
    "choice": "enum",
    "list": "array",
    "array": "array",
    "dict": "object",
    "object": "object",
    "image": "image",
    "video": "video",
    "audio": "audio",
    "lora": "lora",
    "mask": "mask",
    "reference": "reference",
    "size": "size",
    "aspect_ratio": "aspect_ratio",
    "sampler": "sampler",
    "schedule": "schedule",
}
_SUPPORTED_TYPES = frozenset(_TYPE_ALIASES.values())
_STRING_TYPES = frozenset(
    {"string", "size", "aspect_ratio", "sampler", "schedule"}
)
_NUMERIC_TYPES = frozenset({"integer", "number"})
# Media parameters may carry a count cap (e.g. max reference images) in
# `maximum` even though their values are media, not numbers.
_COUNTABLE_TYPES = frozenset({"image", "video", "audio", "mask", "reference"})


def _get(
    mapping: Mapping[str, object], *keys: str, default: object = _MISSING
) -> object:
    for key in keys:
        if key in mapping:
            return mapping[key]
    return default


def _collect_sources(raw: Mapping[str, object]) -> list[Mapping[str, object]]:
    """Return nested capability payloads before their containing payload."""

    sources: list[Mapping[str, object]] = []
    seen: set[int] = set()

    def visit(source: Mapping[str, object]) -> None:
        identity = id(source)
        if identity in seen:
            return
        seen.add(identity)
        for key in _CAPABILITY_KEYS:
            nested = source.get(key)
            if isinstance(nested, Mapping):
                visit(nested)
        sources.append(source)

    visit(raw)
    return sources


def _looks_like_parameter_mapping(
    source: Mapping[str, object],
) -> bool:
    if not source or any(key in _RESERVED_KEYS for key in source):
        return False
    return all(isinstance(value, Mapping) for value in source.values())


def _find_parameter_container(
    sources: list[Mapping[str, object]],
) -> tuple[Mapping[str, object], object]:
    for source in sources:
        for key in _PARAMETER_KEYS:
            if key in source:
                return source, source[key]
        for key in _CAPABILITY_KEYS:
            value = source.get(key)
            if (
                isinstance(value, (list, tuple))
                and value
                and all(isinstance(item, Mapping) for item in value)
            ):
                return source, value
    for source in sources:
        if _looks_like_parameter_mapping(source):
            return source, source
    raise ValueError("capability manifest is missing parameters")


def _extract_capabilities(
    sources: list[Mapping[str, object]],
) -> dict[str, bool]:
    flags: dict[str, bool] = {}
    for source in sources:
        for key in _CAPABILITY_KEYS:
            value = source.get(key)
            if isinstance(value, Mapping):
                for name, enabled in value.items():
                    if not isinstance(name, str) or not name.strip():
                        raise ValueError("capability flag names must be non-empty strings")
                    if name in _PARAMETER_KEYS or name in _SCHEMA_KEYS:
                        continue
                    # Nested mappings hold parameter definitions or provider
                    # limits, not boolean feature flags.
                    if isinstance(enabled, Mapping):
                        continue
                    if isinstance(enabled, bool):
                        flags.setdefault(name, enabled)
            elif isinstance(value, (list, tuple)):
                if all(isinstance(item, Mapping) for item in value):
                    continue
                # Recommended steps and similar provider limits are numeric
                # lists, not capability flag lists.
                if not all(isinstance(item, str) for item in value):
                    continue
                for name in value:
                    if not name.strip():
                        raise ValueError(
                            "capability flag names must be non-empty strings"
                        )
                    flags.setdefault(name, True)
        for name, enabled in source.items():
            if isinstance(enabled, bool) and name not in _RESERVED_KEYS:
                flags.setdefault(name, enabled)
    return flags


def _schema_version(sources: list[Mapping[str, object]]) -> int:
    value: object = _MISSING
    for source in sources:
        value = _get(source, *_SCHEMA_KEYS)
        if value is not _MISSING:
            break
    if value is _MISSING:
        return SUPPORTED_SCHEMA_VERSION
    if type(value) is not int or value != SUPPORTED_SCHEMA_VERSION:
        raise ValueError(f"unsupported schema version: {value!r}")
    return value


def _boolean(value: object, label: str) -> bool:
    if type(value) is not bool:
        raise ValueError(f"{label} must be a boolean")
    return value


def _normalize_advanced(definition: Mapping[str, object], name: str) -> bool:
    value = _get(definition, "advanced", "is_advanced", "isAdvanced")
    if value is not _MISSING:
        return _boolean(value, f"parameter {name!r} advanced metadata")
    placement = _get(definition, "placement", "section", default="basic")
    if not isinstance(placement, str):
        raise ValueError(f"parameter {name!r} placement must be a string")
    normalized = placement.strip().lower()
    if normalized in {"advanced", "advanced_settings"}:
        return True
    if normalized in {"basic", "essential", "default"}:
        return False
    raise ValueError(f"parameter {name!r} has unknown placement {placement!r}")


def _normalize_choices(definition: Mapping[str, object], name: str) -> tuple[object, ...]:
    value = _get(definition, "choices", "enum", "values")
    if value is _MISSING:
        return ()
    if not isinstance(value, (list, tuple)):
        raise ValueError(f"parameter {name!r} choices must be a list")
    return tuple(value)


def _normalize_dependencies(
    definition: Mapping[str, object], name: str
) -> tuple[str, ...]:
    value = _get(definition, "depends_on", "dependsOn", "dependencies")
    if value is _MISSING:
        return ()
    if isinstance(value, str):
        return (value,)
    if not isinstance(value, (list, tuple)):
        raise ValueError(f"parameter {name!r} dependencies must be a list")
    return tuple(value)


def _normalize_parameter(
    name: str, definition: Mapping[str, object]
) -> RadianceParameterDefinition:
    raw_type = _get(definition, "type", "data_type", "dataType", "kind")
    if not isinstance(raw_type, str) or not raw_type.strip():
        raise ValueError(f"parameter {name!r} is missing a data type")
    normalized_type = raw_type.strip().lower().replace("-", "_")
    data_type = _TYPE_ALIASES.get(normalized_type)
    if data_type is None:
        raise ValueError(f"parameter {name!r} has unsupported type {raw_type!r}")

    api_field = _get(
        definition, "api_field", "apiField", "request_field", "requestField", "field"
    )
    if api_field is _MISSING or api_field is None:
        api_field = name
    if not isinstance(api_field, str) or not api_field.strip():
        raise ValueError(f"parameter {name!r} has an invalid API field")

    required = _boolean(
        _get(definition, "required", default=False),
        f"parameter {name!r} required metadata",
    )
    nullable = _boolean(
        _get(definition, "nullable", "allow_null", "allowNull", default=False),
        f"parameter {name!r} nullable metadata",
    )
    default = _get(definition, "default", "defaultValue")
    if default is _MISSING:
        default = UNSET

    minimum = _get(definition, "minimum", "min", "min_value", "minValue")
    maximum = _get(definition, "maximum", "max", "max_value", "maxValue")
    if minimum is _MISSING:
        minimum = None
    if maximum is _MISSING:
        maximum = None

    return RadianceParameterDefinition(
        name=name,
        data_type=data_type,
        api_field=api_field,
        required=required,
        default=default,
        minimum=minimum,
        maximum=maximum,
        choices=_normalize_choices(definition, name),
        advanced=_normalize_advanced(definition, name),
        depends_on=_normalize_dependencies(definition, name),
        nullable=nullable,
    )


def _parameter_entries(value: object) -> list[tuple[str, Mapping[str, object]]]:
    entries: list[tuple[str, Mapping[str, object]]] = []
    if isinstance(value, Mapping):
        for name, definition in value.items():
            if not isinstance(name, str) or not name.strip():
                raise ValueError("parameter mapping keys must be non-empty strings")
            if not isinstance(definition, Mapping):
                raise ValueError(f"parameter {name!r} metadata must be a mapping")
            explicit_name = _get(definition, "name")
            if explicit_name is not _MISSING and explicit_name != name:
                raise ValueError(f"parameter {name!r} has a conflicting name")
            entries.append((name, definition))
        return entries
    if isinstance(value, (list, tuple)):
        for item in value:
            if not isinstance(item, Mapping):
                raise ValueError("parameter list entries must be mappings")
            name = _get(item, "name", "id", "key", "parameter")
            if not isinstance(name, str) or not name.strip():
                raise ValueError("parameter list entries require a non-empty name")
            entries.append((name, item))
        return entries
    raise ValueError("capability parameters must be a mapping or a list")


def _has_capability_payload(sources: list[Mapping[str, object]]) -> bool:
    return any(
        isinstance(source.get(key), Mapping)
        for source in sources
        for key in _CAPABILITY_KEYS
    )


def _capability_values(sources: list[Mapping[str, object]]) -> dict[str, object]:
    values: dict[str, object] = {}
    for source in sources:
        for key in _CAPABILITY_KEYS:
            nested = source.get(key)
            if not isinstance(nested, Mapping):
                continue
            for name, value in nested.items():
                values.setdefault(name, value)
    return values


def _normalized_capability_name(name: str) -> str:
    return name.lower().replace("_", "").replace("-", "").replace(" ", "")


def _capability_value(
    values: Mapping[str, object], name: str, default: object = None
) -> object:
    normalized = _normalized_capability_name(name)
    for key, value in values.items():
        if _normalized_capability_name(key) == normalized:
            return value
    return default


def _capability_flag(values: Mapping[str, object], name: str) -> bool:
    return _capability_value(values, name, False) is True


def _capability_number(values: Mapping[str, object], name: str) -> int | float | None:
    value = _capability_value(values, name)
    if type(value) not in (int, float):
        return None
    try:
        return value if isfinite(value) else None
    except (OverflowError, TypeError, ValueError):
        return None


def _capability_choices(values: Mapping[str, object], name: str) -> tuple[object, ...]:
    value = _capability_value(values, name)
    if not isinstance(value, (list, tuple)):
        return ()
    return tuple(value)


def _fallback_parameters(
    sources: list[Mapping[str, object]],
) -> tuple[RadianceParameterDefinition, ...]:
    """Derive the standard request schema from Radiance flags and limits.

    Newer Radiance deployments publish model cards without a parameter
    mapping. The fields below are the API's standard image/video fields; the
    provider's flags and limits determine which ones are exposed.
    """

    values = _capability_values(sources)
    parameters: list[RadianceParameterDefinition] = []
    names: set[str] = set()

    def add(
        name: str,
        data_type: str,
        default: object = _MISSING,
        **metadata: object,
    ) -> None:
        if name in names:
            return
        if default is not _MISSING:
            metadata["default"] = default
        parameters.append(
            RadianceParameterDefinition(name=name, data_type=data_type, **metadata)
        )
        names.add(name)

    image_edit_enabled = _capability_flag(values, "image_edit") or _capability_flag(
        values, "imageEditing"
    )
    image_enabled = _capability_flag(values, "image_generation") or image_edit_enabled
    video_enabled = _capability_flag(values, "video_generation")
    if image_enabled or video_enabled:
        add("prompt", "string", required=True)

    if image_enabled:
        max_batch = _capability_number(values, "image_max_batch")
        if max_batch is not None:
            add("n", "integer", minimum=1, maximum=max_batch)

        default_size = _capability_value(values, "image_default_size", _MISSING)
        size_metadata = (
            {"default": default_size} if isinstance(default_size, str) else {}
        )
        add("size", "size", **size_metadata)
        add("stream", "boolean")
        add("partial_images", "integer", minimum=0, maximum=3)

        step_metadata: dict[str, object] = {"minimum": 1}
        max_steps = _capability_number(values, "image_max_steps")
        if max_steps is not None:
            step_metadata["maximum"] = max_steps
        default_steps = _capability_number(values, "image_default_steps")
        if type(default_steps) is int:
            step_metadata["default"] = default_steps
        add("num_inference_steps", "integer", **step_metadata)
        add("seed", "integer", nullable=True)
        add("negative_prompt", "string")
        guidance_off = _capability_number(values, "image_guidance_off")
        add("guidance_scale", "number", minimum=guidance_off, maximum=30)
        add("output_format", "enum", choices=("png", "jpeg", "webp"))
        backgrounds = ["auto", "opaque"]
        if _capability_flag(values, "image_transparent"):
            backgrounds.insert(1, "transparent")
        add("background", "enum", choices=tuple(backgrounds))

        if image_edit_enabled:
            add("image", "image")
        if _capability_flag(values, "image_edit_mask") or _capability_flag(
            values, "image_mask"
        ):
            add("mask", "mask")
        if _capability_flag(values, "loras"):
            add("loras", "array")
        sampler_choices = _capability_choices(values, "image_samplers")
        if sampler_choices:
            add("sampler", "sampler", choices=sampler_choices)
        scheduler_choices = _capability_choices(values, "image_schedulers")
        if scheduler_choices:
            add("scheduler", "schedule", choices=scheduler_choices)

    if video_enabled:
        fps_num = _capability_number(values, "video_fps_num")
        fps_den = _capability_number(values, "video_fps_den")
        min_frames = _capability_number(values, "video_min_frames")
        max_frames = _capability_number(values, "video_max_frames")
        max_long_frames = _capability_number(values, "video_max_long_frames")
        if max_long_frames is not None and (
            max_frames is None or max_long_frames > max_frames
        ):
            max_frames = max_long_frames
        fps = fps_num / fps_den if fps_num and fps_den else None
        min_seconds = min_frames / fps if min_frames is not None and fps else None
        max_seconds = max_frames / fps if max_frames is not None and fps else None
        add("seconds", "number", minimum=min_seconds, maximum=max_seconds)

        default_size = _capability_value(values, "video_default_size", _MISSING)
        size_metadata = (
            {"default": default_size} if isinstance(default_size, str) else {}
        )
        add("size", "size", **size_metadata)
        step_metadata = {"minimum": 1}
        max_steps = _capability_number(values, "video_max_steps")
        if max_steps is not None:
            step_metadata["maximum"] = max_steps
        default_steps = _capability_number(values, "video_default_steps")
        if type(default_steps) is int:
            step_metadata["default"] = default_steps
        add("num_inference_steps", "integer", **step_metadata)
        add("seed", "integer", nullable=True)

        sampler_choices = _capability_choices(values, "video_samplers")
        if sampler_choices:
            add("sampler", "sampler", choices=sampler_choices)

        max_ref_images = _capability_number(values, "video_max_ref_images") or 0
        max_ref_videos = _capability_number(values, "video_max_ref_videos") or 0
        max_ref_audios = _capability_number(values, "video_max_ref_audios") or 0
        keyframes = _capability_flag(values, "video_keyframes")
        input_reference = _capability_flag(values, "video_image_cond")
        task_choices = ["t2va"]
        if max_ref_images or max_ref_videos or max_ref_audios:
            task_choices.append("ref2va")
        if keyframes or input_reference:
            task_choices.extend(("i2va", "l2va", "fl2va"))
        add("task", "enum", choices=tuple(task_choices))

        if max_ref_images:
            add("ref_image", "reference", maximum=max_ref_images)
        if max_ref_videos:
            add("ref_video", "video", maximum=max_ref_videos)
        if max_ref_audios:
            add("ref_audio", "audio", maximum=max_ref_audios)
        if keyframes:
            add("first_frame", "image")
            add("last_frame", "image")
        if input_reference:
            add("input_reference", "image")
        if _capability_flag(values, "video_guide_audio"):
            add("guide_audio", "audio")
            add("guide_frame", "integer")
        if _capability_flag(values, "video_upscale"):
            add("latent_upscale", "number", minimum=1)
            add("upscale_refine_steps", "integer", minimum=0)
        if _capability_flag(values, "loras"):
            add("loras", "array")
        if _capability_number(values, "video_shift") is not None:
            add("shift", "number")
        if _capability_number(values, "video_audio_shift") is not None:
            add("audio_shift", "number")
        if _capability_flag(values, "video_continuation"):
            max_overlap = _capability_number(
                values, "video_continuation_max_overlap_chunks"
            )
            add("continuation_id", "string", nullable=True)
            add(
                "overlap_chunks",
                "integer",
                minimum=1,
                maximum=3 if max_overlap is None else max_overlap,
                default=2,
                advanced=True,
            )

    if _capability_flag(values, "chat") and _capability_flag(values, "reasoning"):
        efforts = tuple(
            item
            for item in _capability_choices(values, "reasoning_efforts")
            if item is None or isinstance(item, str)
        )
        if efforts:
            add(
                "reasoning_effort",
                "enum",
                choices=efforts,
                nullable=any(item is None for item in efforts),
            )

    return tuple(parameters)


def _model_metadata(sources: list[Mapping[str, object]], keys: tuple[str, ...]) -> str | None:
    for source in sources:
        for key in keys:
            value = source.get(key)
            if isinstance(value, bool):
                continue
            if isinstance(value, (str, int)) and str(value).strip():
                return str(value)
    return None


def normalize_capability_manifest(
    model: str, raw: Mapping[str, object]
) -> RadianceCapabilityManifest:
    """Convert a Radiance capability payload into VLO's versioned contract."""

    if not isinstance(model, str) or not model.strip():
        raise ValueError("capability manifest model must be a non-empty string")
    if not isinstance(raw, Mapping):
        raise TypeError("raw capability manifest must be a mapping")

    sources = _collect_sources(raw)
    try:
        _, raw_parameters = _find_parameter_container(sources)
    except ValueError:
        if not _has_capability_payload(sources):
            raise
        parameters = _fallback_parameters(sources)
    else:
        parameters = tuple(
            _normalize_parameter(name, definition)
            for name, definition in _parameter_entries(raw_parameters)
        )
    manifest = RadianceCapabilityManifest(
        model=model,
        schema_version=_schema_version(sources),
        parameters=parameters,
        capabilities=_extract_capabilities(sources),
        model_revision=_model_metadata(
            sources,
            ("model_revision", "modelRevision", "model_version", "modelVersion", "revision"),
        ),
        server_version=_model_metadata(
            sources, ("server_version", "serverVersion")
        ),
    )
    validate_capability_manifest(manifest)
    return manifest


def _is_finite_number(value: object) -> bool:
    if type(value) not in (int, float):
        return False
    try:
        return isfinite(value)
    except (OverflowError, TypeError, ValueError):
        return False


def _validate_scalar(value: object, data_type: str, label: str) -> None:
    valid = True
    if data_type in _STRING_TYPES:
        valid = isinstance(value, str)
    elif data_type == "integer":
        valid = type(value) is int
    elif data_type == "number":
        valid = _is_finite_number(value)
    elif data_type == "boolean":
        valid = type(value) is bool
    elif data_type == "array":
        valid = isinstance(value, (list, tuple))
    elif data_type == "object":
        valid = isinstance(value, Mapping)
    # Enum values are checked against their declared choices, and media or
    # provider-specific values are intentionally left to the request builder.
    if not valid:
        raise ValueError(f"{label} does not match {data_type}")


def _validate_choices(parameter: RadianceParameterDefinition) -> None:
    choices = parameter.choices
    if not isinstance(choices, (list, tuple)):
        raise ValueError(f"parameter {parameter.name!r} choices must be a sequence")
    if parameter.data_type == "enum" and not choices:
        raise ValueError(f"enum parameter {parameter.name!r} requires choices")
    for index, choice in enumerate(choices):
        if choice is None:
            if not parameter.nullable:
                raise ValueError(
                    f"parameter {parameter.name!r} has a null choice but is not nullable"
                )
        else:
            _validate_scalar(
                choice, parameter.data_type, f"parameter {parameter.name!r} choice"
            )
            if parameter.data_type in _NUMERIC_TYPES:
                if parameter.minimum is not None and choice < parameter.minimum:
                    raise ValueError(
                        f"parameter {parameter.name!r} choice is below its minimum"
                    )
                if parameter.maximum is not None and choice > parameter.maximum:
                    raise ValueError(
                        f"parameter {parameter.name!r} choice exceeds its maximum"
                    )
        if choice in choices[:index]:
            raise ValueError(f"parameter {parameter.name!r} has duplicate choices")


def _validate_parameter(parameter: RadianceParameterDefinition) -> None:
    if not isinstance(parameter.name, str) or not parameter.name.strip():
        raise ValueError("parameter names must be non-empty strings")
    if parameter.data_type not in _SUPPORTED_TYPES:
        raise ValueError(
            f"parameter {parameter.name!r} has unsupported type {parameter.data_type!r}"
        )
    if not isinstance(parameter.api_field, str) or not parameter.api_field.strip():
        raise ValueError(f"parameter {parameter.name!r} has an invalid API field")
    for label, value in (
        ("required", parameter.required),
        ("advanced", parameter.advanced),
        ("nullable", parameter.nullable),
    ):
        _boolean(value, f"parameter {parameter.name!r} {label} metadata")

    minimum = parameter.minimum
    maximum = parameter.maximum
    if (
        parameter.data_type not in _NUMERIC_TYPES
        and parameter.data_type not in _COUNTABLE_TYPES
        and (minimum is not None or maximum is not None)
    ):
        raise ValueError(f"parameter {parameter.name!r} has bounds on a non-numeric type")
    for label, bound in (("minimum", minimum), ("maximum", maximum)):
        if bound is not None and not _is_finite_number(bound):
            raise ValueError(f"parameter {parameter.name!r} has an invalid {label}")
    if minimum is not None and maximum is not None and minimum > maximum:
        raise ValueError(
            f"parameter {parameter.name!r} minimum exceeds its maximum"
        )

    _validate_choices(parameter)
    default = parameter.default
    if default is not UNSET:
        if default is None:
            if not parameter.nullable:
                raise ValueError(
                    f"parameter {parameter.name!r} has a null default but is not nullable"
                )
        else:
            _validate_scalar(
                default, parameter.data_type, f"parameter {parameter.name!r} default"
            )
            if parameter.choices and default not in parameter.choices:
                raise ValueError(
                    f"parameter {parameter.name!r} default is not an allowed choice"
                )
            if parameter.data_type in _NUMERIC_TYPES:
                if minimum is not None and default < minimum:
                    raise ValueError(
                        f"parameter {parameter.name!r} default is below its minimum"
                    )
                if maximum is not None and default > maximum:
                    raise ValueError(
                        f"parameter {parameter.name!r} default exceeds its maximum"
                    )

    if not isinstance(parameter.depends_on, (list, tuple)):
        raise ValueError(f"parameter {parameter.name!r} dependencies must be a sequence")
    for dependency in parameter.depends_on:
        if not isinstance(dependency, str) or not dependency.strip():
            raise ValueError(
                f"parameter {parameter.name!r} has an invalid dependency name"
            )


def _validate_dependencies(
    parameters: tuple[RadianceParameterDefinition, ...],
) -> None:
    by_name = {parameter.name: parameter for parameter in parameters}
    for parameter in parameters:
        for dependency in parameter.depends_on:
            if dependency == parameter.name:
                raise ValueError(f"parameter {parameter.name!r} depends on itself")
            if dependency not in by_name:
                raise ValueError(
                    f"parameter {parameter.name!r} has unknown dependency {dependency!r}"
                )

    visiting: set[str] = set()
    visited: set[str] = set()

    def visit(name: str) -> None:
        if name in visiting:
            raise ValueError("capability parameter dependencies contain a cycle")
        if name in visited:
            return
        visiting.add(name)
        for dependency in by_name[name].depends_on:
            visit(dependency)
        visiting.remove(name)
        visited.add(name)

    for name in by_name:
        visit(name)


def validate_capability_manifest(manifest: RadianceCapabilityManifest) -> None:
    """Raise ``ValueError`` when a manifest cannot safely drive UI controls."""

    if not isinstance(manifest, RadianceCapabilityManifest):
        raise TypeError("manifest must be a RadianceCapabilityManifest")
    if not isinstance(manifest.model, str) or not manifest.model.strip():
        raise ValueError("capability manifest model must be a non-empty string")
    for name in ("model_revision", "server_version"):
        value = getattr(manifest, name)
        if value is not None and (not isinstance(value, str) or not value.strip()):
            raise ValueError(f"capability manifest {name} must be a non-empty string")
    if type(manifest.schema_version) is not int or (
        manifest.schema_version != SUPPORTED_SCHEMA_VERSION
    ):
        raise ValueError(f"unsupported schema version: {manifest.schema_version!r}")
    if not isinstance(manifest.parameters, tuple):
        raise ValueError("capability manifest parameters must be a tuple")
    if not isinstance(manifest.capabilities, Mapping):
        raise ValueError("capability manifest flags must be a mapping")
    for name, enabled in manifest.capabilities.items():
        if not isinstance(name, str) or not name.strip() or type(enabled) is not bool:
            raise ValueError("capability flags must map names to booleans")

    names: set[str] = set()
    api_fields: set[str] = set()
    for parameter in manifest.parameters:
        if not isinstance(parameter, RadianceParameterDefinition):
            raise TypeError("manifest parameters must be parameter definitions")
        _validate_parameter(parameter)
        if parameter.name in names:
            raise ValueError(f"duplicate parameter name {parameter.name!r}")
        if parameter.api_field in api_fields:
            raise ValueError(f"duplicate API field {parameter.api_field!r}")
        names.add(parameter.name)
        api_fields.add(parameter.api_field)
    _validate_dependencies(manifest.parameters)


_CACHE_LOCK = RLock()
_MANIFEST_CACHE: dict[str, RadianceCapabilityManifest] = {}
_ACTIVE_MODEL: str | None = None


def cache_capability_manifest(manifest: RadianceCapabilityManifest) -> None:
    """Cache a manifest and invalidate the previously active model."""

    global _ACTIVE_MODEL
    validate_capability_manifest(manifest)
    with _CACHE_LOCK:
        if _ACTIVE_MODEL is not None and _ACTIVE_MODEL != manifest.model:
            _MANIFEST_CACHE.pop(_ACTIVE_MODEL, None)
        _MANIFEST_CACHE[manifest.model] = manifest
        _ACTIVE_MODEL = manifest.model


def get_cached_capability_manifest(
    model: str,
) -> RadianceCapabilityManifest | None:
    """Return a manifest only while its model is the active model."""

    with _CACHE_LOCK:
        if _ACTIVE_MODEL != model:
            return None
        return _MANIFEST_CACHE.get(model)


def invalidate_capability_manifest(model: str | None = None) -> None:
    """Invalidate one model, or the whole cache when no model is supplied."""

    global _ACTIVE_MODEL
    with _CACHE_LOCK:
        if model is None:
            _MANIFEST_CACHE.clear()
            _ACTIVE_MODEL = None
            return
        _MANIFEST_CACHE.pop(model, None)
        if _ACTIVE_MODEL == model:
            _ACTIVE_MODEL = None


def clear_capability_manifest_cache() -> None:
    """Explicit cache-reset seam for application lifecycle and tests."""

    invalidate_capability_manifest()


__all__ = [
    "SUPPORTED_SCHEMA_VERSION",
    "RadianceCapabilityManifest",
    "RadianceParameterDefinition",
    "cache_capability_manifest",
    "clear_capability_manifest_cache",
    "get_cached_capability_manifest",
    "invalidate_capability_manifest",
    "normalize_capability_manifest",
    "validate_capability_manifest",
]
