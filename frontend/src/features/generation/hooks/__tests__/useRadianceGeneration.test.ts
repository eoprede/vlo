// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GenerationDeliveryWebSocket } from "../../services/GenerationDeliveryWebSocket";
import type {
  RadianceCapabilityManifest,
  RadianceGenerationJob,
} from "../../radiance/types";
import { useRadianceGeneration } from "../useRadianceGeneration";

const mocks = vi.hoisted(() => ({
  listModels: vi.fn(),
  getCapabilities: vi.fn(),
  refreshCapabilities: vi.fn(),
  generate: vi.fn(),
  getJobs: vi.fn(),
  cancel: vi.fn(),
  uploadAsset: vi.fn(),
}));

vi.mock("../../services/radianceBackendApi", () => ({
  RADIANCE_BACKEND_INSTANCE_STORAGE_KEY: "vlo.radiance.backendInstanceId",
  listRadianceModels: mocks.listModels,
  getRadianceCapabilities: mocks.getCapabilities,
  refreshRadianceCapabilities: mocks.refreshCapabilities,
  generateRadiance: mocks.generate,
  getRadianceJobs: mocks.getJobs,
  cancelRadianceGeneration: mocks.cancel,
  uploadRadianceAsset: mocks.uploadAsset,
}));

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
  mocks.cancel.mockImplementation(async (generationId: string) => ({
    generation_id: generationId,
    status: "cancelled",
  }));
  mocks.uploadAsset.mockResolvedValue({ uploaded: true });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("useRadianceGeneration", () => {
  it("builds requests from capabilities with explicit values and ordered asset IDs", async () => {
    const socket = makeSocket();
    const { result } = renderHook(() => useRadianceGeneration(hookOptions(socket)));

    await waitFor(() => expect(result.current.manifest?.model).toBe("model-a"));
    act(() => {
      result.current.setPrompt("a prompt");
      result.current.setParameter("seed", 0);
      result.current.setParameter("enabled", false);
      result.current.setParameter("note", null);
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
});
