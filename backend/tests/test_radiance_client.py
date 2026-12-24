from __future__ import annotations

from pathlib import Path

import httpx
import pytest

from services.radiance.capabilities import clear_capability_manifest_cache
from services.radiance.client import RadianceClient
from services.radiance.requests import (
    RadianceAssetReference,
    RadianceGenerationRequest,
    RadianceVideoJob,
    ResolvedRadianceMedia,
    build_image_request,
    build_video_request,
)
from services.radiance.types import (
    UNSET,
    RadianceCapabilityManifest,
    RadianceParameterDefinition,
)
from scripts import validate_radiance


@pytest.fixture(autouse=True)
def clear_radiance_capability_cache():
    clear_capability_manifest_cache()
    yield
    clear_capability_manifest_cache()


def _models_payload() -> dict[str, object]:
    return {
        "object": "list",
        "data": [
            {
                "id": "model",
                "object": "model",
                "capabilities": {
                    "parameters": {
                        "prompt": {"type": "string", "required": True},
                        "steps": {"type": "integer", "minimum": 0, "maximum": 10},
                        "enabled": {"type": "boolean"},
                        "stream": {"type": "boolean", "apiField": "streaming"},
                    }
                },
            }
        ],
    }


def _client(handler) -> RadianceClient:
    http_client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler), base_url="http://radiance.test"
    )
    return RadianceClient("http://radiance.test", http_client=http_client)


@pytest.mark.anyio
async def test_injected_http_client_remains_open_when_radiance_client_closes() -> None:
    http_client = httpx.AsyncClient(
        transport=httpx.MockTransport(lambda request: httpx.Response(200)),
        base_url="http://radiance.test",
    )
    client = RadianceClient("http://radiance.test", http_client=http_client)

    await client.aclose()

    assert not http_client.is_closed
    await http_client.aclose()


@pytest.mark.anyio
async def test_models_and_capabilities_use_the_existing_manifest_contract() -> None:
    async with _client(lambda request: httpx.Response(200, json=_models_payload())) as client:
        models = await client.list_models()
        manifest = await client.get_capabilities("model")

    assert models[0]["id"] == "model"
    assert isinstance(manifest, RadianceCapabilityManifest)
    assert manifest.model == "model"
    assert tuple(parameter.name for parameter in manifest.parameters) == (
        "prompt",
        "steps",
        "enabled",
        "stream",
    )


@pytest.mark.anyio
async def test_image_stream_yields_partial_and_completed_events() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_models_payload())
        assert request.url.path == "/v1/images/generations"
        body = __import__("json").loads(request.content)
        assert body["steps"] == 0
        assert body["enabled"] is False
        assert body["streaming"] is True
        assert "stream" not in body
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=(
                b'event: image_generation.partial_image\ndata: {"type":"image_generation.partial_image","url":"partial.png"}\n\n'
                b'event: image_generation.completed\ndata: {"type":"image_generation.completed","url":"final.png"}\n\n'
            ),
        )

    request = RadianceGenerationRequest(
        model="model",
        prompt="hello",
        parameters={"steps": 0, "enabled": False},
    )
    async with _client(handler) as client:
        events = [event async for event in client.generate_image(request)]

    assert [event.event for event in events] == [
        "image_generation.partial_image",
        "image_generation.completed",
    ]
    assert events[0].data["url"] == "partial.png"
    assert events[1].data["url"] == "final.png"


@pytest.mark.anyio
async def test_non_streaming_image_json_becomes_completed_events() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_models_payload())
        assert request.url.path == "/v1/images/generations"
        body = __import__("json").loads(request.content)
        assert body["streaming"] is False
        assert "stream" not in body
        return httpx.Response(200, json={"data": [{"b64_json": "final-image"}]})

    request = RadianceGenerationRequest(
        model="model",
        prompt="hello",
        parameters={"stream": False},
    )
    async with _client(handler) as client:
        events = [event async for event in client.generate_image(request)]

    assert [event.event for event in events] == ["image_generation.completed"]
    assert events[0].data["b64_json"] == "final-image"


