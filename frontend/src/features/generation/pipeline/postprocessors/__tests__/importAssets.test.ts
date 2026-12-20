import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GeneratedCreationMetadata } from "../../../../../types/Asset";
import { canRegenerateFromAssetMetadata } from "../../../utils/metadataReplay";
import type { FrontendPostprocessContext } from "../../types";
import { importAssets } from "../importAssets";

const mocks = vi.hoisted(() => ({
  addLocalAsset: vi.fn(),
  addLocalAssetWithFamily: vi.fn(),
  getFamilies: vi.fn(),
  inspectAssetFamilyCompatibility: vi.fn(),
  upsertFamily: vi.fn(),
}));

vi.mock("../../../../userAssets", () => ({
  addLocalAsset: mocks.addLocalAsset,
  addLocalAssetWithFamily: mocks.addLocalAssetWithFamily,
  getFamilies: mocks.getFamilies,
  inspectAssetFamilyCompatibility: mocks.inspectAssetFamilyCompatibility,
  upsertFamily: mocks.upsertFamily,
}));

function makeContext(
  generationMetadata: GeneratedCreationMetadata,
  file: File,
): FrontendPostprocessContext {
  return {
    outputs: [],
    postprocessingConfig: {
      mode: "none",
      panel_preview: "raw_outputs",
      on_failure: "fallback_raw",
    },
    aspectRatioProcessing: null,
    generationMetadata,
    autoFamilyRequestKey: null,
    previewFrameFiles: [],
    preparedMaskFile: null,
    fetchedFiles: [
      {
        file,
        output: {
          filename: file.name,
          subfolder: "",
          type: "radiance",
          viewUrl: `/radiance/output/${file.name}`,
        },
      },
    ],
    frameFiles: [],
    audioFiles: [],
    videoFiles: [],
    packagedVideo: null,
    packagedVideoCompatibility: null,
    stitchFailure: null,
    stitchMessage: null,
    importedAssetIds: [],
    postprocessedPreview: null,
    postprocessError: null,
  };
}

describe("importAssets generation provenance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.addLocalAsset.mockImplementation(async () => ({ id: "imported-asset" }));
    mocks.addLocalAssetWithFamily.mockImplementation(async () => ({ id: "imported-asset" }));
    mocks.getFamilies.mockReturnValue([]);
    mocks.inspectAssetFamilyCompatibility.mockResolvedValue(null);
  });

  it("persists ordered Radiance provenance and output metadata without ComfyUI replay fields", async () => {
    const file = new File(["output"], "result.mp4", { type: "video/mp4" });
    const metadata = {
      source: "generated",
      workflowName: "Legacy ComfyUI workflow",
      inputs: [],
      comfyuiPrompt: { "1": { class_type: "KSampler", inputs: {} } },
      comfyuiWorkflow: { nodes: [] },
      radianceManifest: {
        generation_id: "generation-1",
        provider: "radiance",
        model: "model-a",
        model_revision: "revision-9",
        prompt: "a lighthouse",
        operation: "video",
        submitted_parameters: { seed: 123, steps: 20 },
        overridden_parameters: { seed: 0 },
        resolved_parameters: { steps: 7 },
        reference_asset_ids: ["asset-b", "asset-a"],
        capability_manifest_version: "capabilities-3",
        output_filename: "provider-name.mp4",
        media_metadata: { filename: "provider-name.mp4", mime_type: "video/mp4" },
      },
    } as unknown as GeneratedCreationMetadata;
    const ctx = makeContext(metadata, file);

    await importAssets.execute(ctx);

    expect(ctx.importedAssetIds).toEqual(["imported-asset"]);
    const imported = mocks.addLocalAsset.mock.calls[0]?.[1] as GeneratedCreationMetadata;
    expect(imported.radianceManifest).toMatchObject({
      generation_id: "generation-1",
      model: "model-a",
      model_revision: "revision-9",
      submitted_parameters: { seed: 123, steps: 20 },
      overridden_parameters: { seed: 0 },
      resolved_parameters: { steps: 7 },
      reference_asset_ids: ["asset-b", "asset-a"],
      capability_manifest_version: "capabilities-3",
      output_filename: "result.mp4",
    });
    expect(imported.radianceManifest?.media_metadata).toMatchObject({
      filename: "result.mp4",
      mime_type: "video/mp4",
      size_bytes: file.size,
    });
    expect(imported).not.toHaveProperty("comfyuiPrompt");
    expect(imported).not.toHaveProperty("comfyuiWorkflow");
    expect(imported.workflowName).toBe("");
    expect(canRegenerateFromAssetMetadata(imported)).toBe(false);
  });

  it("retains legacy ComfyUI metadata and regeneration behavior", async () => {
    const file = new File(["image"], "legacy.png", { type: "image/png" });
    const metadata: GeneratedCreationMetadata = {
      source: "generated",
      workflowName: "Legacy workflow",
      inputs: [],
      comfyuiPrompt: { "1": { class_type: "KSampler", inputs: {} } },
      comfyuiWorkflow: { nodes: [] },
    };
    const ctx = makeContext(metadata, file);

    await importAssets.execute(ctx);

    expect(mocks.addLocalAsset).toHaveBeenCalledWith(file, metadata);
    expect(canRegenerateFromAssetMetadata(metadata)).toBe(true);
  });
});
