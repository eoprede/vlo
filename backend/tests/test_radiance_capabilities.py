from __future__ import annotations

import pytest

from services.radiance.capabilities import (
    cache_capability_manifest,
    get_cached_capability_manifest,
    invalidate_capability_manifest,
    normalize_capability_manifest,
    validate_capability_manifest,
)
from services.radiance.types import (
    RadianceCapabilityManifest,
    RadianceParameterDefinition,
)


def test_normalizes_capability_metadata_and_preserves_explicit_defaults() -> None:
    manifest = normalize_capability_manifest(
        "qwen-image",
        {
            "schemaVersion": 1,
            "capabilities": {
                "imageGeneration": True,
                "imageEditing": False,
                "parameters": {
                    "prompt": {
                        "type": "string",
                        "required": True,
                        "default": "",
                    },
                    "steps": {
                        "type": "int",
                        "apiField": "steps",
                        "minimum": 0,
                        "maximum": 50,
                        "default": 0,
                    },
                    "seed": {
                        "type": "integer",
                        "nullable": True,
                        "default": None,
                    },
                    "style": {
                        "type": "enum",
                        "choices": ["", "cinematic"],
                    },
                    "enabled": {
                        "type": "bool",
                        "default": False,
                        "advanced": True,
                        "dependsOn": ["prompt"],
                    },
                },
            },
        },
    )

    assert manifest.model == "qwen-image"
    assert manifest.schema_version == 1
    assert manifest.capabilities == {
        "imageGeneration": True,
        "imageEditing": False,
    }
    parameters = {parameter.name: parameter for parameter in manifest.parameters}
    assert parameters["prompt"].default == ""
    assert parameters["steps"].data_type == "integer"
    assert parameters["steps"].api_field == "steps"
    assert parameters["steps"].default == 0
    assert parameters["seed"].default is None
    assert parameters["style"].choices == ("", "cinematic")
    assert parameters["enabled"].data_type == "boolean"
    assert parameters["enabled"].default is False
    assert parameters["enabled"].advanced is True
    assert parameters["enabled"].depends_on == ("prompt",)
    validate_capability_manifest(manifest)


def test_normalizes_parameter_lists_and_defaults_api_fields_to_names() -> None:
    manifest = normalize_capability_manifest(
        "minimax-h3",
        {
            "parameters": [
                {"name": "prompt", "type": "str"},
                {"name": "duration", "type": "number", "default": 0},
            ]
        },
    )

    assert tuple(parameter.api_field for parameter in manifest.parameters) == (
        "prompt",
        "duration",
    )
    assert manifest.parameters[1].default == 0


@pytest.mark.parametrize(
    ("raw", "message"),
    [
        (
            {
                "parameters": [
                    {"name": "prompt", "type": "string"},
                    {"name": "prompt", "type": "string"},
                ]
            },
            "duplicate",
        ),
        (
            {
                "parameters": {
                    "steps": {
                        "type": "integer",
                        "minimum": 10,
                        "maximum": 1,
                    }
                }
            },
            "minimum",
        ),
        (
            {
                "parameters": {
                    "style": {
                        "type": "string",
                        "dependsOn": ["missing"],
                    }
                }
            },
            "unknown dependency",
        ),
        ({"schemaVersion": 2, "parameters": {}}, "schema version"),
    ],
)
def test_rejects_invalid_capability_metadata(raw: dict[str, object], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        normalize_capability_manifest("model", raw)


def test_validate_rejects_invalid_direct_metadata() -> None:
    manifest = RadianceCapabilityManifest(
        model="model",
        parameters=(
            RadianceParameterDefinition(
                name="steps",
                data_type="integer",
                minimum=10,
                maximum=1,
            ),
        ),
    )

    with pytest.raises(ValueError, match="minimum"):
        validate_capability_manifest(manifest)


@pytest.mark.parametrize(
    ("choice", "message"),
    [(-1, "minimum"), (20, "maximum")],
)
def test_rejects_numeric_choices_outside_bounds(choice: int, message: str) -> None:
    manifest = RadianceCapabilityManifest(
        model="model",
        parameters=(
            RadianceParameterDefinition(
                name="steps",
                data_type="integer",
                minimum=0,
                maximum=10,
                choices=(choice,),
            ),
        ),
    )

    with pytest.raises(ValueError, match=message):
        validate_capability_manifest(manifest)


def test_model_swap_invalidates_the_previous_models_cached_manifest() -> None:
    invalidate_capability_manifest()
    first = normalize_capability_manifest(
        "model-a", {"parameters": {"prompt": {"type": "string"}}}
    )
    second = normalize_capability_manifest(
        "model-b", {"parameters": {"prompt": {"type": "string"}}}
    )

    cache_capability_manifest(first)
    assert get_cached_capability_manifest("model-a") is first

    cache_capability_manifest(second)
    assert get_cached_capability_manifest("model-a") is None
    assert get_cached_capability_manifest("model-b") is second

    invalidate_capability_manifest("model-b")
    assert get_cached_capability_manifest("model-b") is None