@pytest.mark.anyio
async def test_unset_stream_field_is_omitted() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_models_payload())
        body = __import__("json").loads(request.content)
        assert "stream" not in body
        assert "streaming" not in body
        return httpx.Response(200, json={"data": []})

    request = RadianceGenerationRequest(
        model="model", prompt="hello", parameters={"stream": UNSET}
    )
    async with _client(handler) as client:
        events = [event async for event in client.generate_image(request)]

    assert events == []


@pytest.mark.anyio
async def test_video_submission_polling_cancellation_and_download(tmp_path: Path) -> None:
    deleted = False

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal deleted
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_models_payload())
        if request.method == "POST" and request.url.path == "/v1/videos":
            return httpx.Response(200, json={"id": "job-1", "status": "queued", "progress": 0})
        if request.method == "GET" and request.url.path == "/v1/videos/job-1":
            status = "cancelled" if deleted else "running"
            return httpx.Response(200, json={"id": "job-1", "status": status, "progress": 0.5})
        if request.method == "DELETE" and request.url.path == "/v1/videos/job-1":
            deleted = True
            return httpx.Response(204)
        if request.method == "GET" and request.url.path == "/v1/videos/job-1/content":
            return httpx.Response(200, content=b"video bytes")
        raise AssertionError(f"unexpected request: {request.method} {request.url}")

    request = RadianceGenerationRequest(
        model="model", prompt="hello", operation="video"
    )
    destination = tmp_path / "video.mp4"
    async with _client(handler) as client:
        created = await client.create_video(request)
        running = await client.get_video("job-1")
        await client.cancel_video("job-1", poll_interval=0)
        downloaded = await client.download_video("job-1", destination)

    assert created.id == "job-1"
    assert created.status == "queued"
    assert running.progress == 0.5
    assert downloaded == destination
    assert destination.read_bytes() == b"video bytes"
    assert list(tmp_path.iterdir()) == [destination]


@pytest.mark.anyio
async def test_video_multipart_uses_radiance_field_names(tmp_path: Path) -> None:
    references = (
        RadianceAssetReference("first", "reference"),
        RadianceAssetReference("second", "reference"),
        RadianceAssetReference("song", "song_guide"),
    )
    media = tuple(
        ResolvedRadianceMedia(
            reference.asset_id,
            reference.kind,
            tmp_path / f"{reference.asset_id}.bin",
            "audio/wav" if reference.kind == "song_guide" else "image/png",
        )
        for reference in references
    )
    for item in media:
        item.path.write_bytes(item.asset_id.encode())

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_models_payload())
        assert request.method == "POST" and request.url.path == "/v1/videos"
        body = request.content.decode("latin-1")
        assert body.index('name="ref_image_1"') < body.index('name="ref_image_2"')
        assert 'name="guide_audio"' in body
        assert 'name="task"' in body and "ref2va" in body
        return httpx.Response(200, json={"id": "job-1", "status": "queued"})

    request = RadianceGenerationRequest(
        model="model",
        prompt="hello",
        operation="video",
        references=references,
        resolved_media=media,
    )
    async with _client(handler) as client:
        job = await client.create_video(request)

    assert job.id == "job-1"


@pytest.mark.anyio
async def test_image_edit_multipart_preserves_repeated_image_parts(tmp_path: Path) -> None:
    references = (
        RadianceAssetReference("first", "edit_image"),
        RadianceAssetReference("second", "edit_image"),
    )
    media = tuple(
        ResolvedRadianceMedia(
            reference.asset_id,
            reference.kind,
            tmp_path / f"{reference.asset_id}.png",
            "image/png",
        )
        for reference in references
    )
    for item in media:
        item.path.write_bytes(item.asset_id.encode())

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_models_payload())
        assert request.method == "POST" and request.url.path == "/v1/images/edits"
        assert request.content.decode("latin-1").count('name="image"') == 2
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=b'event: image_edit.completed\ndata: {"b64_json":"done"}\n\n',
        )

    request = RadianceGenerationRequest(
        model="model",
        prompt="hello",
        operation="edit",
        references=references,
        resolved_media=media,
    )
    async with _client(handler) as client:
        events = [event async for event in client.generate_image(request)]

    assert [event.event for event in events] == ["image_edit.completed"]


