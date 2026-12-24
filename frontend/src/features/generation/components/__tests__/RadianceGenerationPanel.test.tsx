// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  RadianceCapabilityManifest,
  RadianceGenerationController,
  RadianceGenerationJob,
  RadianceParameterDefinition,
} from "../../radiance/types";
import { RadianceGenerationPanel } from "../RadianceGenerationPanel";
import { generationPanelSectionRegistry } from "../../services/GenerationPanelSectionRegistry";
import { generationSessionService } from "../../services/GenerationSessionService";
import { useAssetStore } from "../../../userAssets";
import { extensionUiSlotRegistry } from "../../../extensions/ui/publicApi";
import type { Asset } from "../../../../types/Asset";

const dnd = vi.hoisted(() => ({
  active: null as null | { data: { current: Record<string, unknown> } },
  isOver: false,
  droppables: [] as Array<{ id: string; data: Record<string, unknown> }>,
  setNodeRef: vi.fn(),
}));

vi.mock("@dnd-kit/core", () => ({
  useDroppable: vi.fn((args: { id: string; data: Record<string, unknown> }) => {
    dnd.droppables.push(args);
    return { setNodeRef: dnd.setNodeRef, isOver: dnd.isOver };
  }),
  useDndContext: vi.fn(() => ({ active: dnd.active })),
}));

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
    preparedFiles: new Map(),
    referenceResolution: "keep",
    setPreparedFile: vi.fn(),
    setReferenceResolution: vi.fn(),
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
    connectionError: null,
    radianceBaseUrl: null,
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

