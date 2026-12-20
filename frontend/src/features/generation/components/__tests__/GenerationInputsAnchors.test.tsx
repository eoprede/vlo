// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { extensionUiSlotRegistry } from "../../../extensions/ui/publicApi";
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
});
