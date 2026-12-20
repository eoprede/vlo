// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  RadianceCapabilityManifest,
  RadianceGenerationController,
  RadianceGenerationJob,
} from "../../radiance/types";
import { RadianceGenerationPanel } from "../RadianceGenerationPanel";

const manifest: RadianceCapabilityManifest = {
  model: "model-a",
  schema_version: 1,
  capabilities: {},
  parameters: [
    {
      name: "steps",
      data_type: "integer",
      api_field: "steps",
      required: false,
      advanced: false,
      depends_on: [],
      nullable: false,
      minimum: 1,
      maximum: 10,
      choices: [],
    },
    {
      name: "guidance",
      data_type: "number",
      api_field: "guidance",
      required: false,
      advanced: true,
      depends_on: [],
      nullable: false,
      minimum: 0,
      maximum: 20,
      choices: [],
    },
  ],
};

function makeController(
  overrides: Record<string, unknown> = {},
): RadianceGenerationController {
  return {
    models: [{ id: "model-a" }, { id: "model-b" }],
    selectedModel: "model-a",
    manifest,
    operation: "image",
    prompt: "",
    parameters: {},
    overriddenParameters: {},
    references: [],
    queue: {
      active: [],
      pending: [],
      activeCount: 0,
      pendingCount: 0,
      maxActive: 1,
      maxPending: 8,
      instanceId: null,
    },
    jobs: [],
    activeJob: null,
    backendInstanceId: null,
    isLoading: false,
    isRefreshing: false,
    isGenerating: false,
    error: null,
    selectModel: vi.fn(),
    setOperation: vi.fn(),
    setPrompt: vi.fn(),
    setParameter: vi.fn(),
    clearParameter: vi.fn(),
    setReferences: vi.fn(),
    refreshCapabilities: vi.fn(),
    generate: vi.fn(),
    cancel: vi.fn(),
    cancelActive: vi.fn(),
    refreshQueue: vi.fn(),
    ...overrides,
  } as RadianceGenerationController;
}

describe("RadianceGenerationPanel", () => {
  it("renders capability-driven controls and groups advanced controls", () => {
    render(<RadianceGenerationPanel controller={makeController()} />);

    expect(screen.getByLabelText("Steps")).toBeInTheDocument();
    expect(screen.queryByLabelText("Guidance")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByLabelText("Guidance")).toBeInTheDocument();
  });

  it("shows an explicit capability loading state", () => {
    render(
      <RadianceGenerationPanel
        controller={makeController({ manifest: null, isLoading: true })}
      />,
    );

    expect(screen.getByText("Loading capabilities…")).toBeInTheDocument();
  });

  it("invalidates stale controls when the selected model changes", () => {
    const { rerender } = render(
      <RadianceGenerationPanel controller={makeController()} />,
    );
    expect(screen.getByLabelText("Steps")).toBeInTheDocument();

    rerender(
      <RadianceGenerationPanel
        controller={makeController({ selectedModel: "model-b", manifest: null })}
      />,
    );

    expect(screen.queryByLabelText("Steps")).not.toBeInTheDocument();
    expect(screen.getByText(/Capabilities unavailable for model-b/)).toBeInTheDocument();
  });

  it("offers an explicit cold-model refresh when capabilities are unavailable", () => {
    const refreshCapabilities = vi.fn();
    render(
      <RadianceGenerationPanel
        controller={makeController({ manifest: null, refreshCapabilities })}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Load model / Refresh capabilities" }),
    );
    expect(refreshCapabilities).toHaveBeenCalledWith({ loadModel: true });
  });

  it("keeps controls unavailable when the backend reports a cold model", () => {
    render(
      <RadianceGenerationPanel
        controller={makeController({
          manifest: { ...manifest, model_load: { status: "unavailable" } },
        })}
      />,
    );

    expect(screen.queryByLabelText("Steps")).not.toBeInTheDocument();
    expect(screen.getByText("Model status: unavailable")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Generate" })).toBeDisabled();
  });

  it("reports queue status and cancels queued and active requests", () => {
    const cancel = vi.fn();
    const jobs: RadianceGenerationJob[] = [
      {
        generationId: "active-1",
        jobId: "radiance-1",
        status: "running",
        progress: 25,
        error: null,
        operation: "video",
        model: "model-a",
        createdAt: 0,
        updatedAt: 0,
        outputs: [],
      },
      {
        generationId: "queued-1",
        jobId: null,
        status: "queued",
        progress: 0,
        error: null,
        operation: "image",
        model: "model-a",
        createdAt: 1,
        updatedAt: 1,
        outputs: [],
      },
    ];
    render(
      <RadianceGenerationPanel
        controller={makeController({
          jobs,
          activeJob: jobs[0],
          cancel,
          queue: {
            active: [jobs[0]],
            pending: [jobs[1]],
            activeCount: 1,
            pendingCount: 1,
            maxActive: 1,
            maxPending: 8,
            instanceId: "instance-1",
          },
        })}
      />,
    );

    expect(screen.getByTestId("radiance-queue-status")).toHaveTextContent(
      "1 active / 1 pending",
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel active-1" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel queued-1" }));
    expect(cancel).toHaveBeenNthCalledWith(1, "active-1");
    expect(cancel).toHaveBeenNthCalledWith(2, "queued-1");
  });
});
