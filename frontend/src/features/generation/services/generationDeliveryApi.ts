import type { GeneratedCreationMetadata } from "../../../types/Asset";
import type {
  AspectRatioProcessingMetadata,
  GenerationJobOutput,
  WorkflowPostprocessingConfig,
} from "../types";
import type { RadianceDeliveryEvent } from "../radiance/types";

export interface GenerationDeliveryFileRef {
  filename: string;
  download_url: string;
  mime_type?: string;
  frame_index?: number;
}

export interface GenerationDeliveryManifest {
  delivery_id: string;
  project_id: string;
  prompt_id: string | null;
  client_id?: string | null;
  status: "queued" | "running" | "completed_pending_ack" | "error" | "cancelled";
  progress?: number | null;
  current_node?: string | null;
  error?: string | null;
  created_at?: number | null;
  updated_at?: number | null;
  submitted_at?: number | null;
  completed_at?: number | null;
  plan_id?: string | null;
  workflow_name?: string | null;
  workflow_source_id?: string | null;
  generation_metadata: GeneratedCreationMetadata;
  postprocess_config?: WorkflowPostprocessingConfig | null;
  auto_family_request_key?: string | null;
  uses_save_image_websocket_outputs?: boolean;
  workflow_warnings?: Array<Record<string, unknown>>;
  applied_widget_values?: Record<string, string>;
  aspect_ratio_processing?: AspectRatioProcessingMetadata | null;
  outputs: GenerationJobOutput[];
  preview_frames: GenerationDeliveryFileRef[];
  prepared_mask?: GenerationDeliveryFileRef | null;
  delivery_context?: Record<string, unknown>;
  last_delivery_error?: string | null;
}

export interface GenerationDeliveryLeaseStateMessage {
  type: "lease_state";
  data: {
    project_id: string;
    active: boolean;
  };
}

export interface GenerationDeliveryHandshakeMessage {
  type: "handshake";
  data: {
    instance_id: string;
    instanceId?: string;
    previous_instance_id?: string | null;
    instance_changed?: boolean;
  };
}

export interface GenerationDeliveryRadianceEventMessage {
  type: "radiance_event";
  data: RadianceDeliveryEvent;
  project_id?: string;
}

export interface GenerationDeliveryUpdateMessage {
  type: "delivery_update";
  data: { delivery: GenerationDeliveryManifest };
}

export interface GenerationDeliverySnapshotMessage {
  type: "snapshot";
  data: {
    project_id: string;
    deliveries?: GenerationDeliveryManifest[];
    instance_id?: string;
    provider_events?: RadianceDeliveryEvent[];
  };
}

export type GenerationDeliveryMessage =
  | GenerationDeliveryLeaseStateMessage
  | GenerationDeliveryHandshakeMessage
  | GenerationDeliveryRadianceEventMessage
  | GenerationDeliveryUpdateMessage
  | GenerationDeliverySnapshotMessage;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGenerationDeliveryMessage(
  value: unknown,
): value is GenerationDeliveryMessage {
  if (!isRecord(value) || typeof value.type !== "string" || !isRecord(value.data)) {
    return false;
  }

  return (
    value.type === "lease_state" ||
    value.type === "handshake" ||
    value.type === "radiance_event" ||
    value.type === "delivery_update" ||
    value.type === "snapshot"
  );
}

export function parseGenerationDeliveryMessage(
  raw: string,
): GenerationDeliveryMessage | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isGenerationDeliveryMessage(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
