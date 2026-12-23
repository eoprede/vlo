import type { RadianceGenerationManifest } from "../../../types/Asset";

export type RadianceOperation = "image" | "edit" | "video";
export type RadianceReferenceResolution = "keep" | "fit";
export type RadianceMediaKind =
  | "reference"
  | "keyframe"
  | "song_guide"
  | "edit_image"
  | "mask";

export type RadianceGenerationStatus =
  | "submitting"
  | "queued"
  | "running"
  | "streaming"
  | "partial"
  | "completed"
  | "downloading"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "expired"
  | "output_unavailable"
  | "interrupted";

/** A model-bound description of the controls a Radiance model supports. */
export interface RadianceParameterDefinition {
  name: string;
  data_type: string;
  /** The backend also accepts `type` as an alias for `data_type`. */
  type?: string;
  api_field?: string | null;
  required?: boolean;
  /** Absent means unset; an explicit null, false, zero, or empty value is retained. */
  default?: unknown;
  minimum?: number | null;
  maximum?: number | null;
  choices?: readonly unknown[];
  advanced?: boolean;
  depends_on?: readonly string[];
  nullable?: boolean;
}

export interface RadianceCapabilityManifest {
  model: string;
  schema_version: number | string;
  capabilities: Readonly<Record<string, unknown>>;
  parameters: readonly RadianceParameterDefinition[];
  model_load?: Readonly<Record<string, unknown>>;
}

export interface RadianceModelInfo {
  id: string;
  name?: string;
  revision?: string;
}

export interface RadianceReferenceInput {
  assetId: string;
  mediaKind: RadianceMediaKind;
  position?: "first" | "last";
  options?: Readonly<Record<string, boolean>>;
}

/** The normalized event shape shared by VLO's HTTP and WebSocket delivery seams. */
export interface RadianceDeliveryEvent {
  generation_id: string;
  status: string;
  event?: string;
  type?: string;
  data?: Record<string, unknown>;
  job_id?: string | null;
  progress?: number | null;
  error?: string | null;
  project_id?: string;
  instance_id?: string;
  instanceId?: string;
}

export interface RadianceOutput {
  filename: string;
  url: string;
  mimeType?: string;
  subfolder?: string;
  type?: string;
}

export interface RadianceGenerationJob {
  generationId: string;
  jobId: string | null;
  status: RadianceGenerationStatus;
  /** Normalized to the 0–100 range used by the existing generation UI. */
  progress: number;
  error: string | null;
  operation: RadianceOperation;
  model: string;
  createdAt: number;
  updatedAt: number;
  outputs: RadianceOutput[];
  /** Complete provider provenance delivered with the generation event. */
  manifest?: RadianceGenerationManifest;
}

export interface RadianceQueueSnapshot {
  active?: unknown;
  pending?: unknown;
  active_jobs?: unknown;
  pending_jobs?: unknown;
  active_count?: number;
  pending_count?: number;
  max_active?: number;
  max_pending?: number;
  active_limit?: number;
  pending_limit?: number;
  instance_id?: string | null;
  instanceId?: string | null;
  [key: string]: unknown;
}

export interface RadianceQueueStatus {
  active: RadianceGenerationJob[];
  pending: RadianceGenerationJob[];
  activeCount: number;
  pendingCount: number;
  maxActive: number;
  maxPending: number;
  instanceId: string | null;
}

export interface RadianceGenerationRequest {
  model: string;
  prompt: string;
  operation: RadianceOperation;
  parameters: Record<string, unknown>;
  references: RadianceReferenceInput[];
  projectId: string;
  generationId: string;
  clientSubmissionId: string;
  overriddenParameters: Record<string, unknown>;
  capabilityManifestVersion: number | string;
}

export interface RadianceGenerateResponse {
  generation_id: string;
  status: string;
  job_id?: string | null;
  events?: RadianceDeliveryEvent[];
  queue?: RadianceQueueSnapshot;
  instance_id?: string;
  instanceId?: string;
}

export interface RadianceJobsResponse {
  instance_id?: string;
  instanceId?: string;
  jobs?: Array<Record<string, unknown>>;
  active?: unknown;
  pending?: unknown;
  queue?: RadianceQueueSnapshot;
}

export interface RadianceGenerationController {
  models: RadianceModelInfo[];
  selectedModel: string;
  manifest: RadianceCapabilityManifest | null;
  operation: RadianceOperation;
  prompt: string;
  parameters: Record<string, unknown>;
  overriddenParameters: Record<string, unknown>;
  references: RadianceReferenceInput[];
  preparedFiles: ReadonlyMap<string, File>;
  referenceResolution: RadianceReferenceResolution;
  queue: RadianceQueueStatus;
  jobs: RadianceGenerationJob[];
  activeJob: RadianceGenerationJob | null;
  backendInstanceId: string | null;
  isLoading: boolean;
  isRefreshing: boolean;
  isGenerating: boolean;
  error: string | null;
  connectionError: string | null;
  radianceBaseUrl: string | null;
  selectModel: (model: string) => void;
  setOperation: (operation: RadianceOperation) => void;
  setPrompt: (prompt: string) => void;
  setParameter: (name: string, value: unknown) => void;
  clearParameter: (name: string) => void;
  setReferences: (references: RadianceReferenceInput[]) => void;
  setPreparedFile: (assetId: string, file: File) => void;
  setReferenceResolution: (value: RadianceReferenceResolution) => void;
  refreshCapabilities: (options?: { loadModel?: boolean }) => Promise<void>;
  generate: () => Promise<string | null>;
  cancel: (generationId: string) => Promise<void>;
  cancelActive: () => Promise<void>;
  refreshQueue: () => Promise<void>;
}
