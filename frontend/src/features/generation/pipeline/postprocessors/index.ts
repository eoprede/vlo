import type { FrontendPostprocessContext, Processor } from "../types";
import { aspectRatioResize } from "./aspectRatioResize";
import { frameAudioStitch } from "./frameAudioStitch";
import { importAssets } from "./importAssets";

/** Ordered frontend postprocessors for native delivery outputs. */
export const FRONTEND_POSTPROCESSORS: readonly Processor<FrontendPostprocessContext>[] = [
  frameAudioStitch,
  aspectRatioResize,
  importAssets,
];

export { aspectRatioResize, frameAudioStitch, importAssets };
