import type {
  GeneratedCreationInput,
  GeneratedCreationReplayState,
} from "../../../types/Asset";

/** Values shared by the staged draft editor and its persistence contract. */
export interface GenerationPanelValuesSnapshot {
  textValues: Record<string, string>;
  frontendStateWidgetValues: Record<string, unknown>;
  derivedWidgetInputs: Record<string, string>;
  widgetModes: Record<string, "fixed" | "randomize">;
  bypassNodeIds: readonly string[];
  activateNodeIds: readonly string[];
}

export const EMPTY_GENERATION_PANEL_VALUES: GenerationPanelValuesSnapshot = {
  textValues: {},
  frontendStateWidgetValues: {},
  derivedWidgetInputs: {},
  widgetModes: {},
  bypassNodeIds: [],
  activateNodeIds: [],
};

/** Legacy snapshot shape retained for draft-state type compatibility. */
export interface GenerationPanelSnapshot {
  version: 1;
  workflowId: string;
  targetResolution?: number;
  targetResolutionIsCustom?: boolean;
  inputs: GeneratedCreationInput[];
  replayState?: GeneratedCreationReplayState;
  graphData?: Record<string, unknown>;
}
