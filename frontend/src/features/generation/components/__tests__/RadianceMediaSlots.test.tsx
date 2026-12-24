// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Asset } from "../../../../types/Asset";
import { useAssetStore } from "../../../userAssets";
import type {
  RadianceCapabilityManifest,
  RadianceReferenceInput,
} from "../../radiance/types";
import {
  acceptsAssetForSlot,
  RadianceMediaSlots,
} from "../RadianceMediaSlots";

const dnd = vi.hoisted(() => ({
  active: null as null | { data: { current: Record<string, unknown> } },
  isOver: false,
  droppables: [] as Array<{ id: string; data: Record<string, unknown> }>,
  setNodeRef: vi.fn(),
}));

vi.mock("../../radiance/mediaPrep", () => ({
  makePreparedAssetId: () => "prepared_test_1",
}));

vi.mock("@dnd-kit/core", () => ({
  useDroppable: vi.fn((args: { id: string; data: Record<string, unknown> }) => {
    dnd.droppables.push(args);
    return { setNodeRef: dnd.setNodeRef, isOver: dnd.isOver };
  }),
  useDndContext: vi.fn(() => ({ active: dnd.active })),
}));

function makeAsset(
  id: string,
  name: string,
  type: Asset["type"],
): Asset {
  return { id, hash: id, name, type, src: `blob:${id}`, createdAt: 0 };
}

const assets: Asset[] = [
  makeAsset("img-1", "First", "image"),
  makeAsset("img-2", "Second", "image"),
  makeAsset("img-3", "Third", "image"),
  makeAsset("vid-1", "Clip", "video"),
  makeAsset("aud-1", "Song", "audio"),
  makeAsset("lut-1", "Grade", "lut"),
];

const manifest: RadianceCapabilityManifest = {
  model: "minimax-h3",
  schema_version: 1,
  capabilities: {},
  parameters: [
    { name: "prompt", data_type: "string", required: true },
    { name: "ref_image", data_type: "reference", maximum: 9 },
    { name: "ref_video", data_type: "video", maximum: 4 },
    { name: "ref_audio", data_type: "audio", maximum: 2 },
    { name: "guide_audio", data_type: "audio" },
    { name: "first_frame", data_type: "image" },
    { name: "input_reference", data_type: "image" },
  ],
};

function renderSlots(
  overrides: Partial<
    React.ComponentProps<typeof RadianceMediaSlots>
  > = {},
) {
  const props = {
    manifest,
    operation: "video" as const,
    references: [] as RadianceReferenceInput[],
    onChange: vi.fn(),
    ...overrides,
  };
  return { ...render(<RadianceMediaSlots {...props} />), props };
}

function droppable(id: string) {
  const found = dnd.droppables.find((entry) => entry.id === id);
  if (!found) throw new Error(`missing droppable ${id}`);
  return found;
}

function dropOn(id: string, asset: Asset) {
  const onDrop = droppable(id).data.onDrop as ((asset: Asset) => void) | undefined;
  if (!onDrop) throw new Error(`droppable ${id} has no onDrop`);
  act(() => onDrop(asset));
}

beforeEach(() => {
  vi.clearAllMocks();
  dnd.active = null;
  dnd.isOver = false;
  dnd.droppables = [];
  useAssetStore.setState({ assets });
});

afterEach(() => {
  useAssetStore.setState({ assets: [] });
});

