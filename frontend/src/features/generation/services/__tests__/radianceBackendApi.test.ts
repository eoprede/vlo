import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockResponse, stubFetch } from "../../../../testUtils/fetch";
import type { GenerationJobOutput } from "../../types";
import type { RadianceGenerationRequest } from "../../radiance/types";
import { parseGenerationDeliveryMessage } from "../generationDeliveryApi";
import {
  fetchRadianceOutputAsFile,
  generateRadiance,
  getRadianceCapabilities,
  getRadianceJobs,
} from "../radianceBackendApi";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("radianceBackendApi contracts", () => {
  it("preserves capability aliases and explicit defaults", async () => {
    const fetchMock = stubFetch(createMockResponse({
      json: {
        model: "model-a",
        schema_version: 1,
        capabilities: {},
        parameters: [
          { name: "cfg", data_type: "number", api_field: "guidance_scale", default: 0 },
        ],
      },
    }));

    const manifest = await getRadianceCapabilities("model-a");

    expect(manifest.parameters[0]).toMatchObject({
      name: "cfg",
      api_field: "guidance_scale",
      default: 0,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/radiance/capabilities?model=model-a",
      expect.objectContaining({ signal: undefined }),
    );
  });

  it("sends capability names and parses queued delivery events", async () => {
    const request: RadianceGenerationRequest = {
      model: "model-a",
      prompt: "hello",
      operation: "image",
      parameters: { cfg: 0 },
      references: [],
      projectId: "project-1",
      generationId: "generation-1",
      clientSubmissionId: "submission-1",
      overriddenParameters: { cfg: 0 },
      capabilityManifestVersion: 1,
    };
    const payload = {
      generation_id: "generation-1",
      status: "queued",
      job_id: null,
      events: [{ generation_id: "generation-1", status: "queued", event: "queued", data: {} }],
      queue: { active: [], pending: [], active_count: 0, pending_count: 0 },
      instance_id: "instance-1",
    };
    const fetchMock = stubFetch(createMockResponse({ json: payload }));

    await expect(generateRadiance(request)).resolves.toEqual(payload);

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(init.body))).toMatchObject({
      parameters: { cfg: 0 },
      overriddenParameters: { cfg: 0 },
    });
  });

  it("returns backend-shaped job snapshots and delivery events", async () => {
    const payload = {
      instance_id: "instance-1",
      jobs: [
        {
          generation_id: "generation-1",
          job_id: "radiance-1",
          status: "running",
          manifest: {
            project_id: "project-1",
            media_metadata: {
              outputs: [{ filename: "result.mp4", path: "/tmp/result.mp4" }],
            },
          },
        },
      ],
      queue: { active: [], pending: [], active_count: 0, pending_count: 0 },
    };
    stubFetch(createMockResponse({ json: payload }));

    await expect(getRadianceJobs()).resolves.toEqual(payload);
    expect(parseGenerationDeliveryMessage(JSON.stringify({
      type: "radiance_event",
      data: {
        generation_id: "generation-1",
        status: "succeeded",
        data: { filename: "result.mp4", path: "/tmp/result.mp4" },
      },
    }))).toMatchObject({
      type: "radiance_event",
      data: { generation_id: "generation-1", status: "succeeded" },
    });
  });

  it("downloads provider outputs through a VLO URL", async () => {
    const output: GenerationJobOutput = {
      filename: "result.png",
      subfolder: "",
      type: "radiance",
      viewUrl: "http://192.168.1.110:8000/v1/images/result.png",
    };
    const fetchMock = stubFetch(createMockResponse({
      blob: new Blob(["image"], { type: "image/png" }),
    }));

    const file = await fetchRadianceOutputAsFile(output, "generation-1");

    expect(fetchMock).toHaveBeenCalledWith("/radiance/outputs/generation-1/result.png");
    expect(file).toMatchObject({ name: "result.png", type: "image/png" });
  });

  it("surfaces FastAPI detail errors", async () => {
    stubFetch(createMockResponse({
      status: 409,
      text: JSON.stringify({ detail: "queue full" }),
    }));

    await expect(getRadianceJobs()).rejects.toThrow(
      "Radiance job list failed: queue full",
    );
  });
});
