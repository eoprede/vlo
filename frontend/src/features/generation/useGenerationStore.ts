import { create } from "zustand";
import type { GenerationStore } from "./store/types";

export { TEMP_WORKFLOW_ID } from "./store/constants";

// Extension draft fields share the workflow definitions with the host. The
// Radiance panel does not use this store; it only provides an empty, explicitly
// replaceable definition surface for staged extension editors.
export const useGenerationStore = create<GenerationStore>(() => ({
  workflowInputs: [],
  syncedWorkflow: null,
  syncedGraphData: null,
  activeWorkflowRules: null,
  rawObjectInfo: null,
}) as unknown as GenerationStore);
