/**
 * The generation panel's persisted state, Radiance-only.
 *
 * Projects saved before the Radiance replacement carry workflow-era keys
 * (`workflowId`, `inputs`, `graphData`, target-resolution fields). They are
 * unknown to the current panel and must be ignored, never required — a legacy
 * project opens on the Radiance defaults instead of crashing on a missing
 * workflow.
 */
export interface GenerationPanelSnapshot {
  version: 1;
  /** Radiance model id, when the panel last had one selected. */
  modelId?: string;
  prompt?: string;
  parameters?: Record<string, unknown>;
  /** Asset ids of the references attached when the project was saved. */
  referenceAssetIds?: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

/** Read a persisted snapshot, dropping every key the Radiance panel does not use. */
export function normalizeGenerationPanelSnapshot(
  raw: unknown,
): GenerationPanelSnapshot | null {
  if (!isRecord(raw) || raw.version !== 1) return null;
  const snapshot: GenerationPanelSnapshot = { version: 1 };
  if (typeof raw.modelId === "string" && raw.modelId.length > 0) {
    snapshot.modelId = raw.modelId;
  }
  if (typeof raw.prompt === "string") snapshot.prompt = raw.prompt;
  if (isStringRecord(raw.parameters)) snapshot.parameters = raw.parameters;
  if (
    Array.isArray(raw.referenceAssetIds) &&
    raw.referenceAssetIds.every((id) => typeof id === "string")
  ) {
    snapshot.referenceAssetIds = [...raw.referenceAssetIds];
  }
  return snapshot;
}