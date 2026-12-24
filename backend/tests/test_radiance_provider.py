from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from services.radiance.capabilities import clear_capability_manifest_cache
from services.radiance.client import RadianceClient
from services.radiance.requests import (
    RadianceAssetReference,
    RadianceGenerationRequest,
    RadianceImageEvent,
)
from services.radiance.types import RadianceCapabilityManifest


@pytest.fixture(autouse=True)
def clear_radiance_state():
    clear_capability_manifest_cache()
    yield
    clear_capability_manifest_cache()


def _manifest_payload(model: str = "model") -> dict[str, object]:
    return {
        "data": [
            {
                "id": model,
                "capabilities": {
                    "parameters": {
                        "prompt": {"type": "string", "required": True},
                        "steps": {"type": "integer", "minimum": 0, "maximum": 10},
                    }
                },
            }
        ]
    }


def _client(handler) -> RadianceClient:
    http_client = httpx.AsyncClient(
        transport=httpx.MockTransport(handler), base_url="http://radiance.test"
    )
    return RadianceClient("http://radiance.test", http_client=http_client)


def _write_project(root: Path) -> None:
    project = root / "project"
    assets = project / "assets"
    assets.mkdir(parents=True)
    (assets / "first.png").write_bytes(b"first image")
    (assets / "second.png").write_bytes(b"second image")
    (assets / "guide.wav").write_bytes(b"guide audio")
    (assets / "notes.txt").write_text("not media", encoding="utf-8")
    (project / "project.json").write_text(
        json.dumps(
            {
                "id": "project",
                "assets": {
                    "first": {"id": "first", "type": "image", "src": "assets/first.png"},
                    "second": {"id": "second", "type": "image", "src": "assets/second.png"},
                    "guide": {"id": "guide", "type": "audio", "src": "assets/guide.wav"},
                    "notes": {"id": "notes", "type": "effect", "src": "assets/notes.txt"},
                    "missing": {"id": "missing", "type": "image", "src": "assets/missing.png"},
                },
            }
        ),
        encoding="utf-8",
    )


@pytest.mark.anyio
async def test_image_generation_returns_normalized_delivery_events() -> None:
    from services.radiance.provider import RadianceProvider

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_manifest_payload())
        assert request.url.path == "/v1/images/generations"
        assert json.loads(request.content)["steps"] == 0
        return httpx.Response(200, json={"data": [{"b64_json": "final-image"}]})

    async with _client(handler) as client:
        provider = RadianceProvider(client=client)
        events = await provider.generate(
            RadianceGenerationRequest(
                model="model", prompt="hello", parameters={"steps": 0}
            )
        )

    assert [event.status for event in events] == ["completed"]
    assert events[0].data["b64_json"] == "final-image"
    assert events[0].generation_id


@pytest.mark.anyio
async def test_image_editing_resolves_ordered_assets_and_multipart_fields(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from services.radiance import media
    from services.radiance.provider import RadianceProvider

    _write_project(tmp_path)
    monkeypatch.setattr(media, "PROJECTS_ROOT", tmp_path)
    references = (
        RadianceAssetReference("first", "edit_image"),
        RadianceAssetReference("second", "edit_image"),
    )

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_manifest_payload())
        assert request.url.path == "/v1/images/edits"
        body = request.content.decode("latin-1")
        assert body.count('name="image"') == 2
        assert body.index("first.png") < body.index("second.png")
        return httpx.Response(200, json={"data": [{"b64_json": "edited"}]})

    async with _client(handler) as client:
        provider = RadianceProvider(client=client)
        events = await provider.generate(
            RadianceGenerationRequest(
                model="model",
                prompt="edit",
                operation="edit",
                references=references,
            )
        )

    assert [event.status for event in events] == ["completed"]
    assert events[0].data["b64_json"] == "edited"


@pytest.mark.anyio
async def test_video_submission_is_normalized() -> None:
    from services.radiance.provider import RadianceProvider

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_manifest_payload())
        assert request.method == "POST" and request.url.path == "/v1/videos"
        return httpx.Response(200, json={"id": "video-1", "status": "queued"})

    async with _client(handler) as client:
        provider = RadianceProvider(client=client)
        events = await provider.generate(
            RadianceGenerationRequest(model="model", prompt="video", operation="video")
        )

    assert len(events) == 1
    assert events[0].status == "queued"
    assert events[0].job_id == "video-1"
    assert provider.list_jobs()[0]["job_id"] == "video-1"