@pytest.mark.anyio
async def test_validation_downloads_job_completed_on_final_poll(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    polls: list[str] = []

    class FakeClient:
        def __init__(self, *args: object, **kwargs: object) -> None:
            pass

        async def __aenter__(self) -> FakeClient:
            return self

        async def __aexit__(self, *_exc: object) -> None:
            return None

        async def get_capabilities(self, model: str) -> RadianceCapabilityManifest:
            return RadianceCapabilityManifest(model=model)

        async def create_video(self, _request: RadianceGenerationRequest) -> RadianceVideoJob:
            return RadianceVideoJob("job-1", "queued")

        async def get_video(self, job_id: str) -> RadianceVideoJob:
            polls.append(job_id)
            return RadianceVideoJob("job-1", "completed", 100)

        async def download_video(self, _job_id: str, destination: Path) -> Path:
            destination.write_bytes(b"done")
            return destination

    monkeypatch.setattr(validate_radiance, "RadianceClient", FakeClient)
    output = tmp_path / "final.mp4"
    args = validate_radiance._parser().parse_args(
        [
            "--model",
            "model",
            "--generate",
            "--video",
            "--max-polls",
            "1",
            "--poll-interval",
            "0",
            "--output",
            str(output),
        ]
    )

    result = await validate_radiance._run(args)

    assert result == 0
    assert polls == ["job-1"]
    assert output.read_bytes() == b"done"


@pytest.mark.anyio
async def test_failed_download_preserves_existing_destination(tmp_path: Path) -> None:
    destination = tmp_path / "video.mp4"
    destination.write_bytes(b"old video")

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(500, json={"error": "unavailable"})

    async with _client(handler) as client:
        with pytest.raises(httpx.HTTPStatusError):
            await client.download_video("job-1", destination)

    assert destination.read_bytes() == b"old video"
    assert list(tmp_path.iterdir()) == [destination]


@pytest.mark.anyio
async def test_flags_only_image_card_is_consumed_by_the_client() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "id": "model",
                            "capabilities": {
                                "image_generation": True,
                                "image_default_steps": 2,
                                "image_max_steps": 4,
                                "image_recommended_steps": [1, 2],
                            },
                        }
                    ]
                },
            )
        assert request.url.path == "/v1/images/generations"
        body = __import__("json").loads(request.content)
        assert body["num_inference_steps"] == 1
        assert body["stream"] is False
        return httpx.Response(200, json={"data": [{"b64_json": "final-image"}]})

    request = RadianceGenerationRequest(
        model="model",
        prompt="hello",
        parameters={"stream": False, "num_inference_steps": 1},
    )
    async with _client(handler) as client:
        events = [event async for event in client.generate_image(request)]

    assert [event.event for event in events] == ["image_generation.completed"]


@pytest.mark.anyio
async def test_flags_only_video_card_is_consumed_by_the_client(tmp_path: Path) -> None:
    reference = tmp_path / "reference.png"
    reference.write_bytes(b"image bytes")

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "id": "model",
                            "capabilities": {
                                "video_generation": True,
                                "video_min_frames": 124,
                                "video_max_frames": 345,
                                "video_fps_num": 24,
                                "video_fps_den": 1,
                                "video_default_steps": 50,
                                "video_max_steps": 65,
                                "video_max_ref_images": 9,
                                "video_keyframes": True,
                            },
                        }
                    ]
                },
            )
        assert request.method == "POST" and request.url.path == "/v1/videos"
        body = request.content.decode("latin-1")
        assert 'name="ref_image_1"' in body
        assert 'name="seconds"' in body
        assert 'name="num_inference_steps"' in body
        return httpx.Response(200, json={"id": "job-1", "status": "queued"})

    reference_asset = RadianceAssetReference("first", "reference")
    request = RadianceGenerationRequest(
        model="model",
        prompt="hello",
        operation="video",
        parameters={"seconds": 6, "num_inference_steps": 1, "size": "768x448"},
        references=(reference_asset,),
        resolved_media=(
            ResolvedRadianceMedia(
                reference_asset.asset_id,
                reference_asset.kind,
                reference,
                "image/png",
            ),
        ),
    )
    async with _client(handler) as client:
        job = await client.create_video(request)

    assert job.id == "job-1"


