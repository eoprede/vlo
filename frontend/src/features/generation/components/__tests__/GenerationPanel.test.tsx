// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GenerationPanel } from "../../GenerationPanel";
import { useRadianceGeneration } from "../../hooks/useRadianceGeneration";
import { generationPanelSectionRegistry } from "../../services/GenerationPanelSectionRegistry";
import type { RadianceGenerationController } from "../../radiance/types";

vi.mock("../../hooks/useRadianceGeneration", () => ({
  useRadianceGeneration: vi.fn(),
}));

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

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

describe("GenerationPanel workflow rules", () => {
  it("loads the selected workflow into the production extension host", async () => {
    vi.mocked(useRadianceGeneration).mockReturnValue(makeController());
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/workflows")) {
        return Promise.resolve(
          jsonResponse([{ id: "selected.json", name: "Selected workflow" }]),
        );
      }
      if (url.includes("/workflows/selected.json/rules")) {
        return Promise.resolve(
          jsonResponse({
            workflow_id: "selected.json",
            rules: {
              version: 3,
              sections: [
                {
                  id: "prompts",
                  title: "Loaded workflow section",
                  order: 7,
                  extension: {
                    extension_id: "example.host",
                    contribution_id: "host-section",
                    config: { answer: 42 },
                  },
                },
              ],
            },
            warnings: [],
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected request: ${url}`));
    });
    vi.stubGlobal("fetch", fetchMock);
    const renderHost = vi.fn(() => <div>Production host</div>);
    const registration = generationPanelSectionRegistry.register({
      providerId: "example.host",
      contributionId: "host-section",
      render: renderHost,
    });

    try {
      render(<GenerationPanel />);
      const workflowSelect = await screen.findByRole("combobox", {
        name: "Workflow",
      });
      await waitFor(() => expect(workflowSelect).toBeEnabled());
      fireEvent.mouseDown(workflowSelect);
      fireEvent.click(
        await screen.findByRole("option", { name: "Selected workflow" }),
      );

      expect(
        await screen.findByText("Loaded workflow section"),
      ).toBeInTheDocument();
      await waitFor(() =>
        expect(renderHost).toHaveBeenCalledWith(
          expect.objectContaining({
            sectionId: "prompts",
            workflowId: "selected.json",
            config: { answer: 42 },
          }),
        ),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/workflows/selected.json/rules"),
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
    } finally {
      registration.dispose();
    }
  });
});
