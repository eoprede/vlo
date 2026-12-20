import type { Asset } from "../../../types/Asset";
import type { TimelineSelection } from "../../../types/TimelineTypes";
import type {
  DerivedMaskMapping,
  GenerationPlan,
  SlotValue,
} from "../pipeline/types";
import type {
  GenerationBakedEditOrigin,
  GenerationJob,
  GenerationMediaInputValue,
  GenerationPipelineStatus,
  WorkflowInput,
  WorkflowInputItemOption,
  WorkflowLoadState,
  WorkflowMaskCroppingMode,
} from "../types";
import type {
  WorkflowRuleWarning,
  WorkflowRules,
} from "../services/workflowRules";
import type { GenerationAspectRatioSelection } from "../utils/aspectRatioSelection";
import type {
  GenerationPanelSnapshot,
  GenerationPanelValuesSnapshot,
} from "../persistence/generationPanelSnapshot";

export type WorkflowWarningSummary = Record<string, unknown>;

export interface TempWorkflow {
  // `null` until graphToPrompt has produced an API workflow for this temp
  // tab; in that window only `graphData` is authoritative.
  workflow: Record<string, unknown> | null;
  graphData: Record<string, unknown>;
  inputs: WorkflowInput[];
  name?: string;
  rules?: WorkflowRules | null;
  rulesSourceId?: string | null;
  rulesWarnings?: WorkflowRuleWarning[];
}

export interface WorkflowOption {
  id: string;
  name: string;
  groupId?: string;
  groupName?: string;
  groupOrder?: number;
  /** The workflow ships a how-to document (see `getWorkflowHowTo`). */
  hasHowTo?: boolean;
}

export interface PreviewAnimation {
  frameUrls: (string | null)[];
  frameRate: number;
  totalFrames: number;
}

/** The previous workflow's shape and values, held across a menu detour. */
export interface WorkflowCarryoverState {
  /** The workflow these belong to, so a reload of it can be told apart. */
  workflowId: string | null;
  inputs: readonly WorkflowInput[];
  mediaInputs: Readonly<Record<string, GenerationMediaInputValue | null>>;
}

export interface WorkflowReplayPanelState {
  textValues: Record<string, string>;
  widgetValues: Record<string, string>;
  widgetModes: Record<string, "fixed" | "randomize">;
  derivedWidgetValues: Record<string, string>;
  bypassNodeIds?: string[];
  activateNodeIds?: string[];
}

