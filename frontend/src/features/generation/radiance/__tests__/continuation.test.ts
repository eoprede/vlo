import { describe, expect, it } from "vitest";
import type { Asset } from "../../../../types/Asset";
import type { RadianceCapabilityManifest } from "../types";
import {
  CONTINUATION_DEFAULT_OVERLAP_CHUNKS,
  continuationForAsset,
  nextContinuationSeed,
  previousSeedForAsset,
  radianceJobIdForAsset,
  supportsContinuation,
} from "../continuation";

function generatedVideo(overrides: Record<string, unknown> = {}): Asset {
  return {
    id: "generated-video",
    hash: "hash",
    name: "Generated shot",
    type: "video",
    src: "blob:generated-video",
    createdAt: 0,
    creationMetadata: {
      source: "generated",
      workflowName: "",
      inputs: [],
      radianceManifest: {
        provider: "radiance",
        model: "minimax-h3",
        radiance_job_id: "job-42",
        submitted_parameters: { seed: 41 },
        ...overrides,
      },
    },
  };
}

const continuationManifest: RadianceCapabilityManifest = {
  model: "minimax-h3",
  schema_version: 1,
  capabilities: { video_continuation: true },
  parameters: [
    { name: "prompt", data_type: "string", required: true },
    { name: "seed", data_type: "integer", nullable: true },
    { name: "continuation_id", data_type: "string", nullable: true },
    {
      name: "overlap_chunks",
      data_type: "integer",
      minimum: 1,
      maximum: 3,
      default: 2,
      advanced: true,
    },
  ],
};

describe("radiance continuation helpers", () => {
  it("reads the retained Radiance job id from an imported video asset", () => {
    expect(radianceJobIdForAsset(generatedVideo())).toBe("job-42");
    expect(
      radianceJobIdForAsset(generatedVideo({ radiance_job_id: null, job_id: "job-alt" })),
    ).toBe("job-alt");
  });

  it("returns no job id for a file-imported video", () => {
    const imported: Asset = {
      id: "imported-video",
      hash: "hash",
      name: "Imported clip",
      type: "video",
      src: "blob:imported-video",
      createdAt: 0,
      creationMetadata: { source: "uploaded" },
    };
    expect(radianceJobIdForAsset(imported)).toBeNull();
    expect(continuationForAsset(imported)).toBeNull();
  });

  it("prefers the overridden seed, then submitted, then resolved, then top-level", () => {
    expect(
      previousSeedForAsset(
        generatedVideo({
          overridden_parameters: { seed: 9 },
          submitted_parameters: { seed: 41 },
        }),
      ),
    ).toBe(9);
    expect(previousSeedForAsset(generatedVideo())).toBe(41);
    expect(
      previousSeedForAsset(
        generatedVideo({
          submitted_parameters: {},
          resolved_parameters: { seed: 12 },
        }),
      ),
    ).toBe(12);
    expect(
      previousSeedForAsset(generatedVideo({ submitted_parameters: {}, seed: 3 })),
    ).toBe(3);
    expect(
      previousSeedForAsset(generatedVideo({ submitted_parameters: { seed: "42" } })),
    ).toBeNull();
  });

  it("derives the next seed as previous plus one", () => {
    expect(nextContinuationSeed(generatedVideo())).toBe(42);
    expect(
      nextContinuationSeed(generatedVideo({ submitted_parameters: {} })),
    ).toBeNull();
  });

  it("bundles continuation id and previous seed", () => {
    expect(continuationForAsset(generatedVideo())).toEqual({
      continuationId: "job-42",
      previousSeed: 41,
    });
  });

  it("only supports continuation for video operations with a continuation_id parameter", () => {
    expect(supportsContinuation(continuationManifest, "video")).toBe(true);
    expect(supportsContinuation(continuationManifest, "image")).toBe(false);
    expect(
      supportsContinuation(
        { ...continuationManifest, parameters: [{ name: "seed", data_type: "integer" }] },
        "video",
      ),
    ).toBe(false);
    expect(supportsContinuation(null, "video")).toBe(false);
  });

  it("defaults overlap to two chunks", () => {
    expect(CONTINUATION_DEFAULT_OVERLAP_CHUNKS).toBe(2);
  });
});