from __future__ import annotations

from pathlib import Path

import pytest

from services.radiance.requests import (
    RadianceAssetReference,
    RadianceGenerationRequest,
    ResolvedRadianceMedia,
    build_image_request,
    build_video_request,
)
from services.radiance.types import (
    UNSET,
    RadianceCapabilityManifest,
    RadianceParameterDefinition,
)


def _manifest() -> RadianceCapabilityManifest:
    return RadianceCapabilityManifest(
        model="model",
        parameters=(
            RadianceParameterDefinition(
                name="prompt", data_type="string", required=True
            ),
            RadianceParameterDefinition(
                name="steps",
                data_type="integer",
                minimum=0,
                maximum=10,
            ),
            RadianceParameterDefinition(name="enabled", data_type="boolean"),
            RadianceParameterDefinition(
                name="seed", data_type="integer", nullable=True
            ),
            RadianceParameterDefinition(
                name="style", data_type="enum", choices=("", "cinematic")
            ),
            RadianceParameterDefinition(name="tags", data_type="array"),
            RadianceParameterDefinition(name="metadata", data_type="object"),
            RadianceParameterDefinition(
                name="guidance", data_type="number", minimum=0, maximum=5
            ),
        ),
    )


def test_image_request_preserves_explicit_falsy_null_and_empty_values() -> None:
    request = RadianceGenerationRequest(
        model="model",
        prompt="A lighthouse",
        parameters={
            "steps": 0,
            "enabled": False,
            "seed": None,
            "style": "",
            "tags": [],
            "metadata": {},
            "guidance": UNSET,
        },
    )

    payload = build_image_request(request, _manifest())

    assert payload == {
        "model": "model",
        "prompt": "A lighthouse",
        "steps": 0,
        "enabled": False,
        "seed": None,
        "style": "",
        "tags": [],
        "metadata": {},
    }


def test_request_builder_maps_api_fields_and_rejects_schema_violations() -> None:
    manifest = RadianceCapabilityManifest(
        model="model",
        parameters=(
            RadianceParameterDefinition(
                name="prompt", data_type="string", required=True
            ),
            RadianceParameterDefinition(
                name="cfg",
                data_type="number",
                api_field="guidance_scale",
                minimum=0,
            ),
        ),
    )
    request = RadianceGenerationRequest(
        model="model", prompt="hello", parameters={"cfg": 0}
    )

    assert build_image_request(request, manifest)["guidance_scale"] == 0

    invalid_cases = [
        ({"unknown": 1}, "unknown"),
        ({"cfg": -1}, "minimum"),
        ({"cfg": None}, "nullable"),
        ({"cfg": "1"}, "number"),
    ]
    for parameters, message in invalid_cases:
        with pytest.raises(ValueError, match=message):
            build_image_request(
                RadianceGenerationRequest(
                    model="model", prompt="hello", parameters=parameters
                ),
                manifest,
            )


def test_video_request_keeps_ordered_media_types_distinct(
    tmp_path: Path,
) -> None:
    manifest = RadianceCapabilityManifest(
        model="model",
        parameters=(
            RadianceParameterDefinition(
                name="prompt", data_type="string", required=True
            ),
            RadianceParameterDefinition(name="duration", data_type="number"),
        ),
    )
    references = (
        RadianceAssetReference("asset-a", "reference"),
        RadianceAssetReference("asset-b", "reference"),
        RadianceAssetReference("asset-c", "song_guide"),
    )
    media = tuple(
        ResolvedRadianceMedia(
            asset_id=reference.asset_id,
            kind=reference.kind,
            path=tmp_path / f"{reference.asset_id}.bin",
            media_type=(
                "audio/wav" if reference.kind == "song_guide" else "image/png"
            ),
        )
        for reference in references
    )
    request = RadianceGenerationRequest(
        model="model",
        prompt="Swap the subject",
        operation="video",
        parameters={"duration": 0},
        references=references,
        resolved_media=media,
    )

    payload = build_video_request(request, manifest)

    assert payload["ref_image_1"].path == tmp_path / "asset-a.bin"
    assert payload["ref_image_2"].path == tmp_path / "asset-b.bin"
    assert payload["guide_audio"].path == tmp_path / "asset-c.bin"
    assert payload["task"] == "ref2va"
    assert payload["duration"] == 0


