import type { GeneratedCreationMetadata } from "../../../types/Asset";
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
  const generationMetadata: GeneratedCreationMetadata = {
    source: "generated",
    workflowName: "",
    inputs: [],
    ...(job.manifest ? { radianceManifest: job.manifest } : {}),
  };
  await addLocalAsset(
    file,
    buildRadianceCreationMetadata(generationMetadata, file, job.manifest),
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
