import type { GeneratedCreationMetadata } from "../../../types/Asset";
import type { RadianceGenerationJob } from "../radiance/types";
import { fetchRadianceOutputAsFile } from "../services/radianceBackendApi";
import { buildRadianceCreationMetadata } from "../pipeline/postprocessors/importAssets";

/** Download finalized Radiance outputs and import them with their provenance. */
export async function importRadianceJobOutputs(
  job: RadianceGenerationJob,
): Promise<void> {
  const { addLocalAsset } = await import("../../userAssets");
  for (const output of job.outputs) {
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
}
