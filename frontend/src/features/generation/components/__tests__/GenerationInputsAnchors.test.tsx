// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { extensionUiSlotRegistry } from "../../../extensions/ui/publicApi";
import { generationPanelSectionRegistry } from "../../services/GenerationPanelSectionRegistry";
import { GenerationInputs } from "../GenerationInputs";

describe("GenerationInputs extension anchors", () => {
  it("emits anchors for selected sections without renderable content", () => {
    const registration = extensionUiSlotRegistry
      .bind({
        extension: { id: "example.ui", version: "1.0.0" },
        signal: new AbortController().signal,
        own: <T,>(resource: T) => resource,
        report: vi.fn(),
      })
      .registerComponent({
        id: "empty-section-anchor",
        apiVersion: 1,
        slot: "generation.section.empty_section.after",
        kind: "trusted-react",
        component: () => <div>Anchor contribution</div>,
      });

    try {
      render(
        <GenerationInputs
          inputs={[]}
          sections={[{ id: "empty_section", title: "Empty section" }]}
          workflowId={null}
          textValues={{}}
          onTextValueCommit={vi.fn()}
          mediaInputs={{}}
          onInputDrop={vi.fn()}
          onExternalInputDrop={vi.fn()}
          onInputClear={vi.fn()}
          onSwapMediaInputs={vi.fn()}
          onMoveMediaInput={vi.fn()}
          onToggleMediaInputOption={vi.fn()}
          onClickSelect={vi.fn()}
          widgetInputs={[]}
          widgetValues={{}}
          randomizeToggles={{}}
          onWidgetChange={vi.fn()}
          onToggleRandomize={vi.fn()}
        />,
      );

      expect(screen.getByText("Anchor contribution")).toBeInTheDocument();
    } finally {
      registration.dispose();
    }
  });

  it("orders anchors for empty sections with renderable workflow sections", () => {
    const uiScope = {
      extension: { id: "example.ui", version: "1.0.0" },
      signal: new AbortController().signal,
      own: <T,>(resource: T) => resource,
      report: vi.fn(),
    };
    const earlyRegistration = extensionUiSlotRegistry
      .bind(uiScope)
      .registerComponent({
        id: "early-empty-anchor",
        apiVersion: 1,
        slot: "generation.section.empty_early.after",
        kind: "trusted-react",
        component: () => <div>Early anchor</div>,
      });
    const laterRegistration = extensionUiSlotRegistry
      .bind(uiScope)
      .registerComponent({
        id: "later-section-anchor",
        apiVersion: 1,
        slot: "generation.section.later_section.after",
        kind: "trusted-react",
        component: () => <div>Later anchor</div>,
      });
    const providerRegistration = generationPanelSectionRegistry.register({
      providerId: "example.host",
      contributionId: "later-host",
      render: () => <div>Later host</div>,
    });

    try {
      render(
        <GenerationInputs
          inputs={[]}
          sections={[
            {
              id: "later_section",
              order: 2,
              extension: {
                extension_id: "example.host",
                contribution_id: "later-host",
                config: {},
              },
            },
            { id: "empty_early", order: 1 },
          ]}
          workflowId={null}
          textValues={{}}
          onTextValueCommit={vi.fn()}
          mediaInputs={{}}
          onInputDrop={vi.fn()}
          onExternalInputDrop={vi.fn()}
          onInputClear={vi.fn()}
          onSwapMediaInputs={vi.fn()}
          onMoveMediaInput={vi.fn()}
          onToggleMediaInputOption={vi.fn()}
          onClickSelect={vi.fn()}
          widgetInputs={[]}
          widgetValues={{}}
          randomizeToggles={{}}
          onWidgetChange={vi.fn()}
          onToggleRandomize={vi.fn()}
        />,
      );

      const earlyAnchor = screen.getByText("Early anchor");
      const laterAnchor = screen.getByText("Later anchor");
      expect(
        earlyAnchor.compareDocumentPosition(laterAnchor) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    } finally {
      providerRegistration.dispose();
      laterRegistration.dispose();
      earlyRegistration.dispose();
    }
  });
});
