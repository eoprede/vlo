// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  RadianceCapabilityManifest,
  RadianceGenerationController,
  RadianceGenerationJob,
  RadianceParameterDefinition,
} from "../../radiance/types";
import { RadianceGenerationPanel } from "../RadianceGenerationPanel";
import { generationPanelSectionRegistry } from "../../services/GenerationPanelSectionRegistry";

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

function parameter(
  name: string,
  dataType: string,
  overrides: Partial<RadianceParameterDefinition> = {},
): RadianceParameterDefinition {
  return {
    name,
    data_type: dataType,
    api_field: name,
    required: false,
    advanced: false,
    depends_on: [],
    nullable: false,
    minimum: null,
    maximum: null,
    choices: [],
    ...overrides,
  };
}

function capabilityManifest(
  parameters: RadianceCapabilityManifest["parameters"],
  capabilities: Record<string, unknown> = {},
): RadianceCapabilityManifest {
  return {
    model: "model-a",
    schema_version: 1,
    capabilities,
    parameters,
  };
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

  it("does not duplicate core prompt controls", () => {
    render(
      <RadianceGenerationPanel
        controller={makeController({
          manifest: capabilityManifest([parameter("prompt", "string")]),
        })}
      />,
    );

    expect(screen.getAllByLabelText("Prompt")).toHaveLength(1);
  });

  it("evaluates prompt dependencies from the dedicated prompt", () => {
    render(
      <RadianceGenerationPanel
        controller={makeController({
          manifest: capabilityManifest([
            parameter("prompt", "string"),
            parameter("guidance", "number", { depends_on: ["prompt"] }),
          ]),
        })}
      />,
    );

    const promptFields = screen.getAllByLabelText("Prompt");
    fireEvent.change(promptFields[0], { target: { value: "a prompt" } });

    expect(screen.getByLabelText("Guidance")).toBeInTheDocument();
  });

  it("evaluates media dependencies from ordered references", () => {
    const mediaManifest = capabilityManifest([
      parameter("prompt", "string"),
      parameter("first_frame", "image"),
      parameter("guide", "string", { depends_on: ["first_frame"] }),
    ]);
    const { rerender } = render(
      <RadianceGenerationPanel
        controller={makeController({ manifest: mediaManifest, operation: "video" })}
      />,
    );
    expect(screen.queryByLabelText("Guide")).not.toBeInTheDocument();

    rerender(
      <RadianceGenerationPanel
        controller={makeController({
          manifest: mediaManifest,
          operation: "video",
          references: [{ assetId: "first-asset", mediaKind: "keyframe", position: "first" }],
        })}
      />,
    );

    expect(screen.getByLabelText("Guide")).toBeInTheDocument();
  });

  it("keeps default media pickers when only operation capabilities are declared", () => {
    const { container } = render(
      <RadianceGenerationPanel
        controller={makeController({
          manifest: capabilityManifest(
            [parameter("prompt", "string")],
            { imageGeneration: true, imageEditing: false },
          ),
        })}
      />,
    );

    expect(container.querySelector('[data-media-kind="reference"]')).not.toBeNull();
  });

  it("does not offer image generation for required video-only parameters", () => {
    const videoManifest = capabilityManifest([
      parameter("prompt", "string", { required: true }),
      parameter("first_frame", "string", { required: true }),
      parameter("guide", "string", { depends_on: ["first_frame"] }),
    ]);
    render(
      <RadianceGenerationPanel
        controller={makeController({ manifest: videoManifest, operation: "image" })}
      />,
    );

    fireEvent.mouseDown(screen.getByRole("combobox", { name: "Operation" }));
    expect(screen.queryByRole("option", { name: "Image generation" })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Video generation" })).toBeInTheDocument();
    expect(screen.queryByLabelText("First frame")).not.toBeInTheDocument();
  });

  it("keeps operations with defaulted required parameters", () => {
    const defaultedManifest = capabilityManifest([
      parameter("prompt", "string"),
      parameter("first_frame", "string", { required: true, default: "first.png" }),
      parameter("guide", "string", { depends_on: ["first_frame"] }),
    ]);
    render(
      <RadianceGenerationPanel
        controller={makeController({ manifest: defaultedManifest, operation: "image" })}
      />,
    );

    fireEvent.mouseDown(screen.getByRole("combobox", { name: "Operation" }));
    expect(screen.getByRole("option", { name: "Image generation" })).toBeInTheDocument();
  });

  it("derives operation and media availability from the manifest", () => {
    const availableManifest = capabilityManifest(
      [parameter("prompt", "string")],
      {
        imageGeneration: true,
        imageEditing: false,
        videoGeneration: true,
        keyframes: true,
        songGuide: false,
      },
    );
    const { container } = render(
      <RadianceGenerationPanel
        controller={makeController({ manifest: availableManifest, operation: "video" })}
      />,
    );

    fireEvent.mouseDown(screen.getByRole("combobox", { name: "Operation" }));
    expect(screen.queryByRole("option", { name: "Image editing" })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Video generation" })).toBeInTheDocument();
    expect(container.querySelector('[data-media-kind="keyframe"]')).not.toBeNull();
    expect(container.querySelector('[data-media-kind="song_guide"]')).toBeNull();
    expect(container.querySelector('[data-media-kind="mask"]')).toBeNull();
  });

  it("mounts registered extension hosts", () => {
    const renderHost = vi.fn(() => <div>Extension host</div>);
    const registration = generationPanelSectionRegistry.register({
      providerId: "example.host",
      contributionId: "host-section",
      render: renderHost,
    });
    try {
      render(<RadianceGenerationPanel controller={makeController()} />);
      expect(screen.getByText("Extension host")).toBeInTheDocument();
      expect(renderHost).toHaveBeenCalled();
    } finally {
      registration.dispose();
    }
  });
});
