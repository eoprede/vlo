// @vitest-environment jsdom
import { StrictMode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Asset } from "../../../../types/Asset";
import type { GenerationDeliveryWebSocket } from "../../services/GenerationDeliveryWebSocket";
import { generationSubmissionContributors } from "../../services/generationSubmissionContributors";
import { ExtensionGenerationSubmissionContributorRegistry } from "../../../extensions/generation/ExtensionGenerationSubmissionContributors";
import type { ExtensionApiScope, ExtensionResource } from "../../../extensions/types";
import {
  canRegenerateRadianceAsset,
  regenerateRadianceAsset,
} from "../../radiance/regenerator";
import type {
  RadianceCapabilityManifest,
  RadianceGenerationJob,
} from "../../radiance/types";
import { useRadianceGeneration } from "../useRadianceGeneration";
import { notifyRadianceSettingsChanged } from "../../radiance/settingsEvents";

const mocks = vi.hoisted(() => ({
  listModels: vi.fn(),
  getCapabilities: vi.fn(),
  refreshCapabilities: vi.fn(),
  generate: vi.fn(),
  getJobs: vi.fn(),
  cancel: vi.fn(),
  uploadAsset: vi.fn(),
  fetchOutput: vi.fn(),
  addLocalAsset: vi.fn(),
  prepareImageFit: vi.fn(),
  prepareVideoFit: vi.fn(),
  makePreparedId: vi.fn(),
}));

vi.mock("../../radiance/mediaPrep", () => ({
  prepareImageFileFit: mocks.prepareImageFit,
  prepareVideoFileFit: mocks.prepareVideoFit,
  makePreparedAssetId: mocks.makePreparedId,
}));

vi.mock("../../services/radianceBackendApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/radianceBackendApi")>();
  return {
    ...actual,
    listRadianceModels: mocks.listModels,
    getRadianceCapabilities: mocks.getCapabilities,
    refreshRadianceCapabilities: mocks.refreshCapabilities,
    generateRadiance: mocks.generate,
    getRadianceJobs: mocks.getJobs,
    cancelRadianceGeneration: mocks.cancel,
    uploadRadianceAsset: mocks.uploadAsset,
    fetchRadianceOutputAsFile: mocks.fetchOutput,
  };
});

vi.mock("../../useGenerationStore", () => ({
  useGenerationStore: Object.assign(
    (selector: (state: { deliveryClient: null }) => unknown) =>
      selector({ deliveryClient: null }),
    { getState: () => ({ deliveryClient: null }) },
  ),
}));

vi.mock("../../../project", () => ({
  useProjectStore: Object.assign(
    (selector: (state: { project: { id: string } }) => unknown) =>
      selector({ project: { id: "project-1" } }),
    { getState: () => ({ project: { id: "project-1" } }) },
  ),
}));

vi.mock("../../../userAssets", () => ({
  useAssetStore: Object.assign(
    (selector: (state: { assets: never[] }) => unknown) =>
      selector({ assets: [] }),
    { getState: () => ({ assets: [] }) },
  ),
  addLocalAsset: mocks.addLocalAsset,
}));

function manifest(model: string): RadianceCapabilityManifest {
  return {
    model,
    schema_version: 1,
    capabilities: {},
    parameters: [
      {
        name: "seed",
        data_type: "integer",
        api_field: "seed",
        required: false,
        advanced: false,
        depends_on: [],
        nullable: false,
        minimum: 0,
        maximum: 100,
        choices: [],
      },
      {
        name: "enabled",
        data_type: "boolean",
        api_field: "enabled",
        required: false,
        advanced: false,
        depends_on: [],
        nullable: false,
        minimum: null,
        maximum: null,
        choices: [],
      },
      {
        name: "note",
        data_type: "string",
        api_field: "note",
        required: false,
        advanced: true,
        depends_on: [],
        nullable: true,
        minimum: null,
        maximum: null,
        choices: [],
      },
    ],
  };
}

function emptyQueue() {
  return {
    active: [],
    pending: [],
    active_count: 0,
    pending_count: 0,
    max_active: 1,
    max_pending: 8,
    instance_id: "instance-1",
  };
}

function makeSocket() {
  const handlers = new Set<(message: unknown) => void>();
  const client = {
    onMessage: vi.fn((handler: (message: unknown) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    }),
    connect: vi.fn(),
    disconnect: vi.fn(),
  } as unknown as GenerationDeliveryWebSocket;
  return {
    client,
    emit(message: unknown) {
      for (const handler of handlers) handler(message);
    },
  };
}

function hookOptions(socket: ReturnType<typeof makeSocket>) {
  return {
    projectId: "project-1",
    deliveryClient: socket.client,
    assets: [],
  };
}

function storedJob(status: RadianceGenerationJob["status"] = "running"): RadianceGenerationJob {
  return {
    generationId: "generation-old",
    jobId: "radiance-old",
    status,
    progress: 10,
    error: null,
    operation: "video",
    model: "model-a",
    createdAt: 0,
    updatedAt: 0,
    outputs: [],
  };
}

