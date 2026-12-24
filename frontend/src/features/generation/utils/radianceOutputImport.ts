import type {
  GeneratedCreationMetadata,
  RadianceGenerationManifest,
} from "../../../types/Asset";
import type { RadianceGenerationJob, RadianceOutput } from "../radiance/types";
import { fetchRadianceOutputAsFile } from "../services/radianceBackendApi";
import { buildRadianceCreationMetadata } from "../pipeline/postprocessors/importAssets";
import { addLocalAsset } from "../../userAssets";

/** Stable identity for one finalized output, not for the whole generation. */
export function radianceOutputImportKey(
  job: RadianceGenerationJob,
  output: RadianceOutput,
): string {
  return JSON.stringify([
    job.generationId,
    output.filename,
    output.subfolder ?? "",
    output.type ?? "",
    output.url,
  ]);
}

/**
 * Provenance for an import, with the completed job's Radiance id recorded
 * as the continuation handle. A manifest that already names a job keeps it;
 * a video job without any manifest gets a minimal one so its tail can be
 * extended later.
 */
export function radianceManifestForImport(
  job: RadianceGenerationJob,
): RadianceGenerationManifest | undefined {
  if (job.manifest) {
    const hasJobId =
      (typeof job.manifest.radiance_job_id === "string" &&
        job.manifest.radiance_job_id.length > 0) ||
      (typeof job.manifest.job_id === "string" && job.manifest.job_id.length > 0);
    if (hasJobId || !job.jobId) return job.manifest;
    return { ...job.manifest, radiance_job_id: job.jobId, job_id: job.jobId };
  }
  if (job.operation !== "video" || !job.jobId) return undefined;
  return {
    generation_id: job.generationId,
    provider: "radiance",
    model: job.model,
    operation: job.operation,
    radiance_job_id: job.jobId,
    job_id: job.jobId,
  };
}

/** Download and import one finalized output with its provenance. */
export async function importRadianceOutput(
  job: RadianceGenerationJob,
  output: RadianceOutput,
): Promise<void> {
  const file = await fetchRadianceOutputAsFile(
    {
      filename: output.filename,
      subfolder: output.subfolder ?? "",
      type: output.type ?? "radiance",
      viewUrl: output.url,
      download_url: output.url,
      ...(output.mimeType ? { mime_type: output.mimeType } : {}),
    },
    job.generationId,
  );
  const manifest = radianceManifestForImport(job);
  const generationMetadata: GeneratedCreationMetadata = {
    source: "generated",
    workflowName: "",
    inputs: [],
    ...(manifest ? { radianceManifest: manifest } : {}),
  };
  await addLocalAsset(
    file,
    buildRadianceCreationMetadata(generationMetadata, file, manifest),
  );
}

/** Download and import every finalized output in a delivery. */
export async function importRadianceJobOutputs(
  job: RadianceGenerationJob,
): Promise<void> {
  for (const output of job.outputs) {
    await importRadianceOutput(job, output);
  }
}
