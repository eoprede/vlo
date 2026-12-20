import { API_BASE_URL } from "../../../config";
import type { GenerationJobOutput } from "../types";
import type {
  RadianceCapabilityManifest,
  RadianceGenerateResponse,
  RadianceGenerationRequest,
  RadianceJobsResponse,
  RadianceModelInfo,
  RadianceParameterDefinition,
} from "../radiance/types";

export const RADIANCE_BACKEND_INSTANCE_STORAGE_KEY =
  "vlo.radiance.backendInstanceId";

export interface RadianceRequestOptions {
  signal?: AbortSignal;
}

export interface RadianceRefreshOptions extends RadianceRequestOptions {
  loadModel?: boolean;
}

const VLO_OUTPUT_PREFIXES = [
  `${API_BASE_URL}/radiance/`,
  "/radiance/",
  `${API_BASE_URL}/app/generation-delivery/`,
  "/app/generation-delivery/",
];

function isVloOutputPath(path: string): boolean {
  return VLO_OUTPUT_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function radianceOutputUrl(generationId: string, filename: string): string {
  return `${API_BASE_URL}/radiance/outputs/${encodeURIComponent(generationId)}/${encodeURIComponent(filename)}`;
}

/** Keep only VLO-owned download URLs; provider URLs are never fetched by the browser. */
export function resolveVloOutputUrl(value: string): string | null {
  if (value.startsWith("/") && isVloOutputPath(value)) return value;
  try {
    const parsed = new URL(value);
    if (isVloOutputPath(parsed.pathname)) {
      return `${parsed.pathname}${parsed.search}`;
    }
  } catch {
    // Relative provider paths are not VLO delivery URLs either.
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function responseError(operation: string, response: Response): Promise<Error> {
  const body = await response.text();
  let message = body.trim();
  if (message) {
    try {
      const parsed = JSON.parse(message) as unknown;
      if (isRecord(parsed) && typeof parsed.detail === "string") {
        message = parsed.detail;
      }
    } catch {
      // A non-JSON proxy or server error is still useful as the error text.
    }
  }
  return new Error(
    message.length > 0
      ? `${operation} failed: ${message}`
      : `${operation} failed (${response.status})`,
  );
}

async function requestJson<T>(
  operation: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, init);
  if (!response.ok) throw await responseError(operation, response);
  return (await response.json()) as T;
}

function normalizeParameter(value: unknown): RadianceParameterDefinition | null {
  if (!isRecord(value) || typeof value.name !== "string") return null;
  const dataType = value.data_type ?? value.type;
  if (typeof dataType !== "string" || dataType.length === 0) return null;
  const parameter: RadianceParameterDefinition = {
    name: value.name,
    data_type: dataType,
    required: value.required === true,
    advanced: value.advanced === true,
    depends_on: Array.isArray(value.depends_on)
      ? value.depends_on.filter((item): item is string => typeof item === "string")
      : [],
    nullable: value.nullable === true,
    choices: Array.isArray(value.choices) ? value.choices : [],
  };
  if (typeof value.api_field === "string") parameter.api_field = value.api_field;
  if (typeof value.minimum === "number") parameter.minimum = value.minimum;
  if (typeof value.maximum === "number") parameter.maximum = value.maximum;
  // Checking property presence, rather than truthiness, preserves explicit
  // null, false, zero, and empty defaults.
  if (Object.prototype.hasOwnProperty.call(value, "default")) {
    parameter.default = value.default;
  }
  return parameter;
}

function normalizeManifest(payload: unknown): RadianceCapabilityManifest {
  if (!isRecord(payload) || typeof payload.model !== "string") {
    throw new Error("Radiance capability response is invalid");
  }
  const schemaVersion = payload.schema_version;
  if (typeof schemaVersion !== "number" && typeof schemaVersion !== "string") {
    throw new Error("Radiance capability response has no schema version");
  }
  const parameters = Array.isArray(payload.parameters)
    ? payload.parameters
        .map(normalizeParameter)
        .filter((parameter): parameter is RadianceParameterDefinition => parameter !== null)
    : [];
  const capabilities = isRecord(payload.capabilities) ? payload.capabilities : {};
  const manifest: RadianceCapabilityManifest = {
    model: payload.model,
    schema_version: schemaVersion,
    capabilities,
    parameters,
  };
  if (isRecord(payload.model_load)) manifest.model_load = payload.model_load;
  return manifest;
}

export async function listRadianceModels(
  options: RadianceRequestOptions = {},
): Promise<RadianceModelInfo[]> {
  const payload = await requestJson<unknown>("Radiance model list", "/radiance/models", {
    signal: options.signal,
  });
  if (!isRecord(payload) || !Array.isArray(payload.models)) return [];
  return payload.models.flatMap((item): RadianceModelInfo[] => {
    if (typeof item === "string" && item.trim().length > 0) return [{ id: item }];
    if (!isRecord(item)) return [];
    const id = item.id ?? item.model ?? item.name;
    if (typeof id !== "string" || id.trim().length === 0) return [];
    const model: RadianceModelInfo = { id };
    if (typeof item.name === "string") model.name = item.name;
    if (typeof item.revision === "string") model.revision = item.revision;
    return [model];
  });
}

export async function getRadianceCapabilities(
  model: string,
  options: RadianceRequestOptions = {},
): Promise<RadianceCapabilityManifest> {
  const payload = await requestJson<unknown>(
    "Radiance capability fetch",
    `/radiance/capabilities?model=${encodeURIComponent(model)}`,
    { signal: options.signal },
  );
  return normalizeManifest(payload);
}

export async function refreshRadianceCapabilities(
  model: string,
  options: RadianceRefreshOptions = {},
): Promise<RadianceCapabilityManifest> {
  const payload = await requestJson<unknown>(
    "Radiance capability refresh",
    "/radiance/capabilities/refresh",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, load_model: options.loadModel === true }),
      signal: options.signal,
    },
  );
  return normalizeManifest(payload);
}

