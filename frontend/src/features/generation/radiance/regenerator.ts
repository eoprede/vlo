import type { Asset, RadianceGenerationManifest } from "../../../types/Asset";
import type { AssetRegenerator } from "../../userAssets/assetRegenerator";

type RadianceRegenerationHandler = (asset: Asset) => Promise<void>;

let handler: RadianceRegenerationHandler | null = null;
let pendingAsset: Asset | null = null;

/** Read the persisted native manifest without hydrating legacy replay data. */
export function radianceManifestForAsset(
  asset: Asset,
): RadianceGenerationManifest | null {
  const metadata = asset.creationMetadata;
  if (!metadata || metadata.source !== "generated") return null;
  const manifest = metadata.radianceManifest;
  if (!manifest) return null;
  if (manifest.provider && manifest.provider !== "radiance") return null;
  if (typeof manifest.model !== "string" || manifest.model.trim().length === 0) {
    return null;
  }
  return manifest;
}

export function canRegenerateRadianceAsset(asset: Asset): boolean {
  return radianceManifestForAsset(asset) !== null;
}

/**
 * Connect the app-level asset action to the currently mounted native panel.
 * A request made before the panel mounts is held for the next registration.
 */
export function registerRadianceRegenerationHandler(
  nextHandler: RadianceRegenerationHandler,
): () => void {
  handler = nextHandler;
  if (pendingAsset) {
    const asset = pendingAsset;
    pendingAsset = null;
    void nextHandler(asset).catch(() => undefined);
  }
  return () => {
    if (handler === nextHandler) handler = null;
  };
}

export async function regenerateRadianceAsset(asset: Asset): Promise<void> {
  if (!canRegenerateRadianceAsset(asset)) {
    throw new Error("Regeneration is unavailable for this asset.");
  }
  if (handler) {
    await handler(asset);
    return;
  }
  pendingAsset = asset;
}

export const radianceAssetRegenerator: AssetRegenerator = {
  canRegenerate: canRegenerateRadianceAsset,
  regenerate: regenerateRadianceAsset,
};
