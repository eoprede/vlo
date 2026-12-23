// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SIZE_PRESETS, SizePresetPicker } from "../SizePresetPicker";

describe("SizePresetPicker", () => {
  it("exposes the ratio by base-edge preset table rounded to multiples of 16", () => {
    expect(SIZE_PRESETS).toHaveLength(7 * 5);
    const byKey = new Map(
      SIZE_PRESETS.map((preset) => [`${preset.ratio}@${preset.base}`, preset]),
    );
    expect(byKey.get("16:9@1024")).toMatchObject({
      width: 1024,
      height: 576,
      size: "1024x576",
    });
    expect(byKey.get("9:16@1024")).toMatchObject({ size: "576x1024" });
    expect(byKey.get("1:1@512")).toMatchObject({ size: "512x512" });
    expect(byKey.get("4:3@768")).toMatchObject({ size: "768x576" });
    expect(byKey.get("3:4@768")).toMatchObject({ size: "576x768" });
    expect(byKey.get("3:2@1024")).toMatchObject({ size: "1024x688" });
    expect(byKey.get("2:3@1024")).toMatchObject({ size: "688x1024" });
    for (const preset of SIZE_PRESETS) {
      expect(preset.width % 16).toBe(0);
      expect(preset.height % 16).toBe(0);
      expect(preset.size).toBe(`${preset.width}x${preset.height}`);
    }
  });

  it("renders preset chips instead of a text box", () => {
    render(<SizePresetPicker value={undefined} onChange={vi.fn()} />);

    expect(screen.getByRole("button", { name: /16:9/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /1024/ })).toBeInTheDocument();
    expect(screen.queryByLabelText("Custom size")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("commits 1024x576 when choosing 16:9 at base edge 1024", () => {
    const onChange = vi.fn();
    render(<SizePresetPicker value={undefined} onChange={onChange} />);

    fireEvent.click(screen.getByRole("button", { name: /16:9/ }));
    fireEvent.click(screen.getByRole("button", { name: /1024/ }));

    expect(onChange).toHaveBeenLastCalledWith("1024x576");
  });

  it("commits custom text verbatim", () => {
    const onChange = vi.fn();
    render(<SizePresetPicker value={undefined} onChange={onChange} />);

    fireEvent.click(screen.getByRole("button", { name: "Custom…" }));
    const field = screen.getByLabelText("Custom size");
    fireEvent.change(field, { target: { value: "1234x777" } });
    fireEvent.blur(field);

    expect(onChange).toHaveBeenLastCalledWith("1234x777");
  });

  it("lists exactly the supplied choices plus Custom when choices are non-empty", () => {
    const onChange = vi.fn();
    render(
      <SizePresetPicker
        value={undefined}
        onChange={onChange}
        choices={["512x512", "1024x576"]}
      />,
    );

    expect(screen.getByRole("button", { name: "512x512" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "1024x576" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Custom…" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /16:9/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "1024x576" }));
    expect(onChange).toHaveBeenCalledWith("1024x576");
  });

  it("marks a preset value as selected", () => {
    render(<SizePresetPicker value="1024x576" onChange={vi.fn()} />);

    expect(screen.getByRole("button", { name: /16:9/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: /1024/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
});