export interface GenerationWorkflowState {
  /**
   * The panel's own control values, mirrored out of the component so the
   * project can save them (see `persistence/generationPanelSnapshot`). Nothing
   * reads them for submission — that stays with the panel.
   */
  panelValues: GenerationPanelValuesSnapshot;
  setPanelValues: (values: GenerationPanelValuesSnapshot) => void;
  /**
   * The saved panel state of the open project, waiting to be restored. Held
   * until the panel mounts: restoring seeds media slots, which needs the
   * timeline the project just loaded.
   */
  pendingPanelSnapshot: GenerationPanelSnapshot | null;
  setPendingPanelSnapshot: (snapshot: GenerationPanelSnapshot | null) => void;
  /**
   * A restore is running. It holds `pendingPanelSnapshot` for its duration,
   * so a restore that fails or is superseded cannot have its partial result
   * saved over the project's state on disk.
   */
  isRestoringPanelSnapshot: boolean;
  /**
   * The last restore could not load the saved workflow. Stops the panel from
   * retrying it; cleared when a new snapshot arrives or the user moves on.
   */
  panelSnapshotRestoreFailed: boolean;
  /**
   * Bumped when the panel must drop the state it holds outside the store —
   * the text and widget values that live in the component. Changing projects
   * is the only thing that does this.
   */
  panelResetToken: number;
  /** Reloads the saved workflow and puts its inputs and settings back. */
  restorePanelSnapshot: (snapshot: GenerationPanelSnapshot) => Promise<void>;
  /**
   * Gives up on restoring: the user has taken the panel over (by choosing a
   * workflow themselves), so what they do from here is what gets saved.
   */
  discardPendingPanelSnapshot: () => void;
  /** Drops panel state belonging to a project that is being closed. */
  clearPanelForProjectChange: () => void;
  syncedWorkflow: Record<string, unknown> | null;
  syncedGraphData: Record<string, unknown> | null;
  iframeWorkflowInstanceId: string | null;
  iframeWorkflowRevision: number | null;
  workflowInputs: WorkflowInput[];
  /**
   * The workflow `workflowInputs` were read from.
   *
   * Node ids are workflow-local, so the same id means "the same input" only
   * within one workflow — two workflows can hand the same id to inputs that
   * mean different things. Carrying values over consults this to decide
   * whether an identifier match is evidence of identity or a coincidence.
   */
  workflowInputsSourceId: string | null;
  availableWorkflows: WorkflowOption[];
  tempWorkflow: TempWorkflow | null;
  selectedWorkflowId: string | null;
  isWorkflowLoading: boolean;
  workflowLoadState: WorkflowLoadState;
  workflowLoadError: string | null;
  isWorkflowReady: boolean;
  workflowWarning: WorkflowWarningSummary | null;
  hasInferredInputs: boolean;
  workflowRuleWarnings: WorkflowRuleWarning[];
  activeWorkflowRules: WorkflowRules | null;
  rulesWorkflowSourceId: string | null;
  activeRulesWarnings: WorkflowRuleWarning[];
  /**
   * How many consecutive editor reads have shown a rule loss that looks
   * suspect — same workflow identity, but stages/nodes/derived widgets that
   * existed in the cached rules are missing from the freshly resolved ones.
   *
   * Used by `registerWorkflowFromEditor` to delay destructive rule
   * replacement until a second confirming read, so a transient partial
   * `activeState` read from the iframe (e.g. legacy provider mid-update during a
   * model change/close) cannot strand the panel with empty rules.
   */
  suspectRuleLossCount: number;
  derivedMaskMappings: DerivedMaskMapping[];
  maskCropMode: WorkflowMaskCroppingMode;
  targetResolution: number;
  /**
   * The user typed a short edge off the workflow's ladder. Loading a workflow
   * leaves a custom value alone rather than snapping it back to a rung.
   */
  targetResolutionIsCustom: boolean;
  setTargetResolution: (resolution: number, isCustom?: boolean) => void;
  /**
   * The panel's aspect ratio choice: `"auto"` (the default — probe the supplied
   * media, else the project ratio), or a pinned `"<w>:<h>"` ratio.
   */
  aspectRatioSelection: GenerationAspectRatioSelection;
  setAspectRatioSelection: (selection: GenerationAspectRatioSelection) => void;
  preResolvedPromptEnabled: boolean;
  setPreResolvedPromptEnabled: (enabled: boolean) => void;
  exactAspectRatio: boolean;
  setExactAspectRatio: (exact: boolean) => void;
  setMaskCropMode: (mode: WorkflowMaskCroppingMode) => void;
  maskCropDilation: number;
  setMaskCropDilation: (dilation: number) => void;
  mediaInputs: Record<string, GenerationMediaInputValue | null>;
  /**
   * What a detour through the workflow menu holds on behalf of whichever
   * workflow is picked next.
   *
   * Reaching a second workflow means going back to the menu first, and Back
   * clears the live panel — it has to, or the inputs of a workflow that is no
   * longer selected would keep being published to extensions. Carryover still
   * needs both halves of what was cleared: the values, and the inputs that
   * describe them well enough to match. This holds them for exactly as long as
   * that detour lasts.
   */
  pendingWorkflowCarryover: WorkflowCarryoverState | null;
  pendingReplayPanelState: WorkflowReplayPanelState | null;
  setPendingReplayPanelState: (state: WorkflowReplayPanelState | null) => void;
  clearPendingReplayPanelState: () => void;
  editorRef: HTMLIFrameElement | null;
  registerEditor: (iframe: HTMLIFrameElement) => void;
  unregisterEditor: () => void;
  setWorkflowLoading: (loading: boolean) => void;
  setWorkflowLoadState: (state: WorkflowLoadState) => void;
  clearWorkflowWarning: () => void;
  clearWorkflowLoadError: () => void;
  clearWorkflowSelection: () => void;
  setMediaInputAsset: (
    inputId: string,
    asset: Asset,
    options?: {
      isExtracting?: boolean;
      extractionRequestId?: number;
      extractedAudioFile?: File | null;
      extractionError?: string | null;
    },
  ) => void;
  setMediaInputFrame: (inputId: string, file: File) => void;
  setMediaInputFrameWithSelection: (
    inputId: string,
    file: File,
    timelineSelection: TimelineSelection,
  ) => void;
  setMediaInputTimelineSelection: (
    inputId: string,
    timelineSelection: TimelineSelection,
    thumbnailFile: File,
    options?: {
      mediaType?: "video" | "audio";
      isExtracting?: boolean;
      extractionRequestId?: number;
      preparedVideoFile?: File | null;
      preparedAudioFile?: File | null;
      preparedMaskFile?: File | null;
      preparedMasksByKey?: Partial<Record<string, File>> | null;
      preparedMaskContentByKey?: Partial<Record<string, boolean>> | null;
      preparedDerivedMaskSignature?: string | null;
      bakedEdit?: GenerationBakedEditOrigin | null;
      /** Carries the per-item audio switch across a value replacement. */
      includeEmbeddedAudio?: boolean;
      /**
       * Keeps the attachment's occurrence id across a replacement the carry
       * rule would read as new media — an edit that narrows the range of the
       * same attachment. Ignored when another slot holds the id.
       */
      itemId?: string;
      extractionError?: string | null;
    },
  ) => void;
  reassignMediaInput: (sourceInputId: string, targetInputId: string) => void;
  /**
   * Moves one batch item to `targetIndex` within its repeatable input, closing
   * the gap behind it. Delivery order is slot order, so this is what reordering
   * a batch strip means downstream.
   */
  moveMediaInput: (sourceInputId: string, targetIndex: number) => void;
  setMediaInputItemOption: (
    inputId: string,
    option: WorkflowInputItemOption,
    active: boolean,
  ) => void;
  /**
   * Names the occurrence a slot holds (`utils/mediaItemIds.ts`). For writers
   * that keep an attachment while replacing its value — a transaction
   * committing a staged item, a restore, an edit of the same media. Ignored
   * for an empty slot, a malformed id, or an id another slot already holds.
   */
  setMediaInputItemId: (inputId: string, itemId: string) => void;
  clearMediaInput: (inputId: string) => void;
  syncWorkflow: (
    workflow: Record<string, unknown> | null,
    graphData: Record<string, unknown>,
    inputs: WorkflowInput[],
    options?: {
      markReady?: boolean;
      preserveLoadStatus?: boolean;
      bridgeIdentity?: { workflowInstanceId: string; revision: number } | null;
    },
  ) => void;
  /** Re-project the cached graph after object_info becomes available without
   * fetching or reinjecting the selected workflow. */
  refreshWorkflowPresentation: () => void;
  registerWorkflowFromEditor: (
    workflow: Record<string, unknown> | null,
    graphData: Record<string, unknown>,
    inputs: WorkflowInput[],
    filename: string | null,
    bridgeIdentity?: { workflowInstanceId: string; revision: number } | null,
  ) => Promise<void>;
  fetchWorkflows: () => Promise<void>;
  loadWorkflow: (filename: string) => Promise<void>;
  loadWorkflowFromAssetMetadata: (asset: Asset) => Promise<void>;
  /** Re-run legacy provider's missing-model pipeline in the iframe (after model
   * downloads land on disk) and refresh `workflowWarning` from the new
   * pendingWarnings. Cheap compared to loadWorkflow. Returns `true` when
   * the iframe call ran (regardless of whether warnings still remain);
   * callers can fall back to a full workflow reload on `false`. */
  refreshMissingModelsFromIframe: () => Promise<boolean>;
}