beforeEach(() => {
  localStorage.clear();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.listModels.mockResolvedValue([{ id: "model-a" }, { id: "model-b" }]);
  mocks.getCapabilities.mockImplementation(async (model: string) => manifest(model));
  mocks.refreshCapabilities.mockImplementation(
    async (model: string) => manifest(model),
  );
  mocks.getJobs.mockResolvedValue({
    instance_id: "instance-1",
    jobs: [],
    active: [],
    pending: [],
    queue: emptyQueue(),
  });
  mocks.generate.mockResolvedValue({
    generation_id: "generation-1",
    status: "queued",
    job_id: null,
    events: [],
    queue: emptyQueue(),
    instance_id: "instance-1",
  });
  mocks.fetchOutput.mockImplementation(async (output: { filename: string; mime_type?: string }) =>
    new File(["output"], output.filename, { type: output.mime_type ?? "image/png" }),
  );
  mocks.addLocalAsset.mockResolvedValue({ id: "imported-asset" });
  mocks.cancel.mockImplementation(async (generationId: string) => ({
    generation_id: generationId,
    status: "cancelled",
  }));
  mocks.uploadAsset.mockResolvedValue({ uploaded: true });
  let preparedCounter = 0;
  mocks.makePreparedId.mockImplementation(() => `prepared_fit_${++preparedCounter}`);
  mocks.prepareImageFit.mockImplementation(async (file: File) =>
    new File(["fitted"], `fitted-${file.name}`, { type: file.type || "image/png" }),
  );
  mocks.prepareVideoFit.mockImplementation(async (file: File) =>
    new File(["fitted"], `fitted-${file.name}`, { type: file.type || "video/mp4" }),
  );
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("useRadianceGeneration", () => {
  it("builds requests from capabilities with explicit values and ordered asset IDs", async () => {
    mocks.getCapabilities.mockImplementation(async (model: string) => ({
      ...manifest(model),
      capabilities: { videoGeneration: true },
    }));
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));

    await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));
    act(() => {
      result.current.setPrompt("a prompt");
      result.current.setParameter("seed", 0);
      result.current.setParameter("enabled", false);
      result.current.setParameter("note", null);
      result.current.setOperation("video");
      result.current.setReferences([
        { assetId: "asset-two", mediaKind: "reference" },
        { assetId: "asset-one", mediaKind: "keyframe", position: "first" },
      ]);
    });
    await act(async () => {
      await result.current.generate();
    });

    expect(mocks.generate).toHaveBeenCalledTimes(1);
    const request = mocks.generate.mock.calls[0][0];
    expect(request).toMatchObject({
      model: "model-a",
      prompt: "a prompt",
      projectId: "project-1",
      parameters: { seed: 0, enabled: false, note: null },
      overriddenParameters: { seed: 0, enabled: false, note: null },
      references: [
        { assetId: "asset-two", mediaKind: "reference" },
        { assetId: "asset-one", mediaKind: "keyframe", position: "first" },
      ],
    });
    expect(JSON.stringify(request.references)).not.toContain("blob:");
    expect(JSON.stringify(request.references)).not.toContain("/assets/");
  });

  it("applies native submission contributions to the request", async () => {
    const unregister = generationSubmissionContributors.register({
      id: "test-native-policy",
      contribute: () => [
        {
          kind: "set-widget" as const,
          target: { nodeId: "seed", widget: "seed" },
          value: 7,
        },
      ],
    });
    try {
      const socket = makeSocket();
      const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
      await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));
      await waitFor(() => expect(result.current.isLoading).toBe(false));

      await act(async () => {
        await result.current.generate();
      });

      expect(mocks.generate).toHaveBeenCalledTimes(1);
      const request = mocks.generate.mock.calls[0][0];
      expect(request.parameters).toMatchObject({ seed: 7 });
      expect(request.overriddenParameters).toMatchObject({ seed: 7 });
    } finally {
      unregister();
    }
  });

  it("applies SDK-registered contributions through native generation", async () => {
    const scope: ExtensionApiScope = {
      extension: { id: "example.sdk-policy", version: "1.0.0" },
      signal: new AbortController().signal,
      own: <TResource extends ExtensionResource>(resource: TResource) => resource,
      report: vi.fn(),
    };
    const registration = new ExtensionGenerationSubmissionContributorRegistry()
      .bind(scope)({
        id: "policy",
        apiVersion: 1,
        contribute: () => [
          {
            kind: "set-widget",
            target: { nodeId: "seed", widget: "seed" },
            value: 8,
          },
        ],
      });
    try {
      const socket = makeSocket();
      const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
      await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));
      await waitFor(() => expect(result.current.isLoading).toBe(false));

      await act(async () => {
        await result.current.generate();
      });

      expect(mocks.generate).toHaveBeenCalledTimes(1);
      const request = mocks.generate.mock.calls[0][0];
      expect(request.parameters).toMatchObject({ seed: 8 });
      expect(request.overriddenParameters).toMatchObject({ seed: 8 });
    } finally {
      registration.dispose();
    }
  });

  it("does not submit while the selected model is unavailable", async () => {
    mocks.getCapabilities.mockResolvedValue({
      ...manifest("model-a"),
      model_load: { status: "unavailable" },
    });
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    await waitFor(() =>
      expect(result.current.manifest?.model_load?.status).toBe("unavailable"),
    );
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => {
      await result.current.generate();
    });

    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("shows capability-unavailable state and refreshes with model initialization", async () => {
    mocks.getCapabilities.mockRejectedValue(new Error("not ready"));
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));

    await waitFor(() => expect(result.current.error).toBe("not ready"));
    expect(result.current.manifest).toBeNull();

    await act(async () => {
      await result.current.refreshCapabilities({ loadModel: true });
    });

    expect(mocks.refreshCapabilities).toHaveBeenCalledWith("model-a", {
      loadModel: true,
    });
    expect(result.current.manifest?.model).toBe("model-a");
  });

  it("invalidates parameters and the manifest immediately on a model switch", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));
    act(() => result.current.setParameter("seed", 42));

    act(() => result.current.selectModel("model-b"));

    expect(result.current.manifest).toBeNull();
    expect(result.current.parameters).toEqual({});
    await waitFor(() => expect(result.current.manifest?.model).toBe("model-b"));
  });

  it("restores active jobs after a browser reload without resubmitting them", async () => {
    localStorage.setItem("vlo.radiance.backendInstanceId", "instance-1");
    localStorage.setItem(
      "vlo.radiance.activeJobs.project-1",
      JSON.stringify([storedJob()]),
    );
    mocks.getJobs.mockResolvedValue({
      instance_id: "instance-1",
      jobs: [
        {
          generation_id: "generation-old",
          job_id: "radiance-old",
          project_id: "project-1",
          status: "running",
          progress: 0.1,
          operation: "video",
          model: "model-a",
        },
      ],
      active: [{ generation_id: "generation-old" }],
      pending: [],
      queue: {
        ...emptyQueue(),
        active: [{ generation_id: "generation-old" }],
        active_count: 1,
      },
    });
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));

    await waitFor(() =>
      expect(result.current.jobs.some((job) => job.generationId === "generation-old")).toBe(true),
    );
    expect(result.current.jobs.find((job) => job.generationId === "generation-old")?.status).toBe(
      "running",
    );
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("marks restored jobs interrupted when the backend instance changes", async () => {
    localStorage.setItem("vlo.radiance.backendInstanceId", "instance-old");
    localStorage.setItem(
      "vlo.radiance.activeJobs.project-1",
      JSON.stringify([storedJob()]),
    );
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    await waitFor(() => expect(result.current.jobs).toHaveLength(1));

    act(() =>
      socket.emit({
        type: "handshake",
        data: {
          instance_id: "instance-new",
          instanceId: "instance-new",
          previous_instance_id: "instance-old",
          instance_changed: true,
        },
      }),
    );

    await waitFor(() =>
      expect(result.current.jobs[0]?.status).toBe("interrupted"),
    );
    expect(result.current.backendInstanceId).toBe("instance-new");
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("reports queue status and cancels both queued and active requests", async () => {
    const active = storedJob("running");
    const queued = { ...storedJob("queued"), generationId: "generation-queued", jobId: null };
    mocks.getJobs.mockResolvedValue({
      instance_id: "instance-1",
      jobs: [
        {
          generation_id: active.generationId,
          job_id: active.jobId,
          project_id: "project-1",
          status: "running",
          progress: 0.25,
          operation: "video",
          model: "model-a",
        },
        {
          generation_id: queued.generationId,
          job_id: null,
          project_id: "project-1",
          status: "queued",
          progress: 0,
          operation: "image",
          model: "model-a",
        },
        {
          generation_id: "other-project-generation",
          status: "running",
          project_id: "project-2",
          operation: "image",
          model: "model-a",
        },
      ],
      active: [{ generation_id: active.generationId }],
      pending: [{ generation_id: queued.generationId }],
      queue: {
        ...emptyQueue(),
        active: [{ generation_id: active.generationId }],
        pending: [{ generation_id: queued.generationId }],
        active_count: 1,
        pending_count: 1,
      },
    });
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));

    await waitFor(() => expect(result.current.queue.pendingCount).toBe(1));
    expect(result.current.queue.activeCount).toBe(1);
    expect(result.current.queue.maxPending).toBe(8);
    expect(
      result.current.jobs.some((job) => job.generationId === "other-project-generation"),
    ).toBe(false);

    await act(async () => {
      await result.current.cancel("generation-queued");
      await result.current.cancel("generation-old");
    });
    expect(mocks.cancel).toHaveBeenCalledWith("generation-queued");
    expect(mocks.cancel).toHaveBeenCalledWith("generation-old");
  });

  it("submits capability names when api_field aliases differ", async () => {
    const aliased = manifest("model-a");
    aliased.parameters = [
      ...aliased.parameters,
      {
        name: "cfg",
        data_type: "number",
        api_field: "guidance_scale",
        required: false,
        advanced: false,
        depends_on: [],
        nullable: false,
        minimum: 0,
        maximum: 10,
        choices: [],
      },
    ];
    mocks.getCapabilities.mockResolvedValue(aliased);
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));

    act(() => result.current.setParameter("cfg", 0));
    await act(async () => {
      await result.current.generate();
    });

    const request = mocks.generate.mock.calls[0][0];
    expect(request.parameters).toMatchObject({ cfg: 0 });
    expect(request.parameters).not.toHaveProperty("guidance_scale");
    expect(request.overriddenParameters).toMatchObject({ cfg: 0 });
  });

  it("filters hidden references when the operation changes", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));

    act(() => {
      result.current.setOperation("edit");
      result.current.setReferences([
        { assetId: "mask-asset", mediaKind: "mask" },
        { assetId: "edit-asset", mediaKind: "edit_image" },
      ]);
    });
    act(() => result.current.setOperation("video"));

    expect(result.current.references).toEqual([
      { assetId: "edit-asset", mediaKind: "edit_image" },
    ]);
  });

  it("does not rehydrate unknown backend jobs on browser reload", async () => {
    mocks.getJobs.mockResolvedValue({
      instance_id: "instance-1",
      jobs: [
        {
          generation_id: "backend-only",
          project_id: "project-1",
          status: "running",
          operation: "video",
          model: "model-a",
        },
      ],
      active: [{ generation_id: "backend-only" }],
      pending: [],
      queue: {
        ...emptyQueue(),
        active: [{ generation_id: "backend-only" }],
        active_count: 1,
      },
    });
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));

    await waitFor(() => expect(result.current.queue.activeCount).toBe(1));

    expect(result.current.jobs).toEqual([]);
    expect(result.current.activeJob).toBeNull();
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("normalizes provider URL and finalized path outputs to VLO URLs", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    act(() => result.current.setOperation("video"));

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-url",
          status: "succeeded",
          data: { url: "http://192.168.1.110:8000/v1/images/result.png" },
        },
      }),
    );
    await waitFor(() => {
      const job = result.current.jobs.find((candidate) => candidate.generationId === "generation-url");
      expect(job?.outputs).toHaveLength(1);
    });
    const urlOutput = result.current.jobs
      .find((candidate) => candidate.generationId === "generation-url")?.outputs[0];
    expect(urlOutput?.url).toMatch(/^\/radiance\/outputs\/generation-url\//);
    expect(urlOutput?.url).toMatch(/\.mp4$/);
    expect(urlOutput?.url).not.toContain("192.168.1.110");

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-path",
          status: "succeeded",
          data: {
            filename: "result.mp4",
            path: "/tmp/result.mp4",
            mime_type: "video/mp4",
          },
        },
      }),
    );
    await waitFor(() => {
      const job = result.current.jobs.find((candidate) => candidate.generationId === "generation-path");
      expect(job?.outputs[0]?.url).toBe("/radiance/outputs/generation-path/result.mp4");
    });
  });

  it("retains the generation manifest for asset provenance", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    const radianceManifest = {
      generation_id: "generation-manifest",
      provider: "radiance",
      model: "model-a",
      submitted_parameters: { seed: 123 },
      overridden_parameters: { seed: 0 },
      resolved_parameters: { steps: 7 },
      reference_asset_ids: ["asset-b", "asset-a"],
      capability_manifest_version: "capabilities-3",
    };

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-manifest",
          status: "succeeded",
          data: { manifest: radianceManifest },
        },
      }),
    );

    await waitFor(() => {
      const job = result.current.jobs.find(
        (candidate) => candidate.generationId === "generation-manifest",
      );
      expect(job?.manifest).toEqual(radianceManifest);
    });
  });

  it("imports completed outputs with Radiance provenance", async () => {
    const socket = makeSocket();
    renderHook(() => useRadianceGeneration(hookOptions(socket)));
    const radianceManifest = {
      generation_id: "generation-import",
      provider: "radiance",
      model: "model-a",
      submitted_parameters: { seed: 0 },
    };

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-import",
          status: "succeeded",
          data: {
            manifest: radianceManifest,
            outputs: [
              {
                filename: "result.png",
                url: "/radiance/outputs/generation-import/result.png",
                mime_type: "image/png",
              },
            ],
          },
        },
      }),
    );

    await waitFor(() => expect(mocks.addLocalAsset).toHaveBeenCalled());
    expect(mocks.fetchOutput).toHaveBeenCalled();
    expect(mocks.addLocalAsset.mock.calls[0]?.[1]).toMatchObject({
      radianceManifest: {
        generation_id: "generation-import",
        output_filename: "result.png",
        media_metadata: { filename: "result.png", mime_type: "image/png" },
      },
    });
  });

  it("imports completed jobs", async () => {
    const socket = makeSocket();
    renderHook(() => useRadianceGeneration(hookOptions(socket)));
    const radianceManifest = {
      generation_id: "generation-completed",
      provider: "radiance",
      model: "model-a",
    };

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-completed",
          status: "completed",
          data: {
            manifest: radianceManifest,
            outputs: [
              {
                filename: "completed.png",
                download_url: "/radiance/outputs/generation-completed/completed.png",
                mime_type: "image/png",
              },
            ],
          },
        },
      }),
    );

    await waitFor(() => expect(mocks.addLocalAsset).toHaveBeenCalled());
    expect(mocks.addLocalAsset.mock.calls[0]?.[1]).toMatchObject({
      radianceManifest: { output_filename: "completed.png" },
    });
  });

  it("imports finalized outputs from interrupted deliveries and retries failures", async () => {
    const socket = makeSocket();
    renderHook(() => useRadianceGeneration(hookOptions(socket)));
    const radianceManifest = {
      generation_id: "generation-interrupted",
      provider: "radiance",
      model: "model-a",
    };
    const event = {
      type: "radiance_event",
      data: {
        generation_id: "generation-interrupted",
        status: "interrupted",
        data: {
          manifest: radianceManifest,
          outputs: [
            {
              filename: "first.png",
              download_url: "/radiance/outputs/generation-interrupted/first.png",
              mime_type: "image/png",
            },
            {
              filename: "second.png",
              download_url: "/radiance/outputs/generation-interrupted/second.png",
              mime_type: "image/png",
            },
          ],
        },
      },
    };
    mocks.fetchOutput.mockReset();
    mocks.fetchOutput.mockImplementationOnce(async () => {
      throw new Error("first download failed");
    });
    mocks.fetchOutput.mockImplementation(async (output: { filename: string; mime_type?: string }) =>
      new File(["output"], output.filename, { type: output.mime_type ?? "image/png" }),
    );

    act(() => socket.emit(event));
    await waitFor(() => expect(mocks.addLocalAsset).toHaveBeenCalledTimes(2));
    expect(mocks.fetchOutput.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(
      mocks.addLocalAsset.mock.calls
        .map((call) => call[1]?.radianceManifest?.output_filename)
        .sort(),
    ).toEqual(["first.png", "second.png"]);

    act(() => socket.emit(event));
    await waitFor(() => expect(mocks.addLocalAsset).toHaveBeenCalledTimes(2));
    expect(mocks.addLocalAsset).toHaveBeenCalledTimes(2);
  });

  it("retries a failed download after a jobs update", async () => {
    const socket = makeSocket();
    renderHook(() => useRadianceGeneration(hookOptions(socket)));
    let rejectDownload: ((reason?: unknown) => void) | undefined;
    mocks.fetchOutput.mockReset();
    mocks.fetchOutput
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectDownload = reject;
          }),
      )
      .mockImplementation(async (output: { filename: string; mime_type?: string }) =>
        new File(["output"], output.filename, { type: output.mime_type ?? "image/png" }),
      );
    const event = {
      type: "radiance_event",
      data: {
        generation_id: "generation-retry",
        status: "interrupted",
        data: {
          manifest: {
            generation_id: "generation-retry",
            provider: "radiance",
            model: "model-a",
          },
          outputs: [
            {
              filename: "retry.png",
              download_url: "/radiance/outputs/generation-retry/retry.png",
              mime_type: "image/png",
            },
          ],
        },
      },
    };

    act(() => socket.emit(event));
    act(() =>
      socket.emit({
        type: "radiance_event",
        data: { generation_id: "generation-other", status: "running", data: {} },
      }),
    );
    rejectDownload?.(new Error("download failed"));

    await waitFor(() => expect(mocks.addLocalAsset).toHaveBeenCalled());
    expect(mocks.addLocalAsset.mock.calls[0]?.[1]).toMatchObject({
      radianceManifest: { output_filename: "retry.png" },
    });
  });

  it("consumes normalized VLO delivery updates", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    const viewUrl = "/app/generation-delivery/projects/project-1/deliveries/delivery-1/files/outputs/result.png";

    act(() =>
      socket.emit({
        type: "delivery_update",
        data: {
          delivery: {
            delivery_id: "delivery-1",
            project_id: "project-1",
            prompt_id: "generation-delivery",
            status: "completed_pending_ack",
            generation_metadata: { source: "generated", workflowName: "", inputs: [] },
            delivery_context: { provider: "radiance" },
            workflow_source_id: "workflow-1",
            outputs: [{ filename: "result.png", subfolder: "", type: "output", viewUrl }],
            preview_frames: [],
          },
        },
      }),
    );

    await waitFor(() => {
      const job = result.current.jobs.find((candidate) => candidate.generationId === "generation-delivery");
      expect(job?.outputs[0]?.url).toBe(viewUrl);
    });
  });

  it("filters hidden references when switching from edit to image", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));

    act(() => {
      result.current.setOperation("edit");
      result.current.setReferences([
        { assetId: "reference-asset", mediaKind: "reference" },
        { assetId: "edit-asset", mediaKind: "edit_image" },
        { assetId: "mask-asset", mediaKind: "mask" },
      ]);
    });
    act(() => result.current.setOperation("image"));

    expect(result.current.references).toEqual([
      { assetId: "reference-asset", mediaKind: "reference" },
    ]);
  });

  it("retains same-filename outputs from distinct VLO URLs", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    const firstUrl = "/app/generation-delivery/projects/project-1/deliveries/one/files/outputs/result.png";
    const secondUrl = "/app/generation-delivery/projects/project-1/deliveries/two/files/outputs/result.png";

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-duplicates",
          status: "succeeded",
          data: {
            outputs: [
              { filename: "result.png", subfolder: "first", type: "output", viewUrl: firstUrl },
              { filename: "result.png", subfolder: "second", type: "output", viewUrl: secondUrl },
            ],
          },
        },
      }),
    );

    await waitFor(() => {
      const job = result.current.jobs.find((candidate) => candidate.generationId === "generation-duplicates");
      expect(job?.outputs).toHaveLength(2);
    });
    const outputs = result.current.jobs
      .find((candidate) => candidate.generationId === "generation-duplicates")?.outputs ?? [];
    expect(outputs.map((output) => output.url)).toEqual([firstUrl, secondUrl]);
    expect(outputs.map((output) => output.subfolder)).toEqual(["first", "second"]);
  });

  it("does not finalize partial image previews", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-partial",
          status: "partial",
          data: { url: "http://192.168.1.110:8000/v1/images/preview.png" },
        },
      }),
    );

    await waitFor(() => {
      expect(
        result.current.jobs.some((job) => job.generationId === "generation-partial"),
      ).toBe(true);
    });
    expect(
      result.current.jobs.find((job) => job.generationId === "generation-partial")?.outputs,
    ).toEqual([]);
  });

  it("uses name-only provider filenames consistently", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-name",
          status: "completed",
          data: { name: "final.png", url: "http://192.168.1.110:8000/v1/images/final.png" },
        },
      }),
    );

    await waitFor(() => {
      const job = result.current.jobs.find((candidate) => candidate.generationId === "generation-name");
      expect(job?.outputs[0]?.url).toBe("/radiance/outputs/generation-name/final.png");
    });
  });

  it("ignores legacy deliveries without a provider marker", () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));

    act(() =>
      socket.emit({
        type: "delivery_update",
        data: {
          delivery: {
            delivery_id: "adopted-1",
            project_id: "project-1",
            prompt_id: "legacy-prompt",
            status: "completed_pending_ack",
            generation_metadata: { source: "generated", workflowName: "Legacy", inputs: [] },
            outputs: [
              {
                filename: "legacy.png",
                subfolder: "",
                type: "output",
                viewUrl: "/app/generation-delivery/projects/project-1/deliveries/adopted-1/files/outputs/legacy.png",
              },
            ],
            preview_frames: [],
          },
        },
      }),
    );

    expect(result.current.jobs).toEqual([]);
  });

  it("collects operation-less completed image events while the UI operation is video", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    act(() => result.current.setOperation("video"));

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-image-event",
          status: "completed",
          event: "image_generation.completed",
          data: { url: "http://192.168.1.110:8000/v1/images/final.png" },
        },
      }),
    );

    await waitFor(() => {
      const job = result.current.jobs.find((candidate) => candidate.generationId === "generation-image-event");
      expect(job?.outputs).toHaveLength(1);
    });
    expect(
      result.current.jobs.find((candidate) => candidate.generationId === "generation-image-event")
        ?.outputs[0]?.url,
    ).toMatch(/\.png$/);
  });

  it("collects operation-less completed image events after a video-classified job", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    act(() => result.current.setOperation("video"));

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-image-after-video",
          status: "running",
          data: {},
        },
      }),
    );
    await waitFor(() => {
      expect(
        result.current.jobs.find(
          (candidate) => candidate.generationId === "generation-image-after-video",
        )?.operation,
      ).toBe("video");
    });

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-image-after-video",
          status: "completed",
          event: "image_generation.completed",
          data: { url: "http://192.168.1.110:8000/v1/images/final.png" },
        },
      }),
    );

    await waitFor(() => {
      expect(
        result.current.jobs.find(
          (candidate) => candidate.generationId === "generation-image-after-video",
        )?.outputs,
      ).toHaveLength(1);
    });
    expect(
      result.current.jobs.find(
        (candidate) => candidate.generationId === "generation-image-after-video",
      )?.outputs[0]?.url,
    ).toMatch(/\.png$/);
  });

  it("waits for finalized video outputs from operation-less completed events", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-video-event",
          status: "completed",
          event: "video_generation.completed",
          data: { url: "http://192.168.1.110:8000/v1/videos/final.mp4" },
        },
      }),
    );

    await waitFor(() => {
      expect(
        result.current.jobs.some(
          (candidate) => candidate.generationId === "generation-video-event",
        ),
      ).toBe(true);
    });
    const job = result.current.jobs.find(
      (candidate) => candidate.generationId === "generation-video-event",
    );
    expect(job?.operation).toBe("video");
    expect(job?.outputs).toEqual([]);
  });

  it.each([
    { operation: "image" as const, eventName: "image_generation" },
    { operation: "video" as const, eventName: "video_generation" },
  ])("keeps $operation jobs active through output finalization", async ({ operation, eventName }) => {
    const socket = makeSocket();
    mocks.getJobs.mockImplementation(() => new Promise(() => undefined));
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    const generationId = `generation-sequence-${operation}`;

    for (const status of ["completed", "downloading", "succeeded"] as const) {
      act(() =>
        socket.emit({
          type: "radiance_event",
          data: {
            generation_id: generationId,
            status,
            event: `${eventName}.${status}`,
            data: {},
          },
        }),
      );
      await waitFor(() => {
        expect(
          result.current.jobs.find((job) => job.generationId === generationId)?.status,
        ).toBe(status);
      });
    }
  });

  it("reconciles a restored completed job during download after reload", async () => {
    localStorage.setItem("vlo.radiance.backendInstanceId", "instance-1");
    localStorage.setItem(
      "vlo.radiance.activeJobs.project-1",
      JSON.stringify([storedJob("completed")]),
    );
    mocks.getJobs.mockResolvedValue({
      instance_id: "instance-1",
      jobs: [
        {
          generation_id: "generation-old",
          job_id: "radiance-old",
          project_id: "project-1",
          status: "downloading",
          operation: "video",
          model: "model-a",
        },
      ],
      active: [{ generation_id: "generation-old" }],
      pending: [],
      queue: {
        ...emptyQueue(),
        active: [{ generation_id: "generation-old" }],
        active_count: 1,
      },
    });
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));

    await waitFor(() => {
      expect(result.current.jobs[0]?.status).toBe("downloading");
    });
  });

  it("retries a failed output import after StrictMode effect replay", async () => {
    const socket = makeSocket();
    mocks.fetchOutput.mockReset();
    mocks.fetchOutput.mockImplementationOnce(async () => {
      throw new Error("download failed");
    });
    mocks.fetchOutput.mockImplementation(async (output: { filename: string; mime_type?: string }) =>
      new File(["output"], output.filename, { type: output.mime_type ?? "image/png" }),
    );
    renderHook(() => useRadianceGeneration(hookOptions(socket)), { wrapper: StrictMode });

    act(() =>
      socket.emit({
        type: "radiance_event",
        data: {
          generation_id: "generation-strict-retry",
          status: "succeeded",
          data: {
            outputs: [
              {
                filename: "retry.png",
                download_url: "/radiance/outputs/generation-strict-retry/retry.png",
                mime_type: "image/png",
              },
            ],
          },
        },
      }),
    );

    await waitFor(() => expect(mocks.addLocalAsset).toHaveBeenCalled());
    expect(mocks.fetchOutput).toHaveBeenCalledTimes(2);
  });

  it("sends an explicit null while a cleared parameter is omitted", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));

    act(() => {
      result.current.setParameter("note", "draft");
      result.current.setParameter("seed", 42);
      result.current.clearParameter("seed");
      result.current.setParameter("note", null);
    });
    await act(async () => {
      await result.current.generate();
    });

    const request = mocks.generate.mock.calls[0][0];
    expect(request.parameters).toEqual({ note: null });
    expect(request.overriddenParameters).toEqual({ note: null });
  });

  it("restores persisted Radiance regeneration inputs in order", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));
    const asset: Asset = {
      id: "generated-asset",
      hash: "hash",
      name: "Generated",
      type: "image",
      src: "blob:generated",
      createdAt: 0,
      creationMetadata: {
        source: "generated",
        workflowName: "",
        inputs: [],
        radianceManifest: {
          provider: "radiance",
          model: "model-b",
          prompt: "persisted prompt",
          operation: "video",
          submitted_parameters: { seed: 0, note: null },
          overridden_parameters: { seed: 7 },
          reference_asset_ids: ["asset-b", "asset-a"],
        },
      },
    };

    await act(async () => {
      await regenerateRadianceAsset(asset);
    });

    await waitFor(() => {
      expect(result.current.selectedModel).toBe("model-b");
      expect(result.current.manifest?.model).toBe("model-b");
    });
    expect(result.current.prompt).toBe("persisted prompt");
    expect(result.current.operation).toBe("video");
    expect(result.current.parameters).toEqual({ seed: 7, note: null });
    expect(result.current.overriddenParameters).toEqual({ seed: 7 });
    expect(result.current.references).toEqual([
      { assetId: "asset-b", mediaKind: "reference" },
      { assetId: "asset-a", mediaKind: "reference" },
    ]);

    const legacyAsset: Asset = {
      ...asset,
      creationMetadata: {
        source: "generated",
        workflowName: "Legacy",
        inputs: [],
        comfyuiPrompt: { "1": { class_type: "KSampler", inputs: {} } },
      },
    };
    expect(canRegenerateRadianceAsset(legacyAsset)).toBe(false);
    await expect(regenerateRadianceAsset(legacyAsset)).rejects.toThrow(
      "Regeneration is unavailable",
    );
  });

  it("refetches models and capabilities when Radiance settings change", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));
    const listCalls = mocks.listModels.mock.calls.length;
    const capabilityCalls = mocks.getCapabilities.mock.calls.length;

    act(() => notifyRadianceSettingsChanged());

    await waitFor(() => {
      expect(mocks.listModels.mock.calls.length).toBeGreaterThan(listCalls);
      expect(mocks.getCapabilities.mock.calls.length).toBeGreaterThan(capabilityCalls);
    });
    expect(result.current.connectionError).toBeNull();
  });

  it("exposes preparedFiles and referenceResolution controls", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    expect(result.current.referenceResolution).toBe("keep");
    expect(result.current.preparedFiles.size).toBe(0);
    const file = new File(["png"], "frame.png", { type: "image/png" });
    act(() => {
      result.current.setPreparedFile("prepared_x", file);
      result.current.setReferenceResolution("fit");
    });
    expect(result.current.preparedFiles.get("prepared_x")).toBe(file);
    expect(result.current.referenceResolution).toBe("fit");
  });

  it("uploads a prepared file before generateRadiance and keeps its reference id", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));
    await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));
    const png = new File(["png"], "captured.png", { type: "image/png" });
    act(() => {
      result.current.setPreparedFile("prepared_x", png);
      result.current.setReferences([{ assetId: "prepared_x", mediaKind: "reference" }]);
    });
    await act(async () => {
      await result.current.generate();
    });
    expect(mocks.uploadAsset).toHaveBeenCalledWith("project-1", "prepared_x", png, "captured.png");
    expect(mocks.uploadAsset.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.generate.mock.invocationCallOrder[0],
    );
    expect(mocks.generate.mock.calls[0][0].references).toEqual([
      { assetId: "prepared_x", mediaKind: "reference" },
    ]);
  });

  it("fits unprepared image and video references when referenceResolution is fit", async () => {
    mocks.getCapabilities.mockImplementation(async (model: string) => ({
      ...manifest(model),
      parameters: [
        ...manifest(model).parameters,
        {
          name: "size",
          data_type: "size",
          api_field: "size",
          required: false,
          advanced: false,
          depends_on: [],
          nullable: false,
          minimum: null,
          maximum: null,
          choices: [],
        },
      ],
    }));
    const assets: Asset[] = [
      { id: "img-1", hash: "h1", name: "photo.png", type: "image", src: "assets/img-1.png", createdAt: 0 },
      { id: "vid-1", hash: "h2", name: "clip.mp4", type: "video", src: "assets/vid-1.mp4", createdAt: 0 },
      { id: "aud-1", hash: "h3", name: "song.mp3", type: "audio", src: "assets/aud-1.mp3", createdAt: 0 },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({
        ok: true,
        blob: async () =>
          new Blob(["bytes"], { type: url.endsWith(".mp4") ? "video/mp4" : "image/png" }),
      })),
    );
    try {
      const socket = makeSocket();
      const { result } = renderHook(() =>
        useRadianceGeneration({ ...hookOptions(socket), assets }),
      );
      await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));
      act(() => {
        result.current.setParameter("size", "1024x1024");
        result.current.setReferenceResolution("fit");
        result.current.setReferences([
          { assetId: "img-1", mediaKind: "reference" },
          { assetId: "vid-1", mediaKind: "reference" },
          { assetId: "aud-1", mediaKind: "reference" },
        ]);
      });
      await act(async () => {
        await result.current.generate();
      });
      expect(mocks.prepareImageFit).toHaveBeenCalledTimes(1);
      expect(mocks.prepareImageFit.mock.calls[0][0].name).toBe("photo.png");
      expect(mocks.prepareImageFit.mock.calls[0][1]).toBe("1024x1024");
      expect(mocks.prepareVideoFit).toHaveBeenCalledTimes(1);
      expect(mocks.prepareVideoFit.mock.calls[0][0].name).toBe("clip.mp4");
      expect(mocks.prepareVideoFit.mock.calls[0][1]).toBe("1024x1024");
      expect(mocks.uploadAsset).toHaveBeenCalledWith(
        "project-1",
        "prepared_fit_1",
        expect.any(File),
        "fitted-photo.png",
      );
      expect(mocks.uploadAsset).toHaveBeenCalledWith(
        "project-1",
        "prepared_fit_2",
        expect.any(File),
        "fitted-clip.mp4",
      );
      expect(mocks.generate.mock.calls[0][0].references).toEqual([
        { assetId: "prepared_fit_1", mediaKind: "reference" },
        { assetId: "prepared_fit_2", mediaKind: "reference" },
        { assetId: "aud-1", mediaKind: "reference" },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps disk-backed references untouched and uploads nothing when referenceResolution is keep", async () => {
    const assets: Asset[] = [
      { id: "img-1", hash: "h1", name: "photo.png", type: "image", src: "assets/img-1.png", createdAt: 0 },
    ];
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration({ ...hookOptions(socket), assets }));
    await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));
    act(() => {
      result.current.setReferences([{ assetId: "img-1", mediaKind: "reference" }]);
    });
    await act(async () => {
      await result.current.generate();
    });
    expect(mocks.prepareImageFit).not.toHaveBeenCalled();
    expect(mocks.uploadAsset).not.toHaveBeenCalled();
    expect(mocks.generate.mock.calls[0][0].references).toEqual([
      { assetId: "img-1", mediaKind: "reference" },
    ]);
  });

  it("surfaces a model-list failure as connectionError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    mocks.listModels.mockRejectedValue(new Error("server unreachable"));
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));

    await waitFor(() => expect(result.current.connectionError).toBe("server unreachable"));
    expect(result.current.models).toEqual([]);
    vi.unstubAllGlobals();
  });
});
