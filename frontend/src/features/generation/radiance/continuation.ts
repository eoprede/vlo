import type { Asset, RadianceGenerationManifest } from "../../../types/Asset";
import type {
  RadianceCapabilityManifest,
  RadianceOperation,
} from "./types";

/** Default overlap for a new continuation, matching the capability default. */
export const CONTINUATION_DEFAULT_OVERLAP_CHUNKS = 2;

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function radianceManifestForAsset(asset: Asset): RadianceGenerationManifest | null {
  const metadata = asset.creationMetadata;
  if (!metadata || metadata.source !== "generated") return null;
  return metadata.radianceManifest ?? null;
}

/** The retained Radiance job that produced this asset, if any. */
export function radianceJobIdForAsset(asset: Asset): string | null {
  const manifest = radianceManifestForAsset(asset);
  if (!manifest) return null;
  return nonEmptyString(manifest.radiance_job_id) ?? nonEmptyString(manifest.job_id);
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function seedFromParameters(
  parameters: Record<string, unknown> | undefined,
): number | null {
  return parameters ? finiteNumber(parameters.seed) : null;
}

/**
 * Seed the source generation used, preferring the effective (overridden)
 * value over the submitted, resolved, and top-level recordings.
 */
export function previousSeedForAsset(asset: Asset): number | null {
  const manifest = radianceManifestForAsset(asset);
  if (!manifest) return null;
  return (
    seedFromParameters(manifest.overridden_parameters) ??
    seedFromParameters(manifest.submitted_parameters) ??
    seedFromParameters(manifest.resolved_parameters) ??
    finiteNumber(manifest.seed)
  );
}

/** Seed for the continuation shot: the source seed advanced by one. */
export function nextContinuationSeed(asset: Asset): number | null {
  const previous = previousSeedForAsset(asset);
  return previous === null ? null : previous + 1;
}

export interface RadianceContinuationSource {
  continuationId: string;
  previousSeed: number | null;
}

/** Continuation handle for a video asset, or null when it has no retained tail. */
export function continuationForAsset(asset: Asset): RadianceContinuationSource | null {
  const continuationId = radianceJobIdForAsset(asset);
  if (!continuationId) return null;
  return { continuationId, previousSeed: previousSeedForAsset(asset) };
}

/** Continuation is a video-only feature gated by the continuation_id parameter. */
export function supportsContinuation(
  manifest: RadianceCapabilityManifest | null,
  operation: RadianceOperation,
): boolean {
  if (!manifest || operation !== "video") return false;
  return manifest.parameters.some(
    (parameter) => parameter.name === "continuation_id" || parameter.api_field === "continuation_id",
  );
}

/** Whether the manifest exposes a seed parameter worth pre-filling. */
export function hasSeedParameter(manifest: RadianceCapabilityManifest | null): boolean {
  if (!manifest) return false;
  return manifest.parameters.some(
    (parameter) => parameter.name === "seed" || parameter.api_field === "seed",
  );
}