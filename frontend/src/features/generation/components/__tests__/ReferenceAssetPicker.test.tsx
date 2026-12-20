// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Asset } from "../../../../types/Asset";
import type { RadianceReferenceInput } from "../../radiance/types";
import { ReferenceAssetPicker } from "../ReferenceAssetPicker";

function asset(id: string, name: string, src: string): Asset {
  return {
    id,
    hash: id,
    name,
    type: "image",
    src,
    createdAt: 0,
  };
}

const assets = [
  asset("asset-one", "First", "blob:http://localhost/first"),
  asset("asset-two", "Second", "/assets/private-second.png"),
];

describe("ReferenceAssetPicker", () => {
  it("preserves user order and submits asset IDs rather than filesystem paths", () => {
    const onChange = vi.fn();
    const value: RadianceReferenceInput[] = [
      { assetId: "asset-one", mediaKind: "reference" },
      { assetId: "asset-two", mediaKind: "reference" },
    ];
    render(
      <ReferenceAssetPicker
        assets={assets}
        value={value}
        onChange={onChange}
        label="Reference images"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Move Second up" }));

    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0][0] as RadianceReferenceInput[];
    expect(next.map((reference) => reference.assetId)).toEqual([
      "asset-two",
      "asset-one",
    ]);
    expect(next).toEqual([
      { assetId: "asset-two", mediaKind: "reference" },
      { assetId: "asset-one", mediaKind: "reference" },
    ]);
    expect(JSON.stringify(next)).not.toContain("/assets/private-second.png");
    expect(JSON.stringify(next)).not.toContain("blob:");
  });

  it("keeps distinct media kinds intact when editing one kind", () => {
    const onChange = vi.fn();
    const value: RadianceReferenceInput[] = [
      { assetId: "asset-one", mediaKind: "reference" },
      { assetId: "asset-two", mediaKind: "keyframe", position: "first" },
    ];
    render(
      <ReferenceAssetPicker
        assets={assets}
        value={value}
        onChange={onChange}
        label="Keyframes"
        mediaKind="keyframe"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Remove Second" }));

    expect(onChange).toHaveBeenCalledWith([
      { assetId: "asset-one", mediaKind: "reference" },
    ]);
  });
});
