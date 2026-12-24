import { ALL_FORMATS, BlobSource, Input } from "mediabunny";
import { resizeImageToExactDimensions } from "../pipeline/utils/media";
import { resizeVideoToDimensions } from "../processing/videoResize";

export interface FitSize {
  width: number;
  height: number;
}

/**
 * Largest aspect-preserving size that fits inside `target` ("WxH") and is
 * strictly smaller than the source. Returns null when the source already
 * fits (never upscale), when the target is malformed, or when the source
 * dimensions are not positive finite numbers.
 */
export function fitSizeWithin(
  target: string,
  width: number,
  height: number,
): FitSize | null {
  const match = /^([0-9]+)x([0-9]+)$/.exec(target.trim());
  if (!match) return null;
  const targetWidth = Number.parseInt(match[1], 10);
  const targetHeight = Number.parseInt(match[2], 10);
  if (
    !Number.isFinite(targetWidth) ||
    !Number.isFinite(targetHeight) ||
    targetWidth <= 0 ||
    targetHeight <= 0 ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  if (width <= targetWidth && height <= targetHeight) return null;
  const scale = Math.min(targetWidth / width, targetHeight / height);
  if (scale >= 1) return null;
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

export function makePreparedAssetId(): string {
  return `prepared_${globalThis.crypto.randomUUID()}`;
}

/**
 * Downscale an image into the output-size box via the canvas resize path.
 * Returns the original file when it already fits or the target is malformed.
 */
export async function prepareImageFileFit(file: File, target: string): Promise<File> {
  if (typeof createImageBitmap !== "function") return file;
  const bitmap = await createImageBitmap(file);
  try {
    const fitted = fitSizeWithin(target, bitmap.width, bitmap.height);
    if (!fitted) return file;
    return await resizeImageToExactDimensions(file, fitted);
  } finally {
    bitmap.close();
  }
}

/**
 * Downscale a video into the output-size box via the mediabunny resize path.
 * Returns the original file when it already fits, has no video track, or the
 * target is malformed.
 */
export async function prepareVideoFileFit(file: File, target: string): Promise<File> {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) return file;
    const fitted = fitSizeWithin(target, track.displayWidth, track.displayHeight);
    if (!fitted) return file;
    return await resizeVideoToDimensions(file, fitted.width, fitted.height);
  } finally {
    input.dispose();
  }
}