export async function generateRadiance(
  request: RadianceGenerationRequest,
  options: RadianceRequestOptions = {},
): Promise<RadianceGenerateResponse> {
  return requestJson<RadianceGenerateResponse>("Radiance generation", "/radiance/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
    signal: options.signal,
  });
}

export async function getRadianceJobs(
  options: RadianceRequestOptions = {},
): Promise<RadianceJobsResponse> {
  return requestJson<RadianceJobsResponse>("Radiance job list", "/radiance/jobs", {
    signal: options.signal,
  });
}

export async function cancelRadianceGeneration(
  generationId: string,
  options: RadianceRequestOptions = {},
): Promise<Record<string, unknown>> {
  return requestJson<Record<string, unknown>>("Radiance cancellation", "/radiance/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ generation_id: generationId }),
    signal: options.signal,
  });
}

export async function uploadRadianceAsset(
  projectId: string,
  assetId: string,
  file: Blob,
  filename = "asset",
  options: RadianceRequestOptions = {},
): Promise<Record<string, unknown>> {
  const form = new FormData();
  form.append("projectId", projectId);
  form.append("assetId", assetId);
  form.append("file", file, filename);
  return requestJson<Record<string, unknown>>(
    "Radiance asset upload",
    "/radiance/assets/upload",
    { method: "POST", body: form, signal: options.signal },
  );
}

/** Download a finalized provider output through VLO, never directly from Radiance. */
export async function fetchRadianceOutputAsFile(
  output: GenerationJobOutput,
  generationId?: string,
): Promise<File> {
  const candidate = output.download_url ?? output.viewUrl;
  const downloadUrl = candidate ? resolveVloOutputUrl(candidate) : null;
  const response = await fetch(
    downloadUrl ?? radianceOutputUrl(generationId ?? "output", output.filename),
  );
  if (!response.ok) throw await responseError("Radiance output download", response);
  const blob = await response.blob();
  return new File([blob], output.filename, {
    type: output.mime_type ?? blob.type,
  });
}
