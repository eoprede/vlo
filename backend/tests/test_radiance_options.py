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
