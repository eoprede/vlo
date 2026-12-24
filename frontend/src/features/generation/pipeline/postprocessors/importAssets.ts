import type {
  AssetFamily,
  CreationMetadata,
  GeneratedCreationMetadata,
  RadianceGenerationManifest,
} from "../../../../types/Asset";
import { isAssetFamilyCompatibilityComplete } from "../../../../shared/utils/assetFamilies";
import { getOutputMediaKindFromFile } from "../../constants/mediaKinds";
import type { FrontendPostprocessContext, Processor } from "../types";
import { resolveResizeTarget } from "../utils/media";
import {
  buildGenerationFamilyAutoMatchKey,
  resolveFamilyForGenerationMatchKey,
} from "../../utils/familyAssignment";

const pendingAutoFamilies = new Map<string, AssetFamily>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function outputManifest(output: unknown): RadianceGenerationManifest | undefined {
  if (!isRecord(output)) return undefined;
  for (const key of ["radiance_manifest", "generation_manifest", "manifest"]) {
    const candidate = output[key];
    if (!isRecord(candidate)) continue;
    // Some provider payloads use `manifest` for capabilities rather than the
    // generation provenance. Only accept it when it has a generation identity.
    if (
      key === "manifest" &&
      typeof candidate.generation_id !== "string" &&
      !isRecord(candidate.submitted_parameters)
    ) {
      continue;
    }
    return candidate as RadianceGenerationManifest;
  }
  return undefined;
}

function manifestForOutput(
  ctx: FrontendPostprocessContext,
  file: File,
): RadianceGenerationManifest | undefined {
  if (ctx.generationMetadata.radianceManifest) {
    return ctx.generationMetadata.radianceManifest;
  }
  for (const fetched of ctx.fetchedFiles) {
    if (fetched.file === file) {
      const manifest = outputManifest(fetched.output);
      if (manifest) return manifest;
    }
  }
  for (const output of ctx.outputs) {
    if (output.filename === file.name) {
      const manifest = outputManifest(output);
      if (manifest) return manifest;
    }
  }
  return undefined;
}

function withOutputMetadata(
  manifest: RadianceGenerationManifest,
  file: File,
): RadianceGenerationManifest {
  const next = structuredClone(manifest);
  const mediaMetadata = isRecord(next.media_metadata)
    ? { ...next.media_metadata }
    : {};
  mediaMetadata.filename = file.name;
  mediaMetadata.mime_type =
    file.type ||
    (typeof mediaMetadata.mime_type === "string"
      ? mediaMetadata.mime_type
      : "application/octet-stream");
  mediaMetadata.size_bytes = file.size;
  next.output_filename = file.name;
  next.media_metadata = mediaMetadata;
  return next;
}

/**
 * Radiance assets are not ComfyUI workflow replays. Keep the provider manifest
 * as the source of provenance while removing the legacy replay payload from
 * the metadata passed to the asset store. Selected-output imports use the same
 * builder so they receive the same enrichment and cleanup as pipeline imports.
 */
export function buildRadianceCreationMetadata(
  generationMetadata: GeneratedCreationMetadata,
  file: File,
  manifest: RadianceGenerationManifest | undefined =
    generationMetadata.radianceManifest,
): GeneratedCreationMetadata {
  const {
    comfyuiPrompt: _comfyuiPrompt,
    comfyuiWorkflow: _comfyuiWorkflow,
    generatedInEditor: _generatedInEditor,
    radianceManifest: _radianceManifest,
    replayPayloadInSidecar: _replayPayloadInSidecar,
    replayState: _replayState,
    workflowSourceId: _workflowSourceId,
    ...metadata
  } = generationMetadata;
  return {
    ...metadata,
    workflowName: "",
    inputs: [],
    ...(manifest
      ? { radianceManifest: withOutputMetadata(manifest, file) }
      : {}),
  };
}

function radianceCreationMetadata(
  ctx: FrontendPostprocessContext,
  file: File,
): GeneratedCreationMetadata | undefined {
  const manifest = manifestForOutput(ctx, file);
  if (!manifest) return undefined;
  return buildRadianceCreationMetadata(ctx.generationMetadata, file, manifest);
}

