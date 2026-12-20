import { create } from "zustand";
import type { WorkflowInput } from "./types";
import type { WorkflowRules } from "./services/workflowRules";

export { TEMP_WORKFLOW_ID } from "./store/constants";

/** Narrow owner-neutral definition surface shared by generation extensions. */
export interface GenerationDefinitionState {
  workflowInputs: WorkflowInput[];
  syncedWorkflow: Record<string, unknown> | null;
  syncedGraphData: Record<string, unknown> | null;
  activeWorkflowRules: WorkflowRules | null;
  rawObjectInfo: Record<string, unknown> | null;
  setActiveWorkflowRules: (rules: WorkflowRules | null) => void;
}

export const useGenerationStore = create<GenerationDefinitionState>((set) => ({
  workflowInputs: [],
  syncedWorkflow: null,
  syncedGraphData: null,
  activeWorkflowRules: null,
  rawObjectInfo: null,
  setActiveWorkflowRules: (activeWorkflowRules) => set({ activeWorkflowRules }),
}));
