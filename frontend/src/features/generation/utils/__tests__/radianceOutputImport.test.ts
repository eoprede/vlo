// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import type { RadianceGenerationJob, RadianceOutput } from "../../radiance/types";
import {
  importRadianceOutput,
  radianceManifestForImport,
} from "../radianceOutputImport";

const mocks = vi.hoisted(() => ({
  fetchOutput: vi.fn(),
  addLocalAsset: vi.fn(),
}));

vi.mock("../../services/radianceBackendApi", () => ({
  fetchRadianceOutputAsFile: mocks.fetchOutput,
}));

vi.mock("../../../userAssets", () => ({
  addLocalAsset: mocks.addLocalAsset,
}));

function videoJob(overrides: Partial<RadianceGenerationJob> = {}): RadianceGenerationJob {
  return {
    generationId: "generation-1",
    jobId: "job-99",
    status: "succeeded",
    progress: 100,
    error: null,
    operation: "video",
    model: "minimax-h3",
    createdAt: 0,
    updatedAt: 0,
    outputs: [],
    ...overrides,
  };
}

const output: RadianceOutput = {
  filename: "shot.mp4",
  url: "/radiance/outputs/generation-1/shot.mp4",
  mimeType: "video/mp4",
};

describe("radianceManifestForImport", () => {
  it("records the job id on a manifest that lacks one", () => {
    const manifest = radianceManifestForImport(
      videoJob({
        manifest: {
          provider: "radiance",
          model: "minimax-h3",
          submitted_parameters: { seed: 7 },
        },
      }),
    );
    expect(manifest).toMatchObject({
      radiance_job_id: "job-99",
      job_id: "job-99",
      submitted_parameters: { seed: 7 },
    });
  });

  it("keeps an existing manifest job id", () => {
    const manifest = radianceManifestForImport(
      videoJob({
        manifest: { provider: "radiance", radiance_job_id: "job-kept" },
      }),
    );
    expect(manifest?.radiance_job_id).toBe("job-kept");
  });

  it("synthesizes a minimal manifest for a video job without provenance", () => {
    expect(radianceManifestForImport(videoJob())).toEqual({
      generation_id: "generation-1",
      provider: "radiance",
      model: "minimax-h3",
      operation: "video",
      radiance_job_id: "job-99",
      job_id: "job-99",
    });
  });

  it("does not synthesize a manifest for a non-video job without provenance", () => {
    expect(radianceManifestForImport(videoJob({ operation: "image", jobId: null }))).toBeUndefined();
  });
});

describe("importRadianceOutput", () => {
  it("imports a completed video with its Radiance job id recorded", async () => {
    mocks.fetchOutput.mockResolvedValue(
      new File(["video"], "shot.mp4", { type: "video/mp4" }),
    );
    mocks.addLocalAsset.mockResolvedValue({ id: "imported" });

    await importRadianceOutput(
      videoJob({
        manifest: {
          provider: "radiance",
          model: "minimax-h3",
          submitted_parameters: { seed: 7 },
        },
      }),
      output,
    );

    expect(mocks.addLocalAsset).toHaveBeenCalledTimes(1);
    const metadata = mocks.addLocalAsset.mock.calls[0][1];
    expect(metadata.radianceManifest).toMatchObject({
      radiance_job_id: "job-99",
      job_id: "job-99",
      submitted_parameters: { seed: 7 },
      output_filename: "shot.mp4",
    });
  });
});