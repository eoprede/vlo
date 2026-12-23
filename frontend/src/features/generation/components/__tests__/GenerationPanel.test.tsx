// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GenerationPanel } from "../../GenerationPanel";
import { useRadianceGeneration } from "../../hooks/useRadianceGeneration";
import { generationPanelSectionRegistry } from "../../services/GenerationPanelSectionRegistry";
import type { RadianceGenerationController } from "../../radiance/types";

vi.mock("../../hooks/useRadianceGeneration", () => ({
  useRadianceGeneration: vi.fn(),
}));

function makeController(): RadianceGenerationController {
  return {
    models: [{ id: "model-a" }],
    selectedModel: "model-a",
    manifest: null,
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
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("GenerationPanel", () => {
  it("renders the Radiance panel directly with no workflow select", () => {
    vi.mocked(useRadianceGeneration).mockReturnValue(makeController());
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    render(<GenerationPanel />);

    expect(screen.queryByRole("combobox", { name: "Workflow" })).not.toBeInTheDocument();
    expect(screen.getByTestId("radiance-generation-panel")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Model" })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("mounts registry-only extension sections without workflow rules", async () => {
    vi.mocked(useRadianceGeneration).mockReturnValue(makeController());
    const renderHost = vi.fn(() => <div>Registry host</div>);
    const registration = generationPanelSectionRegistry.register({
      providerId: "example.host",
      contributionId: "host-section",
      render: renderHost,
    });

    try {
      render(<GenerationPanel />);

      expect(await screen.findByText("Registry host")).toBeInTheDocument();
      await waitFor(() =>
        expect(renderHost).toHaveBeenCalledWith(
          expect.objectContaining({
            sectionId: "host-section",
            workflowId: "model-a",
            config: {},
          }),
        ),
      );
    } finally {
      registration.dispose();
    }
  });
});
