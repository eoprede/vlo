import pytest

from routers.radiance import RadianceReferenceInput
from services.radiance.requests import RadianceAssetReference


def test_reference_options_are_preserved_by_the_backend_contract() -> None:
    reference = RadianceAssetReference(
        "asset", "keyframe", options={"audio": True}
    )
    assert reference.options["audio"] is True

    payload = RadianceReferenceInput(
        assetId="asset",
        mediaKind="keyframe",
        options={"audio": True},
    )
    assert payload.options == {"audio": True}


def test_radiance_queue_limit_environment_is_validated(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import config

    reader = getattr(config, "_read_radiance_queue_limit", None)
    assert reader is not None, "Radiance queue limit environment reader is missing"
    monkeypatch.setenv("TEST_RADIANCE_ACTIVE_LIMIT", "2")
    monkeypatch.setenv("TEST_RADIANCE_PENDING_LIMIT", "3")
    assert reader("TEST_RADIANCE_ACTIVE_LIMIT", 1, 1) == 2
    assert reader("TEST_RADIANCE_PENDING_LIMIT", 8, 0) == 3

    monkeypatch.setenv("TEST_RADIANCE_ACTIVE_LIMIT", "invalid")
    with pytest.raises(ValueError, match="TEST_RADIANCE_ACTIVE_LIMIT"):
        reader("TEST_RADIANCE_ACTIVE_LIMIT", 1, 1)
    monkeypatch.setenv("TEST_RADIANCE_PENDING_LIMIT", "-1")
    with pytest.raises(ValueError, match="TEST_RADIANCE_PENDING_LIMIT"):
        reader("TEST_RADIANCE_PENDING_LIMIT", 8, 0)


@pytest.mark.anyio
async def test_provider_passes_configured_queue_limits(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    import config
    from services.radiance.provider import RadianceProvider

    monkeypatch.setattr(config, "RUNTIME_ROOT", tmp_path)
    monkeypatch.setattr(config, "RADIANCE_MAX_ACTIVE", 2, raising=False)
    monkeypatch.setattr(config, "RADIANCE_MAX_PENDING", 5, raising=False)
    provider = RadianceProvider(client=object())
    queue = provider.generation_queue

    assert queue.max_active == 2
    assert queue.max_pending == 5
    await queue.aclose()