function StagedDraft() {
  return <div>Staged draft section</div>;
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

function continuationManifest(): RadianceCapabilityManifest {
  return capabilityManifest([
    parameter("prompt", "string"),
    parameter("seed", "integer", { nullable: true }),
    parameter("continuation_id", "string", { nullable: true }),
    parameter("overlap_chunks", "integer", {
      minimum: 1,
      maximum: 3,
      default: 2,
      advanced: true,
    }),
  ]);
}

function generatedVideoAsset(): Asset {
  return {
    id: "generated-shot",
    hash: "hash",
    name: "Generated shot",
    type: "video",
    src: "blob:generated-shot",
    createdAt: 0,
    creationMetadata: {
      source: "generated",
      workflowName: "",
      inputs: [],
      radianceManifest: {
        provider: "radiance",
        model: "model-a",
        radiance_job_id: "job-42",
        submitted_parameters: { seed: 41 },
      },
    },
  };
}

function fileImportedVideoAsset(): Asset {
  return {
    id: "imported-shot",
    hash: "hash",
    name: "Imported shot",
    type: "video",
    src: "blob:imported-shot",
    createdAt: 0,
    creationMetadata: { source: "uploaded" },
  };
}

function dropOn(id: string, asset: Asset) {
  const found = [...dnd.droppables].reverse().find((entry) => entry.id === id);
  if (!found) throw new Error(`missing droppable ${id}`);
  const onDrop = found.data.onDrop as ((asset: Asset) => void) | undefined;
  if (!onDrop) throw new Error(`droppable ${id} has no onDrop`);
  act(() => onDrop(asset));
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
    jobs.push({
      ...jobs[0],
      generationId: "completed-1",
      status: "completed",
    });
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
    expect(
      screen.getByRole("button", { name: "Cancel completed-1" }),
    ).toBeInTheDocument();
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

  it("mounts drop-slot media grids instead of reference picker rows", () => {
    const asset: Asset = {
      id: "slot-asset",
      hash: "hash",
      name: "Slot start",
      type: "image",
      src: "blob:slot",
      createdAt: 0,
    };
    useAssetStore.setState({ assets: [asset] });
    try {
      render(
        <RadianceGenerationPanel
          controller={makeController({
            references: [{ assetId: "slot-asset", mediaKind: "reference" }],
          })}
        />,
      );
      expect(
        screen.getByTestId("radiance-slot-reference-image"),
      ).toBeInTheDocument();
      const tile = screen.getByTestId("radiance-media-tile");
      expect(tile).toHaveAttribute("data-media-kind", "reference");
      expect(screen.queryByTestId("reference-asset-picker")).not.toBeInTheDocument();
    } finally {
      useAssetStore.setState({ assets: [] });
    }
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

  it("mounts and publishes the production generation session", async () => {
    const asset: Asset = {
      id: "141",
      hash: "hash",
      name: "Start frame",
      type: "image",
      src: "blob:asset",
      createdAt: 0,
    };
    useAssetStore.setState({ assets: [asset] });
    const registration = generationPanelSectionRegistry.register({
      providerId: "example.draft",
      contributionId: "draft-section",
      render: () => <StagedDraft />,
    });
    try {
      render(
        <RadianceGenerationPanel
          controller={makeController({
            references: [{ assetId: "141", mediaKind: "reference" }],
          })}
        />,
      );
      await waitFor(() =>
        expect(screen.getAllByText("Start frame").length).toBeGreaterThan(0),
      );
      expect(
        generationSessionService.getSnapshot()?.inputs.some(
          (input) => input.id === "141:reference",
        ),
      ).toBe(true);
    } finally {
      registration.dispose();
      useAssetStore.setState({ assets: [] });
    }
  });

  it("preserves UI-only slots and registry-only section metadata", () => {
    const renderHost = vi.fn(() => <div>Selected host</div>);
    const providerRegistration = generationPanelSectionRegistry.register({
      providerId: "example.host",
      contributionId: "host-section",
      render: renderHost,
    });
    const uiScope = {
      extension: { id: "example.ui", version: "1.0.0" },
      signal: new AbortController().signal,
      own: <T,>(resource: T) => resource,
      report: vi.fn(),
    };
    const uiRegistration = extensionUiSlotRegistry
      .bind(uiScope)
      .registerComponent({
        id: "ui-only",
        apiVersion: 1,
        slot: "generation.section.prompts.after",
        kind: "trusted-react",
        component: () => <div>UI only</div>,
      });
    const unrelatedRegistration = extensionUiSlotRegistry
      .bind(uiScope)
      .registerComponent({
        id: "timeline-only",
        apiVersion: 1,
        slot: "timeline.toolbar",
        kind: "trusted-react",
        component: () => <div>Timeline only</div>,
      });
    try {
      render(<RadianceGenerationPanel controller={makeController()} />);
      expect(screen.getAllByText("UI only")).toHaveLength(1);
      expect(screen.queryByText("Timeline only")).not.toBeInTheDocument();
      expect(screen.getByText("Selected host")).toBeInTheDocument();
      expect(renderHost).toHaveBeenCalledTimes(1);
      expect(renderHost).toHaveBeenCalledWith(
        expect.objectContaining({
          sectionId: "host-section",
          workflowId: "model-a",
          config: {},
        }),
      );
    } finally {
      providerRegistration.dispose();
      uiRegistration.dispose();
      unrelatedRegistration.dispose();
    }
  });

  it("keeps UI-only anchors for non-renderable sections", () => {
    const uiRegistration = extensionUiSlotRegistry
      .bind({
        extension: { id: "example.ui", version: "1.0.0" },
        signal: new AbortController().signal,
        own: <T,>(resource: T) => resource,
        report: vi.fn(),
      })
      .registerComponent({
        id: "ui-only-anchor",
        apiVersion: 1,
        slot: "generation.section.prompts.after",
        kind: "trusted-react",
        component: () => <div>UI only</div>,
      });
    try {
      render(<RadianceGenerationPanel controller={makeController()} />);
      expect(screen.getAllByText("UI only")).toHaveLength(1);
    } finally {
      uiRegistration.dispose();
    }
  });

  it("clears a boolean control to an omitted value distinct from false", () => {
    const setParameter = vi.fn();
    const clearParameter = vi.fn();
    render(
      <RadianceGenerationPanel
        controller={makeController({
          setParameter,
          clearParameter,
          parameters: { enabled: false },
          manifest: capabilityManifest([
            parameter("enabled", "boolean"),
          ]),
        })}
      />,
    );

    fireEvent.click(screen.getByRole("switch", { name: "Enabled" }));
    expect(setParameter).toHaveBeenCalledWith("enabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Clear Enabled" }));
    expect(clearParameter).toHaveBeenCalledWith("enabled");
  });

  it("shows an unreachable-server state with an Open settings action instead of load-model buttons", () => {
    render(
      <RadianceGenerationPanel
        controller={makeController({
          manifest: null,
          connectionError: "server unreachable",
          radianceBaseUrl: "http://192.168.1.110:8000",
        })}
      />,
    );

    expect(
      screen.getByText(/Cannot reach the Radiance server at http:\/\/192\.168\.1\.110:8000/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open settings" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Load model / Refresh capabilities" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Refresh capabilities" }),
    ).not.toBeInTheDocument();
  });

  it("offers an explicit null action for nullable scalar controls", () => {
    const setParameter = vi.fn();
    render(
      <RadianceGenerationPanel
        controller={makeController({
          setParameter,
          manifest: capabilityManifest([
            parameter("enabled", "boolean", { nullable: true }),
            parameter("seed", "integer", { nullable: true }),
            parameter("note", "string", { nullable: true }),
          ]),
        })}
      />,
    );

    for (const [label, name] of [
      ["Enabled", "enabled"],
      ["Seed", "seed"],
      ["Note", "note"],
    ] as const) {
      fireEvent.click(screen.getByRole("button", { name: `Null ${label}` }));
      expect(setParameter).toHaveBeenCalledWith(name, null);
    }
  });

  it("renders a size parameter as preset chips, not a plain text box", () => {
    const setParameter = vi.fn();
    render(
      <RadianceGenerationPanel
        controller={makeController({
          setParameter,
          manifest: capabilityManifest([parameter("size", "size")]),
        })}
      />,
    );

    expect(screen.getByRole("button", { name: /16:9/ })).toBeInTheDocument();
    expect(screen.queryByLabelText("Size")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("textbox", { name: "Size" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /16:9/ }));
    fireEvent.click(screen.getByRole("button", { name: /1024/ }));
    expect(setParameter).toHaveBeenLastCalledWith("size", "1024x576");
  });

  it("commits Custom size text verbatim through the size picker", () => {
    const setParameter = vi.fn();
    render(
      <RadianceGenerationPanel
        controller={makeController({
          setParameter,
          manifest: capabilityManifest([parameter("size", "size")]),
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Custom…" }));
    const field = screen.getByLabelText("Custom size");
    fireEvent.change(field, { target: { value: "777x999" } });
    fireEvent.blur(field);

    expect(setParameter).toHaveBeenLastCalledWith("size", "777x999");
  });

  it("lists only the supplied choices for a size parameter with choices", () => {
    const setParameter = vi.fn();
    render(
      <RadianceGenerationPanel
        controller={makeController({
          setParameter,
          manifest: capabilityManifest([
            parameter("size", "size", { choices: ["512x512", "1024x576"] }),
          ]),
        })}
      />,
    );

    expect(screen.queryByRole("button", { name: /16:9/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "1024x576" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "1024x576" }));
    expect(setParameter).toHaveBeenCalledWith("size", "1024x576");
  });

  it("renders min/max parameters as a slider with a custom override that commits numbers", () => {
    const setParameter = vi.fn();
    render(
      <RadianceGenerationPanel
        controller={makeController({
          setParameter,
          manifest: capabilityManifest([
            parameter("steps", "integer", { minimum: 1, maximum: 10 }),
          ]),
        })}
      />,
    );

    expect(screen.getByRole("slider", { name: "Steps" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Steps" })).not.toBeInTheDocument();
    const custom = screen.getByLabelText("Custom Steps");
    fireEvent.change(custom, { target: { value: "7" } });
    fireEvent.blur(custom);
    expect(setParameter).toHaveBeenCalledWith("steps", 7);
  });

  it("renders a choices parameter as a labeled select", () => {
    const setParameter = vi.fn();
    render(
      <RadianceGenerationPanel
        controller={makeController({
          setParameter,
          manifest: capabilityManifest([
            parameter("quality", "string", { choices: ["low", "high"] }),
          ]),
        })}
      />,
    );

    fireEvent.mouseDown(screen.getByRole("combobox", { name: "Quality" }));
    fireEvent.click(screen.getByRole("option", { name: "high" }));
    expect(setParameter).toHaveBeenCalledWith("quality", "high");
  });

  it("offers Reference resolution keep/fit in Advanced", () => {
    const setReferenceResolution = vi.fn();
    render(
      <RadianceGenerationPanel
        controller={makeController({ setReferenceResolution })}
      />,
    );
    expect(
      screen.queryByRole("combobox", { name: "Reference resolution" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Advanced/ }));
    fireEvent.mouseDown(screen.getByRole("combobox", { name: "Reference resolution" }));
    expect(screen.getByRole("option", { name: "Keep original" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Fit to output size" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "Fit to output size" }));
    expect(setReferenceResolution).toHaveBeenCalledWith("fit");
  });

  it("hides Advanced parameters until the Accordion opens", () => {
    render(<RadianceGenerationPanel controller={makeController()} />);

    expect(
      screen.queryByRole("slider", { name: "Guidance" }),
    ).not.toBeInTheDocument();
    const summary = screen.getByRole("button", { name: /Advanced/ });
    expect(summary).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(summary);

    expect(summary).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("slider", { name: "Guidance" })).toBeInTheDocument();
  });

  it("orders sections Model/Operation, Prompt, Media, Parameters, Advanced, Generate, Queue", () => {
    const { container } = render(
      <RadianceGenerationPanel
        controller={makeController({
          manifest: capabilityManifest([
            parameter("size", "size"),
            parameter("steps", "integer", { minimum: 1, maximum: 10 }),
            parameter("guidance", "number", {
              advanced: true,
              minimum: 0,
              maximum: 20,
            }),
          ]),
        })}
      />,
    );

    const order = [
      "Model and operation",
      "Prompt",
      "Media slots",
      "Parameters",
      "Advanced",
      "Queue and jobs",
    ].map((text) => screen.getAllByText(text)[0]);
    const generate = screen.getByRole("button", { name: "Generate" });
    for (let index = 1; index < order.length; index += 1) {
      expect(
        order[index - 1].compareDocumentPosition(order[index]) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    expect(
      order[4].compareDocumentPosition(generate) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      generate.compareDocumentPosition(order[5]) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(container.querySelector('[data-testid="radiance-generation-panel"]')).not.toBeNull();
  });

  it("shows an extends slot for video operations with continuation support", () => {
    dnd.droppables = [];
    render(
      <RadianceGenerationPanel
        controller={makeController({
          manifest: continuationManifest(),
          operation: "video",
        })}
      />,
    );

    expect(screen.getByTestId("radiance-slot-extends")).toBeInTheDocument();
    expect(screen.getByText("Extends")).toBeInTheDocument();
  });

  it("hides the extends slot for non-video operations and manifests without continuation", () => {
    dnd.droppables = [];
    const { rerender } = render(
      <RadianceGenerationPanel
        controller={makeController({
          manifest: continuationManifest(),
          operation: "image",
        })}
      />,
    );
    expect(screen.queryByTestId("radiance-slot-extends")).not.toBeInTheDocument();

    rerender(
      <RadianceGenerationPanel
        controller={makeController({
          manifest: capabilityManifest([parameter("prompt", "string")]),
          operation: "video",
        })}
      />,
    );
    expect(screen.queryByTestId("radiance-slot-extends")).not.toBeInTheDocument();
  });

  it("drops a generated video into extends, setting continuation, overlap, and seed + 1", () => {
    const setParameter = vi.fn();
    useAssetStore.setState({ assets: [generatedVideoAsset()] });
    dnd.droppables = [];
    try {
      render(
        <RadianceGenerationPanel
          controller={makeController({
            manifest: continuationManifest(),
            operation: "video",
            setParameter,
          })}
        />,
      );

      dropOn("radiance-slot-extends", generatedVideoAsset());

      expect(setParameter).toHaveBeenCalledWith("continuation_id", "job-42");
      expect(setParameter).toHaveBeenCalledWith("overlap_chunks", 2);
      expect(setParameter).toHaveBeenCalledWith("seed", 42);
    } finally {
      useAssetStore.setState({ assets: [] });
    }
  });

  it("refuses a file-imported video in extends with a no latent retained note", () => {
    const setParameter = vi.fn();
    useAssetStore.setState({ assets: [fileImportedVideoAsset()] });
    dnd.droppables = [];
    try {
      render(
        <RadianceGenerationPanel
          controller={makeController({
            manifest: continuationManifest(),
            operation: "video",
            setParameter,
          })}
        />,
      );

      dropOn("radiance-slot-extends", fileImportedVideoAsset());

      expect(setParameter).not.toHaveBeenCalled();
      expect(screen.getByText(/no latent retained/i)).toBeInTheDocument();
    } finally {
      useAssetStore.setState({ assets: [] });
    }
  });

  it("shows the extended asset and clearing the slot removes continuation_id", () => {
    const clearParameter = vi.fn();
    useAssetStore.setState({ assets: [generatedVideoAsset()] });
    dnd.droppables = [];
    try {
      render(
        <RadianceGenerationPanel
          controller={makeController({
            manifest: continuationManifest(),
            operation: "video",
            parameters: { continuation_id: "job-42", overlap_chunks: 2 },
            clearParameter,
          })}
        />,
      );

      expect(screen.getByText("Generated shot")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Clear extends" }));

      expect(clearParameter).toHaveBeenCalledWith("continuation_id");
    } finally {
      useAssetStore.setState({ assets: [] });
    }
  });
});