describe("RadianceMediaSlots", () => {
  it("renders one labeled grid per reference slot with count/limit headers", () => {
    renderSlots();

    expect(screen.getByText("Reference images")).toBeInTheDocument();
    expect(screen.getByText("Reference videos")).toBeInTheDocument();
    expect(screen.getByText("Reference audio")).toBeInTheDocument();
    expect(screen.getByText("Keyframes")).toBeInTheDocument();
    expect(screen.getByText("Song guide")).toBeInTheDocument();
    expect(screen.getByText("Edit images")).toBeInTheDocument();
    expect(screen.getByText("0 / 9")).toBeInTheDocument();
    expect(screen.getByText("0 / 4")).toBeInTheDocument();
    expect(screen.getByText("0 / 2")).toBeInTheDocument();

    expect(droppable("radiance-slot-reference-image").data.type).toBe("asset-slot");
    expect(droppable("radiance-slot-reference-video").data.type).toBe("asset-slot");
    expect(droppable("radiance-slot-reference-audio").data.type).toBe("asset-slot");
    expect(droppable("radiance-slot-keyframe-any").data.type).toBe("asset-slot");
    expect(droppable("radiance-slot-song_guide-any").data.type).toBe("asset-slot");
    expect(droppable("radiance-slot-edit_image-any").data.type).toBe("asset-slot");
  });

  it("accepts an image dropped on the image-reference slot", () => {
    const { props } = renderSlots();

    dropOn("radiance-slot-reference-image", assets[0]);

    expect(props.onChange).toHaveBeenCalledWith([
      { assetId: "img-1", mediaKind: "reference" },
    ]);
  });

  it("opens the frame picker for a video dropped on the image-reference slot", async () => {
    const png = new File(["png"], "captured.png", { type: "image/png" });
    const captureFrame = vi.fn(async () => png);
    const onPreparedFile = vi.fn();
    const { props } = renderSlots({ captureFrame, onPreparedFile });

    dropOn("radiance-slot-reference-image", assets[3]);

    expect(props.onChange).not.toHaveBeenCalled();
    expect(screen.getByText("Capture frame from Clip")).toBeInTheDocument();
    expect(screen.getByTestId("frame-picker-video")).toHaveAttribute("src", "blob:vid-1");

    fireEvent.click(screen.getByRole("button", { name: "Capture" }));

    await waitFor(() => expect(props.onChange).toHaveBeenCalled());
    expect(captureFrame).toHaveBeenCalledWith(assets[3], 0);
    expect(onPreparedFile).toHaveBeenCalledWith("prepared_test_1", png);
    expect(props.onChange).toHaveBeenCalledWith([
      { assetId: "prepared_test_1", mediaKind: "reference" },
    ]);
  });

  it("captures a frame from a reference-video tile and replaces its reference", async () => {
    const png = new File(["png"], "captured.png", { type: "image/png" });
    const captureFrame = vi.fn(async () => png);
    const onPreparedFile = vi.fn();
    const { props } = renderSlots({
      references: [{ assetId: "vid-1", mediaKind: "reference" }],
      captureFrame,
      onPreparedFile,
    });

    fireEvent.click(screen.getByRole("button", { name: "Capture frame…" }));
    fireEvent.click(screen.getByRole("button", { name: "Capture" }));

    await waitFor(() => expect(props.onChange).toHaveBeenCalled());
    expect(onPreparedFile).toHaveBeenCalledWith("prepared_test_1", png);
    expect(props.onChange).toHaveBeenCalledWith([
      { assetId: "prepared_test_1", mediaKind: "reference" },
    ]);
  });

  it("trims a reference-video tile into a prepared fragment reference", async () => {
    const fragment = new File(["video"], "clip-excerpt.mp4", { type: "video/mp4" });
    const extractRange = vi.fn(async () => fragment);
    const onPreparedFile = vi.fn();
    const { props } = renderSlots({
      references: [{ assetId: "vid-1", mediaKind: "reference" }],
      extractRange,
      onPreparedFile,
    });

    fireEvent.click(screen.getByRole("button", { name: "Trim fragment…" }));
    expect(screen.getByText("Trim fragment from Clip")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Extract fragment" }));

    await waitFor(() => expect(props.onChange).toHaveBeenCalled());
    expect(extractRange).toHaveBeenCalledWith(assets[3], 0, expect.any(Number));
    expect(onPreparedFile).toHaveBeenCalledWith("prepared_test_1", fragment);
    expect(props.onChange).toHaveBeenCalledWith([
      { assetId: "prepared_test_1", mediaKind: "reference" },
    ]);
  });

  it("renders a trimmed fragment in the reference-video grid after commit", async () => {
    const fragment = new File(["video"], "clip-excerpt.mp4", { type: "video/mp4" });
    const extractRange = vi.fn(async () => fragment);
    const onPreparedFile = vi.fn();
    const { props, rerender } = renderSlots({
      references: [{ assetId: "vid-1", mediaKind: "reference" }],
      extractRange,
      onPreparedFile,
    });

    fireEvent.click(screen.getByRole("button", { name: "Trim fragment…" }));
    fireEvent.click(screen.getByRole("button", { name: "Extract fragment" }));

    await waitFor(() => expect(props.onChange).toHaveBeenCalled());
    expect(onPreparedFile).toHaveBeenCalledWith("prepared_test_1", fragment);

    // Simulate the controller storing the prepared file and the parent
    // committing the prepared reference, as in production.
    rerender(
      <RadianceMediaSlots
        {...props}
        references={[{ assetId: "prepared_test_1", mediaKind: "reference" }]}
        preparedFiles={new Map([["prepared_test_1", fragment]])}
      />,
    );

    const videoGrid = screen.getByTestId("radiance-slot-reference-video");
    expect(
      within(videoGrid).getByTestId("radiance-media-tile"),
    ).toHaveAttribute("data-asset-id", "prepared_test_1");
    expect(
      screen
        .getByTestId("radiance-slot-reference-image")
        .querySelector('[data-testid="radiance-media-tile"]'),
    ).toBeNull();
  });

  it("renders a captured frame in the reference-image grid", () => {
    const png = new File(["png"], "captured.png", { type: "image/png" });
    renderSlots({
      references: [{ assetId: "prepared_test_1", mediaKind: "reference" }],
      preparedFiles: new Map([["prepared_test_1", png]]),
    });

    const imageGrid = screen.getByTestId("radiance-slot-reference-image");
    expect(
      within(imageGrid).getByTestId("radiance-media-tile"),
    ).toHaveAttribute("data-asset-id", "prepared_test_1");
    expect(
      screen
        .getByTestId("radiance-slot-reference-video")
        .querySelector('[data-testid="radiance-media-tile"]'),
    ).toBeNull();
  });

  it("allows the same asset once per reference family", () => {
    const { props } = renderSlots({
      references: [{ assetId: "vid-1", mediaKind: "reference" }],
    });
    // vid-1 already occupies the video grid; the image grid is not at its
    // duplicate/limit state because of a different-family entry.
    dropOn("radiance-slot-reference-video", assets[3]);
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("acceptsAssetForSlot keeps family and kind rules", () => {
    expect(
      acceptsAssetForSlot(assets[0], { kind: "reference", family: "image", limit: 9 }),
    ).toBe(true);
    // A video may land on the image slot; Task 9 turns it into a frame pick.
    expect(
      acceptsAssetForSlot(assets[3], { kind: "reference", family: "image", limit: 9 }),
    ).toBe(true);
    expect(
      acceptsAssetForSlot(assets[4], { kind: "reference", family: "image", limit: 9 }),
    ).toBe(false);
    expect(
      acceptsAssetForSlot(assets[5], { kind: "reference", family: "image", limit: 9 }),
    ).toBe(false);
    expect(
      acceptsAssetForSlot(assets[3], { kind: "reference", family: "video", limit: 4 }),
    ).toBe(true);
    expect(
      acceptsAssetForSlot(assets[0], { kind: "reference", family: "video", limit: 4 }),
    ).toBe(false);
    expect(
      acceptsAssetForSlot(assets[4], { kind: "song_guide", family: null, limit: null }),
    ).toBe(true);
    expect(
      acceptsAssetForSlot(assets[0], { kind: "song_guide", family: null, limit: null }),
    ).toBe(false);
    expect(
      acceptsAssetForSlot(assets[3], { kind: "keyframe", family: null, limit: null }),
    ).toBe(false);
  });

  it("stops drops and the add menu at the limit and shows 9 / 9", () => {
    const references: RadianceReferenceInput[] = Array.from(
      { length: 9 },
      (_, index) => ({ assetId: `ref-${index + 1}`, mediaKind: "reference" as const }),
    );
    const { props } = renderSlots({ references });

    expect(screen.getByText("9 / 9")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Add Reference images" }),
    ).toBeDisabled();

    dropOn("radiance-slot-reference-image", assets[0]);
    expect(props.onChange).not.toHaveBeenCalled();
  });

  it("adds through the click-to-add popover, filtered by acceptance and selection", () => {
    const { props } = renderSlots({
      references: [{ assetId: "img-1", mediaKind: "reference" }],
    });

    fireEvent.click(screen.getByRole("button", { name: "Add Reference images" }));

    expect(screen.getByRole("button", { name: "Second" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "First" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Grade" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Second" }));

    expect(props.onChange).toHaveBeenCalledWith([
      { assetId: "img-1", mediaKind: "reference" },
      { assetId: "img-2", mediaKind: "reference" },
    ]);
  });

  it("remove and reorder round-trips preserve order across kinds", () => {
    const value: RadianceReferenceInput[] = [
      { assetId: "img-1", mediaKind: "reference" },
      { assetId: "img-2", mediaKind: "keyframe", position: "first" },
      { assetId: "img-3", mediaKind: "reference" },
    ];
    const { props } = renderSlots({ references: value });

    const tiles = screen.getAllByTestId("radiance-media-tile");
    expect(tiles).toHaveLength(3);
    // Tiles render grouped by slot, not in global references order.
    const tileByAsset = (assetId: string) =>
      tiles.find((tile) => tile.getAttribute("data-asset-id") === assetId);
    expect(tileByAsset("img-1")).toHaveAttribute("data-media-kind", "reference");
    expect(tileByAsset("img-2")).toHaveAttribute("data-media-kind", "keyframe");
    expect(tileByAsset("img-3")).toHaveAttribute("data-media-kind", "reference");

    fireEvent.click(screen.getByRole("button", { name: "Move Third up" }));

    expect(props.onChange).toHaveBeenCalledWith([
      { assetId: "img-3", mediaKind: "reference" },
      { assetId: "img-2", mediaKind: "keyframe", position: "first" },
      { assetId: "img-1", mediaKind: "reference" },
    ]);
  });

  it("removing a keyframe keeps the other kinds intact", () => {
    const { props } = renderSlots({
      references: [
        { assetId: "img-1", mediaKind: "reference" },
        { assetId: "img-2", mediaKind: "keyframe", position: "first" },
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: "Remove Second" }));

    expect(props.onChange).toHaveBeenCalledWith([
      { assetId: "img-1", mediaKind: "reference" },
    ]);
  });

  it("exposes a First/Last position select on keyframe tiles", () => {
    const { props } = renderSlots({
      references: [{ assetId: "img-2", mediaKind: "keyframe", position: "first" }],
    });

    fireEvent.mouseDown(screen.getByRole("combobox", { name: "Position for Second" }));
    fireEvent.click(screen.getByRole("option", { name: "Last" }));

    expect(props.onChange).toHaveBeenCalledWith([
      { assetId: "img-2", mediaKind: "keyframe", position: "last" },
    ]);
  });

  it("renders tiles with the asset thumbnail preview source", () => {
    renderSlots({
      references: [{ assetId: "img-1", mediaKind: "reference" }],
    });

    const tile = screen.getByTestId("radiance-media-tile");
    expect(tile).toHaveAttribute("data-media-kind", "reference");
    expect(tile.querySelector("img")).toHaveAttribute("src", "blob:img-1");
    expect(screen.getByText("First")).toBeInTheDocument();
  });
});