import { waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Asset } from "../../../../types/Asset";
import type { RadianceGenerationController } from "../types";
import { generationSessionService } from "../../services/GenerationSessionService";
import {
  commitRadianceSession,
  createRadianceSessionPublication,
} from "../session";

const mocks = vi.hoisted(() => ({
  addLocalAsset: vi.fn(),
}));

vi.mock("../../../userAssets", () => ({
  addLocalAsset: mocks.addLocalAsset,
}));

function makeController(
  overrides: Record<string, unknown> = {},
): RadianceGenerationController {
  const controller = {
    selectedModel: "model-a",
    backendInstanceId: "instance-1",
    operation: "image",
    parameters: {},
    references: [],
    manifest: {
      model: "model-a",
      schema_version: 1,
      capabilities: {},
      parameters: [],
    },
    isLoading: false,
    isRefreshing: false,
    error: null,
    isGenerating: false,
    queue: { activeCount: 0, pendingCount: 0 },
    setPrompt: vi.fn(),
    setParameter: vi.fn(),
    setReferences: vi.fn((next: typeof controller.references) => {
      controller.references = next;
    }),
    ...overrides,
  } as unknown as RadianceGenerationController;
  return controller;
}

function makeAsset(id: string, type: Asset["type"] = "image"): Asset {
  return {
    id,
    hash: `hash-${id}`,
    name: id,
    type,
    src: `blob:${id}`,
    createdAt: 0,
  };
}

beforeEach(() => {
  mocks.addLocalAsset.mockReset();
});

describe("Radiance session contract", () => {
  it("retains an explicit null parameter value", () => {
    const controller = makeController({
      manifest: {
        model: "model-a",
        schema_version: 1,
        capabilities: {},
        parameters: [
          {
            name: "nullable",
            data_type: "string",
            required: false,
            advanced: false,
            depends_on: [],
            nullable: true,
            default: "default-value",
          },
        ],
      },
      parameters: { nullable: null },
    });

    const publication = createRadianceSessionPublication(controller, []);
    expect(
      publication.editableWidgets.find(
        (widget) => widget.target.widget === "nullable",
      )?.value,
    ).toBeNull();
  });

  it("preserves distinct reference media kinds", () => {
    const controller = makeController({
      references: [
        { assetId: "a", mediaKind: "keyframe" },
        { assetId: "b", mediaKind: "edit_image" },
        { assetId: "c", mediaKind: "mask" },
      ],
    });
    const publication = createRadianceSessionPublication(controller, [
      makeAsset("a"),
      makeAsset("b"),
      makeAsset("c"),
    ]);

    expect(
      publication.inputs
        .filter((input) => input.id !== "prompt")
        .map((input) => input.param),
    ).toEqual(["keyframe", "edit_image", "mask"]);
  });

  it("imports attach-capture media with its target kind and options", async () => {
    mocks.addLocalAsset.mockResolvedValue({ id: "captured-asset" });
    const controller = makeController();
    const capture = {
      kind: "frame",
      file: new File(["frame"], "frame.png", { type: "image/png" }),
      timelineSelection: {},
    } as never;

    commitRadianceSession(
      controller,
      {
        textInputs: new Map(),
        widgets: [],
        media: [
          {
            kind: "attach-capture",
            inputId: "141:keyframe",
            slotId: "141:keyframe:0",
            capture,
            itemOptions: [{ optionId: "audio", value: true }],
          },
        ],
      } as never,
      [],
    );

    await waitFor(() =>
      expect(controller.references).toEqual([
        {
          assetId: "captured-asset",
          mediaKind: "keyframe",
          options: { audio: true },
        },
      ]),
    );
    expect(controller.setReferences).toHaveBeenCalled();
  });

  it("preserves the target media kind when attaching a new asset", () => {
    const controller = makeController();

    commitRadianceSession(
      controller,
      {
        textInputs: new Map(),
        widgets: [],
        media: [
          {
            kind: "attach",
            inputId: "141:keyframe",
            slotId: "141:keyframe:0",
            assetId: "a",
            itemId: "media-a",
            moveTo: null,
            itemOptions: [],
          },
        ],
      } as never,
      [makeAsset("a")],
    );

    expect(controller.references).toEqual([
      { assetId: "a", mediaKind: "keyframe" },
    ]);
  });

  it("applies set-option to a reference", () => {
    const controller = makeController({
      references: [{ assetId: "a", mediaKind: "keyframe" }],
    });

    commitRadianceSession(
      controller,
      {
        textInputs: new Map(),
        widgets: [],
        media: [
          {
            kind: "set-option",
            inputId: "a:keyframe:0",
            slotId: "a:keyframe:0",
            optionId: "audio",
            value: true,
          },
        ],
      } as never,
      [makeAsset("a")],
    );

    expect(controller.references[0]?.options).toEqual({ audio: true });
    const publication = createRadianceSessionPublication(controller, [makeAsset("a")]);
    expect(
      publication.inputs.find((input) => input.id !== "prompt")?.media?.[0]?.options,
    ).toEqual({ audio: true });
  });

  it("does not bump workflow revision for value or reference edits", () => {
    const modelManifest = {
      model: "model-a",
      schema_version: 1,
      capabilities: {},
      parameters: [
        {
          name: "seed",
          data_type: "integer",
          required: false,
          advanced: false,
          depends_on: [],
        },
      ],
    } as const;
    const initial = makeController({ manifest: modelManifest });
    const unmount = generationSessionService.mount({
      commit: () => undefined,
      resolveAsset: () => null,
    });
    try {
      generationSessionService.publish(
        createRadianceSessionPublication(initial, []),
      );
      const workflowRevision =
        generationSessionService.getSnapshot()?.workflow.revision;
      const edited = makeController({
        manifest: modelManifest,
        parameters: { seed: 9 },
        references: [{ assetId: "a", mediaKind: "reference" }],
      });

      generationSessionService.publish(
        createRadianceSessionPublication(edited, [makeAsset("a")]),
      );

      expect(
        generationSessionService.getSnapshot()?.workflow.revision,
      ).toBe(workflowRevision);
    } finally {
      unmount();
    }
  });

  it("marks an unavailable model as not ready or submittable", () => {
    const controller = makeController({
      manifest: {
        model: "model-a",
        schema_version: 1,
        capabilities: {},
        parameters: [],
        model_load: { status: "unavailable" },
      },
    });

    const publication = createRadianceSessionPublication(controller, []);

    expect(publication.readiness.isReady).toBe(false);
    expect(publication.submission.canSubmit).toBe(false);
  });
});
