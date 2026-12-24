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


def test_fallback_normalizes_image_flags_and_limits_without_parameters() -> None:
    manifest = normalize_capability_manifest(
        "qwen-image-2.1-iq8r",
        {
            "id": "qwen-image-2.1-iq8r",
            "capabilities": {
                "image_generation": True,
                "image_edit": True,
                "image_edit_mask": True,
                "image_max_batch": 16,
                "image_max_ref_images": 8,
                "image_default_size": "2048x2048",
                "image_default_steps": 40,
                "image_max_steps": 200,
                "image_recommended_steps": [30, 50],
                "image_transparent": True,
                "image_guidance_off": 1.0,
            },
        },
    )

    parameters = {parameter.name: parameter for parameter in manifest.parameters}
    assert parameters["n"].maximum == 16
    assert parameters["size"].default == "2048x2048"
    assert parameters["num_inference_steps"].default == 40
    assert parameters["num_inference_steps"].maximum == 200
    assert parameters["partial_images"].maximum == 3
    assert parameters["guidance_scale"].minimum == 1.0
    assert "transparent" in parameters["background"].choices
    assert parameters["image"].data_type == "image"
    assert parameters["mask"].data_type == "mask"
    validate_capability_manifest(manifest)


@pytest.mark.parametrize(
    "capabilities",
    [
        {"imageEditing": True},
        {"image_generation": True, "imageEditing": True},
    ],
)
def test_fallback_normalizes_image_editing_alias_without_parameters(
    capabilities: dict[str, object],
) -> None:
    manifest = normalize_capability_manifest(
        "flags-only-image", {"capabilities": capabilities}
    )

    parameters = {parameter.name: parameter for parameter in manifest.parameters}
    assert parameters["image"].data_type == "image"
    validate_capability_manifest(manifest)


def test_fallback_normalizes_video_flags_limits_and_media() -> None:
    manifest = normalize_capability_manifest(
        "minimax-h3-ref2va",
        {
            "id": "minimax-h3-ref2va",
            "capabilities": {
                "video_generation": True,
                "video_min_frames": 124,
                "video_max_frames": 345,
                "video_fps_num": 24,
                "video_fps_den": 1,
                "video_default_size": "1344x768",
                "video_default_steps": 50,
                "video_max_steps": 65,
                "video_recommended_steps": [30, 50],
                "video_samplers": ["euler", "res_multistep"],
                "video_max_ref_images": 9,
                "video_keyframes": True,
                "video_guide_audio": True,
                "loras": True,
            },
        },
    )

    parameters = {parameter.name: parameter for parameter in manifest.parameters}
    assert parameters["seconds"].minimum == pytest.approx(124 / 24)
    assert parameters["seconds"].maximum == pytest.approx(345 / 24)
    assert parameters["size"].default == "1344x768"
    assert parameters["num_inference_steps"].default == 50
    assert parameters["num_inference_steps"].maximum == 65
    assert parameters["sampler"].choices == ("euler", "res_multistep")
    assert "ref2va" in parameters["task"].choices
    assert "fl2va" in parameters["task"].choices
    assert parameters["ref_image"].data_type == "reference"
    assert parameters["guide_audio"].data_type == "audio"
    validate_capability_manifest(manifest)


def test_fallback_forwards_video_ref_caps_as_maximum() -> None:
    manifest = normalize_capability_manifest(
        "minimax-h3-ref2va",
        {
            "id": "minimax-h3-ref2va",
            "capabilities": {
                "video_generation": True,
                "video_max_ref_images": 9,
                "video_max_ref_videos": 4,
                "video_max_ref_audios": 2,
            },
        },
    )

    parameters = {parameter.name: parameter for parameter in manifest.parameters}
    assert parameters["ref_image"].data_type == "reference"
    assert parameters["ref_image"].maximum == 9
    assert parameters["ref_video"].data_type == "video"
    assert parameters["ref_video"].maximum == 4
    assert parameters["ref_audio"].data_type == "audio"
    assert parameters["ref_audio"].maximum == 2
    validate_capability_manifest(manifest)


def test_fallback_exposes_long_maximum_and_continuation_parameters() -> None:
    manifest = normalize_capability_manifest(
        "minimax-h3-ref2va",
        {
            "id": "minimax-h3-ref2va",
            "capabilities": {
                "video_generation": True,
                "video_min_frames": 124,
                "video_max_frames": 345,
                "video_max_long_frames": 1450,
                "video_fps_num": 24,
                "video_fps_den": 1,
                "video_continuation": True,
                "video_continuation_max_overlap_chunks": 3,
            },
        },
    )

    parameters = {parameter.name: parameter for parameter in manifest.parameters}
    assert parameters["seconds"].minimum == pytest.approx(124 / 24)
    assert parameters["seconds"].maximum == pytest.approx(1450 / 24)
    continuation_id = parameters["continuation_id"]
    assert continuation_id.data_type == "string"
    assert continuation_id.nullable is True
    overlap_chunks = parameters["overlap_chunks"]
    assert overlap_chunks.data_type == "integer"
    assert overlap_chunks.minimum == 1
    assert overlap_chunks.maximum == 3
    assert overlap_chunks.default == 2
    assert overlap_chunks.advanced is True
    validate_capability_manifest(manifest)


def test_fallback_continuation_defaults_overlap_maximum_to_three() -> None:
    manifest = normalize_capability_manifest(
        "minimax-h3-ref2va",
        {
            "capabilities": {
                "video_generation": True,
                "video_continuation": True,
            }
        },
    )

    parameters = {parameter.name: parameter for parameter in manifest.parameters}
    assert parameters["overlap_chunks"].maximum == 3
    validate_capability_manifest(manifest)


def test_fallback_omits_continuation_parameters_without_flag() -> None:
    manifest = normalize_capability_manifest(
        "minimax-h3-ref2va",
        {
            "capabilities": {
                "video_generation": True,
                "video_max_frames": 345,
                "video_max_long_frames": 1450,
                "video_fps_num": 24,
                "video_fps_den": 1,
                "video_continuation_max_overlap_chunks": 3,
            },
        },
    )

    parameters = {parameter.name: parameter for parameter in manifest.parameters}
    assert "continuation_id" not in parameters
    assert "overlap_chunks" not in parameters
    assert parameters["seconds"].maximum == pytest.approx(1450 / 24)
    validate_capability_manifest(manifest)


def test_fallback_ignores_long_maximum_below_short_maximum() -> None:
    manifest = normalize_capability_manifest(
        "minimax-h3-ref2va",
        {
            "capabilities": {
                "video_generation": True,
                "video_max_frames": 345,
                "video_max_long_frames": 200,
                "video_fps_num": 24,
                "video_fps_den": 1,
            },
        },
    )

    parameters = {parameter.name: parameter for parameter in manifest.parameters}
    assert parameters["seconds"].maximum == pytest.approx(345 / 24)
    validate_capability_manifest(manifest)


def test_fallback_preserves_reasoning_effort_choices_for_text_models() -> None:
    manifest = normalize_capability_manifest(
        "text-model",
        {
            "capabilities": {
                "chat": True,
                "reasoning": True,
                "reasoning_efforts": ["none", "low", "high"],
            }
        },
    )

    parameters = {parameter.name: parameter for parameter in manifest.parameters}
    assert parameters["reasoning_effort"].choices == ("none", "low", "high")
    validate_capability_manifest(manifest)
