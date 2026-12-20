import * as comfyApi from "../services/comfyuiApi";
import { fetchRadianceOutputAsFile } from "../services/radianceBackendApi";
import { buildRadianceCreationMetadata } from "../pipeline/postprocessors/importAssets";
import { clearJobEntry } from "./jobMutations";
import type { GenerationJobState, GenerationStoreGet, GenerationStoreSet } from "./types";

export function buildJobStoreState(
  set: GenerationStoreSet,
  get: GenerationStoreGet,
): GenerationJobState {
  return {
    jobs: new Map(),
    jobPreviewFrames: new Map(),
    activeJobId: null,
    latestPreviewUrl: null,
    previewAnimation: null,

    importOutput: async (jobId, outputIndex) => {
      const { jobs } = get();
      const job = jobs.get(jobId);
      if (!job || !job.outputs[outputIndex]) return;

      const output = job.outputs[outputIndex];
      const file = job.provider === "radiance"
        ? await fetchRadianceOutputAsFile(output, job.generationId ?? job.id ?? jobId)
        : await comfyApi.fetchOutputAsFile(
            output.filename,
            output.subfolder,
            output.type,
            output.viewUrl,
          );

      const { addLocalAsset } = await import("../../userAssets");
      const creationMetadata =
        job.provider === "radiance" && job.generationMetadata
          ? buildRadianceCreationMetadata(job.generationMetadata, file)
          : job.generationMetadata;
      if (creationMetadata) {
        await addLocalAsset(file, creationMetadata);
      } else {
        await addLocalAsset(file);
      }
    },

    clearJob: (jobId) =>
      set((state) => clearJobEntry(state, jobId)),
  };
}