function getRawImportFiles(ctx: FrontendPostprocessContext): File[] {
  const fetchedFiles = ctx.fetchedFiles.map(({ file }) => file);
  if (fetchedFiles.length > 0) {
    return fetchedFiles;
  }

  return ctx.previewFrameFiles.filter(
    (file) => getOutputMediaKindFromFile(file) === "image",
  );
}

/**
 * If a prepared mask file exists and output assembly keeps mask attachment
 * enabled, ingest it as a separate asset first and link it to the
 * generation metadata so subsequently ingested output assets carry the
 * `generationMaskAssetId` reference.
 */
async function ingestMaskAsset(
  ctx: FrontendPostprocessContext,
  addLocalAsset: (
    file: File,
    creationMetadata?: CreationMetadata,
    familyId?: string,
  ) => Promise<{ id: string } | null>,
): Promise<void> {
  delete ctx.generationMetadata.generationMaskAssetId;
  if (ctx.postprocessingConfig.attach_generation_mask === false) return;
  if (!ctx.preparedMaskFile) return;

  const maskMeta: CreationMetadata = {
    source: "generation_mask",
    parentGeneratedAssetId: "", // will be a forward reference; unused for lookup
  };

  const maskAsset = await addLocalAsset(ctx.preparedMaskFile, maskMeta);
  if (maskAsset) {
    ctx.generationMetadata.generationMaskAssetId = maskAsset.id;
  }
}

/**
 * Turn the run's sampled-size mask grow into pixels of the delivered asset,
 * whose resolution a clip's mask edges are measured in. Rounded up, since the
 * grow has to cover a repaint. Always derived from `sampledMaskGrow` (never
 * from a previous result) so a retried import cannot scale it twice.
 */
function resolveAssetMaskGrow(ctx: FrontendPostprocessContext): void {
  const metadata = ctx.generationMetadata;
  delete metadata.generationMaskGrow;
  const sampledGrow = metadata.sampledMaskGrow;
  if (!metadata.generationMaskAssetId) return;
  if (typeof sampledGrow !== "number" || !(sampledGrow > 0)) return;

  const sampled = ctx.aspectRatioProcessing?.strided;
  const delivered = resolveResizeTarget(ctx.aspectRatioProcessing);
  const scale =
    sampled && delivered && sampled.width > 0 && sampled.height > 0
      ? Math.max(
          delivered.width / sampled.width,
          delivered.height / sampled.height,
        )
      : 1;
  metadata.generationMaskGrow = Math.ceil(sampledGrow * scale);
}

async function ingestGeneratedAsset(
  file: File,
  ctx: FrontendPostprocessContext,
  addLocalAsset: (
    file: File,
    creationMetadata?: CreationMetadata,
    familyId?: string,
  ) => Promise<{ id: string } | null>,
  getFamilies: () => AssetFamily[],
  upsertFamily: (family: AssetFamily) => Promise<void>,
  inspectAssetFamilyCompatibility: (file: File) => Promise<
    import("../../../../types/Asset").AssetFamilyCompatibility | null
  >,
  pendingFamilies: Map<string, AssetFamily>,
): Promise<{ id: string } | null> {
  let family: AssetFamily | undefined;
  let autoMatchKey: string | null = null;
  let compatibility:
    | import("../../../../types/Asset").AssetFamilyCompatibility
    | null = null;

  if (ctx.autoFamilyRequestKey) {
    try {
      compatibility =
        ctx.packagedVideo &&
        file === ctx.packagedVideo &&
        isAssetFamilyCompatibilityComplete(ctx.packagedVideoCompatibility)
          ? ctx.packagedVideoCompatibility
          : await inspectAssetFamilyCompatibility(file);
      autoMatchKey = await buildGenerationFamilyAutoMatchKey(
        ctx.autoFamilyRequestKey,
        compatibility,
      );
      const storeFamilies = getFamilies();
      const knownFamilies = [
        ...storeFamilies,
        ...pendingAutoFamilies.values(),
        ...pendingFamilies.values(),
      ].filter(
        (candidate, index, families) =>
          families.findIndex((familyCandidate) => familyCandidate.id === candidate.id) ===
          index,
      );
      family = resolveFamilyForGenerationMatchKey(
        knownFamilies,
        autoMatchKey,
        compatibility,
      );
      if (family && autoMatchKey) {
        pendingAutoFamilies.set(autoMatchKey, family);
      }
    } catch (error) {
      console.warn(
        "[Generation] Failed to resolve compatible family for generated output",
        error,
      );
    }
  }

  const { addLocalAssetWithFamily } = await import("../../../userAssets");
  const creationMetadata =
    radianceCreationMetadata(ctx, file) ?? ctx.generationMetadata;

  const asset =
    family
      ? await addLocalAssetWithFamily(
          file,
          creationMetadata,
          family,
          compatibility,
        )
      : await addLocalAsset(file, creationMetadata);

  if (asset && family) {
    const updatedFamily: AssetFamily = {
      ...family,
      representativeAssetId: asset.id,
      updatedAt: Date.now(),
    };
    pendingFamilies.set(updatedFamily.id, updatedFamily);
    await upsertFamily(updatedFamily);
    if (autoMatchKey) {
      pendingAutoFamilies.delete(autoMatchKey);
    }
  } else if (autoMatchKey) {
    pendingAutoFamilies.delete(autoMatchKey);
  }

  return asset;
}