def test_video_keyframes_use_radiance_task_and_frame_fields(tmp_path: Path) -> None:
    manifest = RadianceCapabilityManifest(
        model="model",
        parameters=(
            RadianceParameterDefinition(
                name="prompt", data_type="string", required=True
            ),
        ),
    )
    references = (
        RadianceAssetReference("first", "keyframe", position="first"),
        RadianceAssetReference("last", "keyframe", position="last"),
    )
    media = tuple(
        ResolvedRadianceMedia(
            reference.asset_id,
            reference.kind,
            tmp_path / f"{reference.asset_id}.png",
            "image/png",
            position=reference.position,
        )
        for reference in references
    )
    request = RadianceGenerationRequest(
        model="model",
        prompt="Transition",
        operation="video",
        references=references,
        resolved_media=media,
    )

    payload = build_video_request(request, manifest)

    assert payload["first_frame"].path == tmp_path / "first.png"
    assert payload["last_frame"].path == tmp_path / "last.png"
    assert payload["task"] == "fl2va"


def test_image_edit_keeps_edit_image_and_mask_distinct(tmp_path: Path) -> None:
    manifest = RadianceCapabilityManifest(
        model="model",
        parameters=(
            RadianceParameterDefinition(
                name="prompt", data_type="string", required=True
            ),
        ),
    )
    edit = RadianceAssetReference("edit", "edit_image")
    mask = RadianceAssetReference("mask", "mask")
    request = RadianceGenerationRequest(
        model="model",
        prompt="Repaint",
        operation="edit",
        references=(edit, mask),
        resolved_media=(
            ResolvedRadianceMedia("edit", "edit_image", tmp_path / "edit.png", "image/png"),
            ResolvedRadianceMedia("mask", "mask", tmp_path / "mask.png", "image/png"),
        ),
    )

    payload = build_image_request(request, manifest)

    assert payload["image"].path == tmp_path / "edit.png"
    assert payload["mask"].path == tmp_path / "mask.png"


def test_image_edit_groups_multiple_edit_images_for_multipart(tmp_path: Path) -> None:
    manifest = RadianceCapabilityManifest(
        model="model",
        parameters=(
            RadianceParameterDefinition(
                name="prompt", data_type="string", required=True
            ),
        ),
    )
    references = (
        RadianceAssetReference("first", "edit_image"),
        RadianceAssetReference("second", "edit_image"),
    )
    request = RadianceGenerationRequest(
        model="model",
        prompt="Repaint both",
        operation="edit",
        references=references,
        resolved_media=tuple(
            ResolvedRadianceMedia(
                reference.asset_id,
                reference.kind,
                tmp_path / f"{reference.asset_id}.png",
                "image/png",
            )
            for reference in references
        ),
    )

    payload = build_image_request(request, manifest)

    assert [item.path for item in payload["image"]] == [
        tmp_path / "first.png",
        tmp_path / "second.png",
    ]


def test_required_keyframe_parameter_and_dependency_are_satisfied_by_media(
    tmp_path: Path,
) -> None:
    manifest = RadianceCapabilityManifest(
        model="model",
        parameters=(
            RadianceParameterDefinition(
                name="prompt", data_type="string", required=True
            ),
            RadianceParameterDefinition(
                name="first_frame", data_type="image", required=True
            ),
            RadianceParameterDefinition(
                name="guide", data_type="string", depends_on=("first_frame",)
            ),
        ),
    )
    reference = RadianceAssetReference("first", "keyframe", position="first")
    request = RadianceGenerationRequest(
        model="model",
        prompt="Transition",
        operation="video",
        parameters={"guide": ""},
        references=(reference,),
        resolved_media=(
            ResolvedRadianceMedia(
                reference.asset_id,
                reference.kind,
                tmp_path / "first.png",
                "image/png",
                position=reference.position,
            ),
        ),
    )

    payload = build_video_request(request, manifest)

    assert payload["first_frame"].path == tmp_path / "first.png"
    assert payload["guide"] == ""


def test_request_builder_requires_resolved_media_for_asset_references() -> None:
    manifest = RadianceCapabilityManifest(
        model="model",
        parameters=(
            RadianceParameterDefinition(
                name="prompt", data_type="string", required=True
            ),
        ),
    )
    request = RadianceGenerationRequest(
        model="model",
        prompt="hello",
        references=(RadianceAssetReference("missing"),),
    )

    with pytest.raises(ValueError, match="resolved"):
        build_image_request(request, manifest)