@pytest.mark.anyio
async def test_bytes_media_parameter_is_sent_as_multipart_content() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "id": "model",
                            "capabilities": {
                                "parameters": {"first_frame": {"type": "image"}}
                            },
                        }
                    ]
                },
            )
        assert request.method == "POST" and request.url.path == "/v1/videos"
        body = request.content
        assert b'name="first_frame"' in body
        assert b"raw media bytes" in body
        return httpx.Response(200, json={"id": "job-1", "status": "queued"})

    request = RadianceGenerationRequest(
        model="model",
        prompt="bytes",
        operation="video",
        parameters={"first_frame": b"raw media bytes"},
    )
    async with _client(handler) as client:
        job = await client.create_video(request)

    assert job.id == "job-1"


@pytest.mark.anyio
async def test_model_discovery_revision_is_retained() -> None:
    payload = _models_payload()
    payload["data"][0]["revision"] = "discovery-revision"

    async with _client(lambda request: httpx.Response(200, json=payload)) as client:
        manifest = await client.get_capabilities("model")

    assert manifest.model_revision == "discovery-revision"


@pytest.mark.anyio
async def test_cancel_video_waits_for_provider_stop() -> None:
    polls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal polls
        if request.method == "DELETE" and request.url.path == "/v1/videos/job-1":
            return httpx.Response(204)
        if request.method == "GET" and request.url.path == "/v1/videos/job-1":
            polls += 1
            status = "running" if polls < 2 else "cancelled"
            return httpx.Response(200, json={"id": "job-1", "status": status})
        raise AssertionError(f"unexpected request: {request.method} {request.url}")

    async with _client(handler) as client:
        await client.cancel_video("job-1", poll_interval=0)

    assert polls == 2


def _continuation_manifest() -> RadianceCapabilityManifest:
    return RadianceCapabilityManifest(
        model="model",
        parameters=(
            RadianceParameterDefinition(
                name="prompt", data_type="string", required=True
            ),
            RadianceParameterDefinition(
                name="continuation_id", data_type="string", nullable=True
            ),
            RadianceParameterDefinition(
                name="overlap_chunks",
                data_type="integer",
                minimum=1,
                maximum=3,
                default=2,
            ),
        ),
    )


def test_video_request_passes_continuation_parameters_through() -> None:
    request = RadianceGenerationRequest(
        model="model",
        prompt="continue",
        operation="video",
        parameters={"continuation_id": "job-source", "overlap_chunks": 3},
    )

    payload = build_video_request(request, _continuation_manifest())

    assert payload["continuation_id"] == "job-source"
    assert payload["overlap_chunks"] == 3


@pytest.mark.parametrize("position", ["first", None])
def test_video_request_rejects_first_frame_keyframe_with_continuation(
    tmp_path: Path,
    position: str | None,
) -> None:
    reference = RadianceAssetReference("first", "keyframe", position=position)
    request = RadianceGenerationRequest(
        model="model",
        prompt="continue",
        operation="video",
        parameters={"continuation_id": "job-source"},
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

    with pytest.raises(ValueError, match="first_frame"):
        build_video_request(request, _continuation_manifest())


def test_video_request_allows_last_frame_keyframe_with_continuation(
    tmp_path: Path,
) -> None:
    reference = RadianceAssetReference("last", "keyframe", position="last")
    request = RadianceGenerationRequest(
        model="model",
        prompt="continue",
        operation="video",
        parameters={"continuation_id": "job-source"},
        references=(reference,),
        resolved_media=(
            ResolvedRadianceMedia(
                reference.asset_id,
                reference.kind,
                tmp_path / "last.png",
                "image/png",
                position=reference.position,
            ),
        ),
    )

    payload = build_video_request(request, _continuation_manifest())

    assert payload["continuation_id"] == "job-source"
    assert payload["last_frame"].path == tmp_path / "last.png"


def test_image_request_rejects_continuation_id() -> None:
    request = RadianceGenerationRequest(
        model="model",
        prompt="still",
        operation="video",
        parameters={"continuation_id": "job-source"},
    )

    with pytest.raises(ValueError, match="continuation_id"):
        build_image_request(request, _continuation_manifest())
