import { describe, expect, it } from "vitest";
import { referenceSlotsForOperation } from "../capabilities";
import type { RadianceCapabilityManifest } from "../types";

function makeManifest(
  parameters: RadianceCapabilityManifest["parameters"],
): RadianceCapabilityManifest {
  return {
    model: "minimax-h3",
    schema_version: 1,
    capabilities: {},
    parameters,
  };
}

const cappedVideoManifest = makeManifest([
  { name: "prompt", data_type: "string", required: true },
  { name: "ref_image", data_type: "reference", maximum: 9 },
  { name: "ref_video", data_type: "video", maximum: 4 },
  { name: "ref_audio", data_type: "audio", maximum: 2 },
  { name: "guide_audio", data_type: "audio" },
  { name: "first_frame", data_type: "image" },
  { name: "input_reference", data_type: "image" },
]);

describe("referenceSlotsForOperation", () => {
  it("splits video references by family and forwards numeric caps", () => {
    expect(referenceSlotsForOperation(cappedVideoManifest, "video")).toEqual([
      { kind: "reference", family: "image", limit: 9 },
      { kind: "reference", family: "video", limit: 4 },
      { kind: "reference", family: "audio", limit: 2 },
      { kind: "keyframe", family: null, limit: null },
      { kind: "song_guide", family: null, limit: null },
      { kind: "edit_image", family: null, limit: null },
    ]);
  });

  it("uses null limits when caps are absent", () => {
    const manifest = makeManifest([
      { name: "ref_image", data_type: "reference" },
      { name: "ref_video", data_type: "video" },
    ]);

    expect(referenceSlotsForOperation(manifest, "video")).toEqual([
      { kind: "reference", family: "image", limit: null },
      { kind: "reference", family: "video", limit: null },
      { kind: "reference", family: "audio", limit: null },
    ]);
  });

  it("returns only the image reference slot for image operations", () => {
    expect(referenceSlotsForOperation(cappedVideoManifest, "image")).toEqual([
      { kind: "reference", family: "image", limit: 9 },
    ]);
  });

  it("returns unbounded reference slots for a null manifest", () => {
    expect(referenceSlotsForOperation(null, "image")).toEqual([
      { kind: "reference", family: "image", limit: null },
    ]);
  });
});