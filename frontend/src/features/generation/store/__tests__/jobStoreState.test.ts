import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GeneratedCreationMetadata } from "../../../../types/Asset";

const mocks = vi.hoisted(() => ({
  fetchOutputAsFile: vi.fn(),
  fetchRadianceOutputAsFile: vi.fn(),
  addLocalAsset: vi.fn(),
  clearJobEntry: vi.fn(),
}));

vi.mock("../../services/comfyuiApi", () => ({
  fetchOutputAsFile: mocks.fetchOutputAsFile,
}));

vi.mock("../../services/radianceBackendApi", () => ({
  fetchRadianceOutputAsFile: mocks.fetchRadianceOutputAsFile,
}));

vi.mock("../../../userAssets", () => ({
  addLocalAsset: mocks.addLocalAsset,
}));

vi.mock("../jobMutations", () => ({
  clearJobEntry: mocks.clearJobEntry,
}));

import { buildJobStoreState } from "../jobStoreState";

describe("buildJobStoreState", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("builds empty job and preview state", () => {
    const state = buildJobStoreState(vi.fn(), vi.fn() as never);
    expect(state).toMatchObject({
      activeJobId: null,
      latestPreviewUrl: null,
      previewAnimation: null,
    });
    expect(state.jobs).toEqual(new Map());
    expect(state.jobPreviewFrames).toEqual(new Map());
  });

  it("ignores missing jobs and output indexes", async () => {
    const get = vi.fn(() => ({ jobs: new Map() }));
    const state = buildJobStoreState(vi.fn(), get as never);
    await state.importOutput("missing", 0);

    const jobs = new Map([
      ["job-1", { outputs: [] }],
    ]);
    get.mockReturnValue({ jobs });
    await state.importOutput("job-1", 1);
    expect(mocks.fetchOutputAsFile).not.toHaveBeenCalled();
  });

  it("downloads and imports a selected output", async () => {
    const output = {
      filename: "result.png",
      subfolder: "outputs",
      type: "output",
      viewUrl: "/view/result",
    };
    const file = new File(["image"], "result.png");
    mocks.fetchOutputAsFile.mockResolvedValue(file);
    const get = vi.fn(() => ({
      jobs: new Map([["job-1", { outputs: [output] }]]),
    }));
    const state = buildJobStoreState(vi.fn(), get as never);

    await state.importOutput("job-1", 0);

    expect(mocks.fetchOutputAsFile).toHaveBeenCalledWith(
      "result.png",
      "outputs",
      "output",
      "/view/result",
    );
    expect(mocks.addLocalAsset).toHaveBeenCalledWith(file);
  });

  it("uses the VLO delivery download path for Radiance outputs", async () => {
    const output = {
      filename: "result.mp4",
      subfolder: "",
      type: "radiance",
      viewUrl: "/radiance/output/result.mp4",
      download_url: "/radiance/output/result.mp4",
    };
    const file = new File(["video"], "result.mp4");
    mocks.fetchRadianceOutputAsFile.mockResolvedValue(file);
    const get = vi.fn(() => ({
      jobs: new Map([["job-1", { provider: "radiance", outputs: [output] }]]),
    }));
    const state = buildJobStoreState(vi.fn(), get as never);

    await state.importOutput("job-1", 0);

    expect(mocks.fetchRadianceOutputAsFile).toHaveBeenCalledWith(output, "job-1");
    expect(mocks.fetchOutputAsFile).not.toHaveBeenCalled();
    expect(mocks.addLocalAsset).toHaveBeenCalledWith(file);
  });

  it("enriches Radiance provenance when importing a selected output", async () => {
    const output = {
      filename: "result.mp4",
      subfolder: "",
      type: "radiance",
      viewUrl: "/radiance/output/result.mp4",
    };
    const file = new File(["video"], "result.mp4", { type: "video/mp4" });
    const generationMetadata = {
      source: "generated",
      workflowName: "Legacy workflow",
      inputs: [],
      comfyuiPrompt: { "1": { class_type: "KSampler", inputs: {} } },
      comfyuiWorkflow: { nodes: [] },
      radianceManifest: { generation_id: "generation-1", model: "model-a" },
    };
    mocks.fetchRadianceOutputAsFile.mockResolvedValue(file);
    const get = vi.fn(() => ({
      jobs: new Map([
        ["job-1", { provider: "radiance", outputs: [output], generationMetadata }],
      ]),
    }));
    const state = buildJobStoreState(vi.fn(), get as never);

    await state.importOutput("job-1", 0);

    const importedMetadata = mocks.addLocalAsset.mock.calls[0]?.[1] as GeneratedCreationMetadata;
    expect(importedMetadata).toMatchObject({
      workflowName: "",
      radianceManifest: {
        generation_id: "generation-1",
        model: "model-a",
        output_filename: "result.mp4",
        media_metadata: {
          filename: "result.mp4",
          mime_type: "video/mp4",
          size_bytes: file.size,
        },
      },
    });
    expect(importedMetadata).not.toHaveProperty("comfyuiPrompt");
    expect(importedMetadata).not.toHaveProperty("comfyuiWorkflow");
  });

  it("clears jobs through the shared mutation helper", () => {
    const set = vi.fn((updater) => updater({ jobs: new Map() }));
    mocks.clearJobEntry.mockReturnValue({ jobs: new Map() });
    const state = buildJobStoreState(set as never, vi.fn() as never);

    state.clearJob("job-1");
    expect(set).toHaveBeenCalledWith(expect.any(Function));
    expect(mocks.clearJobEntry).toHaveBeenCalledWith(
      { jobs: new Map() },
      "job-1",
    );
  });
});