/**
 * Imports either the packaged stitched video or the fetched raw outputs into
 * the asset library, and optionally exposes a replacement preview.
 */
export const importAssets: Processor<FrontendPostprocessContext> = {
  meta: {
    name: "importAssets",
    reads: [
      "fetchedFiles",
      "packagedVideo",
      "stitchFailure",
      "stitchMessage",
      "generationMetadata",
      "autoFamilyRequestKey",
      "postprocessingConfig",
      "previewFrameFiles",
      "preparedMaskFile",
      "packagedVideoCompatibility",
      "aspectRatioProcessing",
    ],
    writes: ["importedAssetIds", "postprocessedPreview", "generationMetadata"],
    description:
      "Imports packaged or raw outputs into the asset library and prepares any replacement preview",
  },

  isActive() {
    return true;
  },

  async execute(ctx) {
    ctx.importedAssetIds = [];
    ctx.postprocessedPreview = null;

    if (
      ctx.stitchFailure &&
      ctx.postprocessingConfig.on_failure === "show_error"
    ) {
      return;
    }

    const {
      addLocalAsset,
      getFamilies,
      inspectAssetFamilyCompatibility,
      upsertFamily,
    } = await import("../../../userAssets");
    const pendingFamilies = new Map<string, AssetFamily>();

    // This transport is intentionally singular for now: one generation run
    // only ever yields one linked generation mask clip. If we later support
    // multiple generated masks per run, this shared metadata flow must become
    // per-output instead.
    await ingestMaskAsset(ctx, addLocalAsset);
    resolveAssetMaskGrow(ctx);

    if (ctx.packagedVideo) {
      const packagedAsset = await ingestGeneratedAsset(
        ctx.packagedVideo,
        ctx,
        addLocalAsset,
        getFamilies,
        upsertFamily,
        inspectAssetFamilyCompatibility,
        pendingFamilies,
      );

      if (packagedAsset) {
        ctx.importedAssetIds = [packagedAsset.id];
      }

      const packagedKind = getOutputMediaKindFromFile(ctx.packagedVideo);
      if (
        ctx.postprocessingConfig.panel_preview === "replace_outputs" &&
        packagedKind !== "unknown"
      ) {
        ctx.postprocessedPreview = {
          previewUrl: URL.createObjectURL(ctx.packagedVideo),
          mediaKind: packagedKind,
          filename: ctx.packagedVideo.name,
        };
      }
      return;
    }

    const rawImportFiles = getRawImportFiles(ctx);

    for (const file of rawImportFiles) {
      const asset = await ingestGeneratedAsset(
        file,
        ctx,
        addLocalAsset,
        getFamilies,
        upsertFamily,
        inspectAssetFamilyCompatibility,
        pendingFamilies,
      );
      if (asset) {
        ctx.importedAssetIds.push(asset.id);
      }
    }

    if (ctx.stitchMessage) {
      const fallbackFrame = rawImportFiles.find(
        (file) => getOutputMediaKindFromFile(file) === "image",
      );

      if (
        fallbackFrame &&
        ctx.postprocessingConfig.panel_preview === "replace_outputs"
      ) {
        ctx.postprocessedPreview = {
          previewUrl: URL.createObjectURL(fallbackFrame),
          mediaKind: "image",
          filename: fallbackFrame.name,
        };
      }
    }
  },
};