export interface GenerationRuntimeState {
  rawObjectInfo: Record<string, unknown> | null;
}

export interface GenerationJobState {
  jobs: Map<string, GenerationJob>;
  jobPreviewFrames: Map<string, File[]>;
  activeJobId: string | null;
  latestPreviewUrl: string | null;
  previewAnimation: PreviewAnimation | null;
  importOutput: (jobId: string, outputIndex: number) => Promise<void>;
  clearJob: (jobId: string) => void;
}

export interface GenerationExecutionState {
  pipelineStatus: GenerationPipelineStatus;
  pipelineRunToken: number;
  preprocessAbortController: AbortController | null;
  lastAppliedWidgetValues: Record<string, string>;
  generationQueue: GenerationPlan[];
  postprocessingJobIds: string[];
  submitGeneration: (
    slotValues: Record<string, SlotValue>,
    widgetInputs?: Record<string, string>,
    widgetModes?: Record<string, "fixed" | "randomize">,
    derivedWidgetInputs?: Record<string, string>,
    frontendStateWidgetValues?: Record<string, unknown>,
    bypassNodeIds?: string[],
    activateNodeIds?: string[],
  ) => Promise<string | null>;
  queueGeneration: (
    slotValues: Record<string, SlotValue>,
    widgetInputs?: Record<string, string>,
    widgetModes?: Record<string, "fixed" | "randomize">,
    derivedWidgetInputs?: Record<string, string>,
    count?: number,
    frontendStateWidgetValues?: Record<string, unknown>,
    bypassNodeIds?: string[],
    activateNodeIds?: string[],
  ) => Promise<void>;
  processGenerationQueue: () => Promise<void>;
  /**
   * Lift the hold taken when the backend refused GPU admission, and resume.
   * Driven by the model-work ledger, which is owned by the editor lifecycle
   * rather than by this store.
   */
  resumeGenerationQueueAfterGpuRelease: () => void;
  /**
   * Drop every generation that has not started: plans still awaiting local
   * preprocessing, and the prompts already sitting in legacy provider's queue. Leaves
   * the running prompt alone.
   */
  clearGenerationQueue: () => Promise<void>;
  /** Remove one not-yet-started prompt from legacy provider's queue. */
  cancelQueuedGeneration: (promptId: string) => Promise<void>;
  interruptCurrentGeneration: () => Promise<void>;
  cancelGeneration: () => Promise<void>;
}

export type GenerationStore = GenerationRuntimeState &
  GenerationWorkflowState &
  GenerationJobState &
  GenerationExecutionState;

export type GenerationStorePatch = Partial<GenerationStore>;

export type GenerationStoreSet = (
  partial:
    | GenerationStorePatch
    | ((state: GenerationStore) => GenerationStorePatch),
) => void;

export type GenerationStoreGet = () => GenerationStore;

export interface PostprocessResultPatch {
  postprocessedPreview: GenerationJob["postprocessedPreview"];
  postprocessError: string | null;
  importedAssetIds?: string[];
}
