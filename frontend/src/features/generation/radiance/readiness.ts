import { availableOperations } from "./capabilities";
import type {
  RadianceCapabilityManifest,
  RadianceGenerationController,
  RadianceOperation,
} from "./types";

export type RadianceReadinessController = Pick<
  RadianceGenerationController,
  | "selectedModel"
  | "manifest"
  | "operation"
  | "isLoading"
  | "isRefreshing"
  | "isGenerating"
>;

export interface RadianceGenerationReadiness {
  readonly manifest: RadianceCapabilityManifest | null;
  readonly operations: readonly RadianceOperation[];
  readonly isReady: boolean;
  readonly canSubmit: boolean;
}

/** The single model-load and operation gate used by the panel, session, and hook. */
export function getRadianceGenerationReadiness(
  controller: RadianceReadinessController,
): RadianceGenerationReadiness {
  const modelManifest = controller.manifest?.model === controller.selectedModel
    ? controller.manifest
    : null;
  const modelLoadStatus = modelManifest?.model_load?.status;
  const activeManifest = modelManifest &&
    (typeof modelLoadStatus !== "string" || modelLoadStatus === "loaded")
    ? modelManifest
    : null;
  const operations = availableOperations(activeManifest);
  const isLoading = controller.isLoading || controller.isRefreshing;
  const isReady = Boolean(activeManifest && !isLoading);
  const canSubmit = Boolean(
    isReady &&
      controller.selectedModel &&
      operations.includes(controller.operation) &&
      !controller.isGenerating,
  );
  return { manifest: activeManifest, operations, isReady, canSubmit };
}
