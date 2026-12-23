// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Input, InputVideoTrack } from "mediabunny";

const mocks = vi.hoisted(() => ({
  resizeImage: vi.fn(),
  resizeVideo: vi.fn(),
  dispose: vi.fn<import("mediabunny").Input["dispose"]>(),
  videoTrack: null as null | { displayWidth: number; displayHeight: number },
}));

vi.mock("../../pipeline/utils/media", () => ({
  resizeImageToExactDimensions: mocks.resizeImage,
}));

vi.mock("../../processing/videoResize", () => ({
  resizeVideoToDimensions: mocks.resizeVideo,
}));

vi.mock("mediabunny", async () => {
  const { fake } = await import("../../../../testUtils/libraryFakes");
  class MockInput implements Partial<Input> {
    async getPrimaryVideoTrack() {
      return mocks.videoTrack ? fake<InputVideoTrack>(mocks.videoTrack) : null;
    }
    dispose = mocks.dispose;
  }
  return {
    ALL_FORMATS: [],
    BlobSource: class {},
    Input: MockInput,
  };
});

import {
  fitSizeWithin,
  makePreparedAssetId,
  prepareImageFileFit,
  prepareVideoFileFit,
} from "../mediaPrep";

function imageFile(name = "photo.png"): File {
  return new File(["image"], name, { type: "image/png" });
}

function videoFile(name = "clip.mp4"): File {
  return new File(["video"], name, { type: "video/mp4" });
}

function stubBitmap(width: number, height: number): ReturnType<typeof vi.fn> {
  const close = vi.fn();
  const stub = vi.fn(async () => ({ width, height, close }));
  vi.stubGlobal("createImageBitmap", stub);
  return stub;
}

beforeEach(() => {
  mocks.resizeImage.mockReset();
  mocks.resizeVideo.mockReset();
  mocks.dispose.mockReset();
  mocks.videoTrack = null;
  mocks.resizeImage.mockImplementation(async (_file: File, target: { width: number; height: number }) =>
    new File(["resized"], `resized-${target.width}x${target.height}.png`, { type: "image/png" }),
  );
  mocks.resizeVideo.mockImplementation(async (_file: File, width: number, height: number) =>
    new File(["resized"], `resized-${width}x${height}.mp4`, { type: "video/mp4" }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fitSizeWithin", () => {
  it("fits preserving aspect ratio inside the target box", () => {
    expect(fitSizeWithin("1024x1024", 2048, 1536)).toEqual({ width: 1024, height: 768 });
    expect(fitSizeWithin("1024x1024", 2048, 512)).toEqual({ width: 1024, height: 256 });
    expect(fitSizeWithin("1024x1024", 512, 2048)).toEqual({ width: 256, height: 1024 });
    expect(fitSizeWithin("500x500", 1000, 333)).toEqual({ width: 500, height: 166 });
  });

  it("never upscales: returns null when the source already fits", () => {
    expect(fitSizeWithin("1024x1024", 800, 600)).toBeNull();
    expect(fitSizeWithin("1024x1024", 1024, 1024)).toBeNull();
    expect(fitSizeWithin("1024x576", 1024, 576)).toBeNull();
  });

  it("returns null for malformed targets and invalid source dimensions", () => {
    for (const target of ["", "1024", "1024x", "x1024", "0x1024", "1024x0", "-1x10", "10.5x20", "1024x1024x1", "wide"]) {
      expect(fitSizeWithin(target, 2048, 1536)).toBeNull();
    }
    expect(fitSizeWithin("1024x1024", 0, 100)).toBeNull();
    expect(fitSizeWithin("1024x1024", 100, Number.NaN)).toBeNull();
    expect(fitSizeWithin("1024x1024", -5, 100)).toBeNull();
  });
});

describe("prepareImageFileFit", () => {
  it("downscales through the canvas resize seam when the source exceeds the target", async () => {
    stubBitmap(2048, 1536);
    const file = imageFile();
    const result = await prepareImageFileFit(file, "1024x1024");
    expect(mocks.resizeImage).toHaveBeenCalledWith(file, { width: 1024, height: 768 });
    expect(result.name).toBe("resized-1024x768.png");
  });

  it("returns the original file untouched when it already fits", async () => {
    stubBitmap(800, 600);
    const file = imageFile();
    await expect(prepareImageFileFit(file, "1024x1024")).resolves.toBe(file);
    expect(mocks.resizeImage).not.toHaveBeenCalled();
  });

  it("returns the original file for a malformed target", async () => {
    stubBitmap(2048, 1536);
    const file = imageFile();
    await expect(prepareImageFileFit(file, "not-a-size")).resolves.toBe(file);
    expect(mocks.resizeImage).not.toHaveBeenCalled();
  });
});

describe("prepareVideoFileFit", () => {
  it("downscales through the mediabunny resize seam when the source exceeds the target", async () => {
    mocks.videoTrack = { displayWidth: 1920, displayHeight: 1080 };
    const file = videoFile();
    const result = await prepareVideoFileFit(file, "1024x1024");
    expect(mocks.resizeVideo).toHaveBeenCalledWith(file, 1024, 576);
    expect(result.name).toBe("resized-1024x576.mp4");
    expect(mocks.dispose).toHaveBeenCalledTimes(1);
  });

  it("returns the original file untouched when it already fits or has no track", async () => {
    const file = videoFile();
    mocks.videoTrack = { displayWidth: 640, displayHeight: 360 };
    await expect(prepareVideoFileFit(file, "1024x1024")).resolves.toBe(file);
    mocks.videoTrack = null;
    await expect(prepareVideoFileFit(file, "1024x1024")).resolves.toBe(file);
    expect(mocks.resizeVideo).not.toHaveBeenCalled();
  });
});

describe("makePreparedAssetId", () => {
  it("produces unique prepared_ ids", () => {
    const first = makePreparedAssetId();
    const second = makePreparedAssetId();
    expect(first.startsWith("prepared_")).toBe(true);
    expect(second.startsWith("prepared_")).toBe(true);
    expect(first).not.toBe(second);
  });
});