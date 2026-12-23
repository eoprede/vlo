import { create } from "zustand";
import type { Asset } from "../../types/Asset";
import { regenerateRadianceAsset as requestRadianceRegeneration } from "./radiance/regenerator";

/**
 * Generation state shared outside the Radiance panel. The panel itself owns
 * its prompt, parameters and references; this store only carries the
 * regenerate entry point other features reach for.
 */
export interface GenerationDefinitionState {
  regenerateRadianceAsset: (asset: Asset) => Promise<void>;
}

export const useGenerationStore = create<GenerationDefinitionState>(() => ({
  regenerateRadianceAsset: (asset) => requestRadianceRegeneration(asset),
}));