def test_media_resolver_rejects_missing_unsupported_and_mismapped_assets(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from services.radiance import media
    from services.radiance.media import resolve_media_inputs

    _write_project(tmp_path)
    monkeypatch.setattr(media, "PROJECTS_ROOT", tmp_path)

    with pytest.raises(ValueError, match="not found"):
        resolve_media_inputs([RadianceAssetReference("unknown")])
    with pytest.raises(ValueError, match="unsupported"):
        resolve_media_inputs([RadianceAssetReference("notes")])
    with pytest.raises(FileNotFoundError):
        resolve_media_inputs([RadianceAssetReference("missing")])
    with pytest.raises(ValueError, match="kind"):
        resolve_media_inputs([RadianceAssetReference("guide", "edit_image")])


def test_media_resolver_preserves_order_and_distinct_media_kinds(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from services.radiance import media
    from services.radiance.media import resolve_media_inputs

    _write_project(tmp_path)
    monkeypatch.setattr(media, "PROJECTS_ROOT", tmp_path)

    resolved = resolve_media_inputs(
        [
            RadianceAssetReference("second", "reference"),
            RadianceAssetReference("guide", "song_guide"),
            RadianceAssetReference("first", "keyframe", position="first"),
        ]
    )

    assert [item.asset_id for item in resolved] == ["second", "guide", "first"]
    assert [item.kind for item in resolved] == ["reference", "song_guide", "keyframe"]
    assert resolved[0].media_type == "image/png"
    assert resolved[1].media_type == "audio/wav"
    assert resolved[2].position == "first"


@pytest.mark.anyio
async def test_capability_refresh_is_separate_from_cold_model_initialization() -> None:
    from services.radiance.provider import RadianceProvider

    model_requests = 0
    load_requests = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal model_requests, load_requests
        if request.url.path == "/v1/models":
            model_requests += 1
            return httpx.Response(200, json=_manifest_payload())
        assert request.method == "POST" and request.url.path == "/admin/models/model/load"
        load_requests += 1
        return httpx.Response(204)

    async with _client(handler) as client:
        provider = RadianceProvider(client=client)
        await provider.refresh_capabilities("model")
        assert load_requests == 0
        await provider.refresh_capabilities("model", load_model=True)
        assert load_requests == 1

    assert model_requests == 2


@pytest.mark.anyio
async def test_unsupported_admin_load_returns_capabilities_with_unavailable_status() -> None:
    from services.radiance.provider import RadianceProvider

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_manifest_payload())
        assert request.url.path == "/admin/models/model/load"
        return httpx.Response(405)

    async with _client(handler) as client:
        provider = RadianceProvider(client=client)
        manifest = await provider.refresh_capabilities("model", load_model=True)

    assert manifest.model == "model"
    assert provider.last_model_load["model"]["status"] == "unavailable"
    assert provider.last_model_load["model"]["status_code"] == 405


def test_image_event_normalization_preserves_provider_payload() -> None:
    from services.radiance.provider import normalize_image_event

    event = normalize_image_event(
        "generation-1",
        RadianceImageEvent("image_generation.partial_image", {"url": "partial.png"}),
    )

    assert event.status == "partial"
    assert event.event == "image_generation.partial_image"
    assert event.data["url"] == "partial.png"
    assert event.to_dict()["generation_id"] == "generation-1"


@pytest.mark.anyio
async def test_video_multipart_uses_ordered_resolved_asset_ids(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from services.radiance import media
    from services.radiance.provider import RadianceProvider

    _write_project(tmp_path)
    monkeypatch.setattr(media, "PROJECTS_ROOT", tmp_path)
    references = (
        RadianceAssetReference("first", "reference"),
        RadianceAssetReference("second", "reference"),
        RadianceAssetReference("guide", "song_guide"),
    )

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_manifest_payload())
        assert request.method == "POST" and request.url.path == "/v1/videos"
        body = request.content.decode("latin-1")
        assert body.index('name="ref_image_1"') < body.index('name="ref_image_2"')
        assert body.index('name="ref_image_2"') < body.index('name="guide_audio"')
        assert 'name="task"' in body and "ref2va" in body
        return httpx.Response(200, json={"id": "video-1", "status": "queued"})

    async with _client(handler) as client:
        provider = RadianceProvider(client=client)
        events = await provider.generate(
            RadianceGenerationRequest(
                model="model",
                prompt="video",
                operation="video",
                references=references,
            )
        )

    assert events[0].job_id == "video-1"


def test_browser_persisted_static_url_asset_is_resolved(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from services.radiance import media
    from services.radiance.media import resolve_media_inputs

    project = tmp_path / "browser-project"
    assets = project / "assets"
    assets.mkdir(parents=True)
    (assets / "current.png").write_bytes(b"current browser asset")
    (project / ".vloproject").mkdir()
    (project / ".vloproject" / "assets.json").write_text(
        json.dumps(
            {
                "assets": {
                    "browser-asset": {
                        "id": "browser-asset",
                        "type": "image",
                        "src": "http://localhost:6332/static/browser-project/assets/current.png",
                    }
                }
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(media, "PROJECTS_ROOT", tmp_path)

    resolved = resolve_media_inputs([RadianceAssetReference("browser-asset")])

    assert resolved[0].path == (assets / "current.png").resolve()


def test_current_index_wins_over_dual_legacy_layout(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from services.radiance import media
    from services.radiance.media import resolve_media_inputs

    project = tmp_path / "dual-project"
    assets = project / "assets"
    assets.mkdir(parents=True)
    (assets / "legacy.png").write_bytes(b"legacy")
    (assets / "current.png").write_bytes(b"current")
    (project / "project.json").write_text(
        json.dumps(
            {
                "assets": {
                    "shared": {"id": "shared", "type": "image", "src": "assets/legacy.png"}
                }
            }
        ),
        encoding="utf-8",
    )
    (project / ".vloproject").mkdir()
    (project / ".vloproject" / "assets.json").write_text(
        json.dumps(
            {
                "assets": {
                    "shared": {"id": "shared", "type": "image", "src": "assets/current.png"}
                }
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setattr(media, "PROJECTS_ROOT", tmp_path)

    resolved = resolve_media_inputs([RadianceAssetReference("shared")])

    assert resolved[0].path == (assets / "current.png").resolve()


def test_explicit_backend_asset_upload_is_resolvable(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from services.radiance import media
    from services.radiance.media import resolve_media_inputs, store_asset_upload

    monkeypatch.setattr(media, "ASSET_UPLOAD_ROOT", tmp_path / "uploads")
    uploaded = store_asset_upload(
        "project", "uploaded-asset", b"uploaded image", "pixel.png", "image/png", "image"
    )

    resolved = resolve_media_inputs(
        [RadianceAssetReference("uploaded-asset")], project_id="project"
    )

    assert resolved[0].path == uploaded.resolve()
    assert resolved[0].media_type == "image/png"


def test_uploaded_and_disk_duplicate_ids_require_project_scope(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from services.radiance import media
    from services.radiance.media import resolve_media_inputs, store_asset_upload

    monkeypatch.setattr(media, "ASSET_UPLOAD_ROOT", tmp_path / "uploads")
    projects_root = tmp_path / "projects"
    monkeypatch.setattr(media, "PROJECTS_ROOT", projects_root)
    uploaded = store_asset_upload(
        "upload-project", "shared", b"uploaded", "pixel.png", "image/png", "image"
    )
    disk_project = projects_root / "disk-project"
    disk_assets = disk_project / "assets"
    disk_assets.mkdir(parents=True)
    disk_file = disk_assets / "disk.png"
    disk_file.write_bytes(b"disk")
    (disk_project / "project.json").write_text(
        json.dumps(
            {
                "id": "disk-project",
                "assets": {
                    "shared": {"id": "shared", "type": "image", "src": "assets/disk.png"}
                },
            }
        ),
        encoding="utf-8",
    )

    with pytest.raises(ValueError, match="ambiguous"):
        resolve_media_inputs([RadianceAssetReference("shared")])

    uploaded_scoped = resolve_media_inputs(
        [RadianceAssetReference("shared")], project_id="upload-project"
    )
    disk_scoped = resolve_media_inputs(
        [RadianceAssetReference("shared")], project_id="disk-project"
    )
    assert uploaded_scoped[0].path == uploaded.resolve()
    assert disk_scoped[0].path == disk_file.resolve()


@pytest.mark.anyio
async def test_model_load_status_is_scoped_to_model() -> None:
    from routers.radiance import _manifest_payload
    from services.radiance.provider import RadianceProvider
    from services.radiance.types import RadianceCapabilityManifest

    class FakeClient:
        async def load_model(self, model: str) -> dict[str, object]:
            return {"model": model}

    provider = RadianceProvider(client=FakeClient())  # type: ignore[arg-type]
    await provider.load_model("model-a")
    await provider.load_model("model-b")

    assert provider.last_model_load["model-a"]["model"] == "model-a"
    payload_a = _manifest_payload(RadianceCapabilityManifest(model="model-a"), provider)
    payload_b = _manifest_payload(RadianceCapabilityManifest(model="model-b"), provider)
    assert payload_a["model_load"]["model"] == "model-a"
    assert payload_b["model_load"]["model"] == "model-b"


@pytest.mark.anyio
async def test_cancel_accepts_a_radiance_job_id() -> None:
    from services.radiance.provider import RadianceProvider

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_manifest_payload())
        if request.method == "POST" and request.url.path == "/v1/videos":
            return httpx.Response(200, json={"id": "video-1", "status": "running"})
        if request.method == "GET" and request.url.path == "/v1/videos/video-1":
            return httpx.Response(200, json={"id": "video-1", "status": "cancelled"})
        assert request.method == "DELETE" and request.url.path == "/v1/videos/video-1"
        return httpx.Response(204)

    async with _client(handler) as client:
        provider = RadianceProvider(client=client)
        await provider.generate(
            RadianceGenerationRequest(model="model", prompt="video", operation="video")
        )
        cancelled = await provider.cancel("video-1")

    assert cancelled["status"] == "cancelled"


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("content_type", "body"),
    [
        ("text/event-stream", b""),
        ("application/json", b""),
    ],
)
async def test_clean_image_stream_eof_is_interrupted(content_type: str, body: bytes) -> None:
    from services.radiance.provider import RadianceProvider

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/models":
            return httpx.Response(200, json=_manifest_payload())
        assert request.url.path == "/v1/images/generations"
        return httpx.Response(200, headers={"content-type": content_type}, content=body)

    async with _client(handler) as client:
        provider = RadianceProvider(client=client)
        events = await provider.generate(
            RadianceGenerationRequest(model="model", prompt="empty")
        )

    assert [event.status for event in events] == ["interrupted"]
    assert "ended without" in events[0].error
