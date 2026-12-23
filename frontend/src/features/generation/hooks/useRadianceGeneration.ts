import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { API_BASE_URL } from "../../../config";
import { getRuntimeSettings } from "../../../services/runtimeApi";
import { subscribeRadianceSettingsChanged } from "../radiance/settingsEvents";
import type { Asset, RadianceGenerationManifest } from "../../../types/Asset";
import { useProjectStore } from "../../project";
import { useAssetStore } from "../../userAssets";
import { GenerationDeliveryWebSocket } from "../services/GenerationDeliveryWebSocket";
import type {
  GenerationDeliveryManifest,
  GenerationDeliveryMessage,
} from "../services/generationDeliveryApi";
import { generationSubmissionContributors } from "../services/generationSubmissionContributors";
import {
  generateRadiance,
  getRadianceCapabilities,
  getRadianceJobs,
  listRadianceModels,
  refreshRadianceCapabilities,
  cancelRadianceGeneration,
  uploadRadianceAsset,
  radianceOutputUrl,
  resolveVloOutputUrl,
  RADIANCE_BACKEND_INSTANCE_STORAGE_KEY,
} from "../services/radianceBackendApi";
import type {
  RadianceCapabilityManifest,
  RadianceDeliveryEvent,
  RadianceGenerationController,
  RadianceGenerationJob,
  RadianceGenerationStatus,
  RadianceModelInfo,
  RadianceOperation,
  RadianceOutput,
  RadianceQueueSnapshot,
  RadianceQueueStatus,
  RadianceReferenceInput,
  RadianceReferenceResolution,
} from "../radiance/types";
import {
  makePreparedAssetId,
  prepareImageFileFit,
  prepareVideoFileFit,
} from "../radiance/mediaPrep";
import { filterReferencesForOperation } from "../radiance/capabilities";
import { getRadianceGenerationReadiness } from "../radiance/readiness";
import {
  applyRadianceSubmissionContributions,
  createRadianceSubmissionSession,
} from "../radiance/submission";
import {
  registerRadianceRegenerationHandler,
  radianceManifestForAsset,
} from "../radiance/regenerator";
import {
  importRadianceOutput,
  radianceOutputImportKey,
} from "../utils/radianceOutputImport";

const RADIANCE_ACTIVE_JOBS_STORAGE_PREFIX = "vlo.radiance.activeJobs.";

const STATUS_VALUES = new Set<RadianceGenerationStatus>([
  "submitting",
  "queued",
  "running",
  "streaming",
  "partial",
  "completed",
  "downloading",
  "succeeded",
  "failed",
  "cancelled",
  "expired",
  "output_unavailable",
  "interrupted",
]);
const TERMINAL_STATUSES = new Set<RadianceGenerationStatus>([
  "succeeded",
  "failed",
  "cancelled",
  "expired",
  "output_unavailable",
  "interrupted",
]);

export interface UseRadianceGenerationOptions {
  projectId?: string | null;
  deliveryClient?: GenerationDeliveryWebSocket | null;
  assets?: readonly Asset[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Radiance request failed";
}

function readStorage(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Storage can be unavailable in private browsing; the in-memory controller
    // still works for the current page.
  }
}

function normalizeStatus(value: unknown): RadianceGenerationStatus {
  if (typeof value !== "string") return "running";
  const normalized = value.trim().toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
  const aliases: Record<string, RadianceGenerationStatus> = {
    canceled: "cancelled",
    done: "completed",
    success: "completed",
    succeeded: "succeeded",
    error: "failed",
    pending: "queued",
    processing: "running",
    in_progress: "running",
    generating: "running",
    image_generation: "streaming",
    video_generation: "running",
  };
  const candidate = aliases[normalized] ?? normalized;
  return STATUS_VALUES.has(candidate as RadianceGenerationStatus)
    ? (candidate as RadianceGenerationStatus)
    : "running";
}

function isActiveStatus(status: RadianceGenerationStatus): boolean {
  return !TERMINAL_STATUSES.has(status);
}

function normalizeOperation(value: unknown): RadianceOperation {
  return value === "edit" || value === "video" ? value : "image";
}

function operationFromEvent(
  value: Record<string, unknown>,
  fallback: RadianceOperation,
): RadianceOperation {
  const eventName = [value.event, value.type]
    .filter((item): item is string => typeof item === "string")
    .join(" ")
    .toLowerCase();
  if (eventName.includes("video")) return "video";
  if (eventName.includes("image")) {
    return eventName.includes("edit") ? "edit" : "image";
  }
  if (typeof value.b64_json === "string" || typeof value.b64 === "string") {
    return "image";
  }
  return fallback;
}

function timestamp(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  // Backend timestamps are seconds; frontend job timestamps are milliseconds.
  return value < 1_000_000_000_000 ? value * 1000 : value;
}

function progressValue(value: unknown, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  // Radiance reports a fraction while older delivery producers may report a
  // percentage. The controller exposes one consistent 0–100 scale.
  const percentage = value >= 0 && value <= 1 ? value * 100 : value;
  return Math.max(0, Math.min(100, percentage));
}

function outputFilename(
  value: Record<string, unknown>,
  generationId: string,
  operation: RadianceOperation,
  index: number,
): string {
  const explicit = value.filename ?? value.output_filename ?? value.name;
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return explicit.split(/[\\/]/).pop() || explicit;
  }
  if (typeof value.path === "string" && value.path.length > 0) {
    const basename = value.path.split(/[\\/]/).pop();
    if (basename) return basename;
  }
  const mimeType = value.mime_type ?? value.mimeType;
  const extension = operation === "video" ||
    (typeof mimeType === "string" && mimeType.startsWith("video/"))
    ? ".mp4"
    : ".png";
  const base = generationId || "radiance-output";
  return index > 0 ? `${base}-${index + 1}${extension}` : `${base}${extension}`;
}

function outputFromUnknown(
  value: unknown,
  generationId: string,
  operation: RadianceOperation,
  index = 0,
): RadianceOutput | null {
  if (!isRecord(value)) return null;
  const contentKeys = [
    "url",
    "download_url",
    "downloadUrl",
    "viewUrl",
    "view_url",
    "path",
    "b64_json",
    "b64",
  ];
  if (!contentKeys.some((key) => typeof value[key] === "string" && value[key].length > 0)) {
    return null;
  }
  const filename = outputFilename(value, generationId, operation, index);
  const rawUrl = value.download_url ?? value.viewUrl ?? value.view_url ?? value.url ?? value.downloadUrl;
  const vloUrl = typeof rawUrl === "string" ? resolveVloOutputUrl(rawUrl) : null;
  const output: RadianceOutput = {
    filename,
    url: vloUrl ?? radianceOutputUrl(generationId, filename),
  };
  const mimeType = value.mime_type ?? value.mimeType;
  if (typeof mimeType === "string") output.mimeType = mimeType;
  if (typeof value.subfolder === "string") output.subfolder = value.subfolder;
  if (typeof value.type === "string") output.type = value.type;
  return output;
}

function outputIdentity(output: RadianceOutput): string {
  return JSON.stringify([
    output.filename,
    output.subfolder ?? "",
    output.type ?? "",
    output.url,
  ]);
}

function collectOutputs(
  value: unknown,
  generationId: string,
  operation: RadianceOperation,
): RadianceOutput[] {
  if (!isRecord(value)) return [];
  const outputs: RadianceOutput[] = [];
  for (const key of ["outputs", "output"]) {
    const candidate = value[key];
    if (Array.isArray(candidate)) {
      outputs.push(...candidate
        .map((item, index) => outputFromUnknown(item, generationId, operation, index))
        .filter((item): item is RadianceOutput => item !== null));
    } else {
      const output = outputFromUnknown(candidate, generationId, operation);
      if (output) outputs.push(output);
    }
  }
  if (!Array.isArray(value.outputs) && value.output == null) {
    const single = outputFromUnknown(value, generationId, operation);
    if (single) outputs.push(single);
  }
  for (const key of ["data", "job", "manifest", "media_metadata"]) {
    const nested = value[key];
    if (isRecord(nested)) outputs.push(...collectOutputs(nested, generationId, operation));
  }
  const seen = new Set<string>();
  return outputs.filter((output) => {
    const identity = outputIdentity(output);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

function hasFinalizedOutputMetadata(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.path === "string" && value.path.length > 0) return true;
  for (const key of ["viewUrl", "view_url", "download_url", "downloadUrl"]) {
    const candidate = value[key];
    if (typeof candidate === "string" && resolveVloOutputUrl(candidate) !== null) return true;
  }
  for (const key of ["outputs", "output", "data", "job", "manifest", "media_metadata"]) {
    const nested = value[key];
    if (Array.isArray(nested) && nested.some(hasFinalizedOutputMetadata)) return true;
    if (isRecord(nested) && hasFinalizedOutputMetadata(nested)) return true;
  }
  return false;
}

function jobProjectId(value: unknown): string | null {
  if (!isRecord(value)) return null;
  for (const key of ["project_id", "projectId"]) {
    if (typeof value[key] === "string") return value[key];
  }
  for (const key of ["data", "manifest", "job"]) {
    const nested = value[key];
    if (!isRecord(nested)) continue;
    for (const projectKey of ["project_id", "projectId"]) {
      if (typeof nested[projectKey] === "string") return nested[projectKey];
    }
  }
  return null;
}

function jobBelongsToProject(value: unknown, projectId: string | null): boolean {
  if (!projectId) return true;
  return jobProjectId(value) === projectId;
}

function generationManifestFromUnknown(
  value: Record<string, unknown>,
): RadianceGenerationManifest | undefined {
  for (const key of [
    "manifest",
    "generation_manifest",
    "generationManifest",
    "radiance_manifest",
  ]) {
    const candidate = value[key];
    if (!isRecord(candidate)) continue;
    if (
      typeof candidate.generation_id !== "string" &&
      !isRecord(candidate.submitted_parameters)
    ) {
      continue;
    }
    return candidate as RadianceGenerationManifest;
  }
  return undefined;
}

function jobFromUnknown(
  value: unknown,
  existing: RadianceGenerationJob | undefined,
  fallbackModel: string,
  fallbackOperation: RadianceOperation = "image",
): RadianceGenerationJob | null {
  if (!isRecord(value)) return null;
  const generationId = value.generation_id ?? value.generationId;
  if (typeof generationId !== "string" || generationId.length === 0) return null;
  const data = isRecord(value.data) ? value.data : {};
  const source = { ...data, ...value };
  const manifest = generationManifestFromUnknown(source);
  const now = Date.now();
  const status = normalizeStatus(source.status ?? source.state);
  const jobIdValue = source.job_id ?? source.radiance_job_id ?? source.jobId;
  const createdAt = timestamp(
    source.created_at ?? source.createdAt,
    existing?.createdAt ?? now,
  );
  const updatedAt = timestamp(
    source.updated_at ?? source.updatedAt,
    existing?.updatedAt ?? now,
  );
  const operation = normalizeOperation(
    source.operation ?? operationFromEvent(source, existing?.operation ?? fallbackOperation),
  );
  const shouldCollectOutputs = status !== "partial" && (
    status === "succeeded" ||
    (status === "completed" && operation !== "video") ||
    hasFinalizedOutputMetadata(source)
  );
  const outputs = [
    ...(existing?.outputs ?? []),
    ...(shouldCollectOutputs ? collectOutputs(source, generationId, operation) : []),
  ].filter((output, index, all) =>
    all.findIndex((candidate) => outputIdentity(candidate) === outputIdentity(output)) === index,
  );
  const job: RadianceGenerationJob = {
    generationId,
    jobId: typeof jobIdValue === "string" ? jobIdValue : existing?.jobId ?? null,
    status,
    progress: progressValue(source.progress, existing?.progress ?? 0),
    error: typeof source.error === "string" ? source.error : existing?.error ?? null,
    operation,
    model:
      typeof source.model === "string" && source.model.length > 0
        ? source.model
        : existing?.model ?? fallbackModel,
    createdAt,
    updatedAt,
    outputs,
    manifest: manifest ?? existing?.manifest,
  };
  return job;
}

function readStoredJobs(projectId: string | null): RadianceGenerationJob[] {
  if (!projectId) return [];
  const raw = readStorage(`${RADIANCE_ACTIVE_JOBS_STORAGE_PREFIX}${projectId}`);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => jobFromUnknown(item, undefined, ""))
      .filter((job): job is RadianceGenerationJob => job !== null)
      .filter((job) => isActiveStatus(job.status));
  } catch {
    return [];
  }
}

function emptyQueue(): RadianceQueueStatus {
  return {
    active: [],
    pending: [],
    activeCount: 0,
    pendingCount: 0,
    maxActive: 1,
    maxPending: 8,
    instanceId: null,
  };
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function normalizeQueue(
  snapshot: RadianceQueueSnapshot | undefined,
  jobs: RadianceGenerationJob[],
  instanceId: string | null,
  projectId: string | null = null,
): RadianceQueueStatus {
  const byId = new Map(jobs.map((job) => [job.generationId, job]));
  const readEntries = (value: unknown): RadianceGenerationJob[] => {
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry): RadianceGenerationJob[] => {
      const entryId = typeof entry === "string"
        ? entry
        : isRecord(entry) && typeof entry.generation_id === "string"
          ? entry.generation_id
          : null;
      const knownJob = entryId ? byId.get(entryId) : undefined;
      if (knownJob) return [knownJob];
      if (!jobBelongsToProject(entry, projectId)) return [];
      const job = jobFromUnknown(entry, knownJob, "");
      return job ? [job] : [];
    });
  };
  const active = readEntries(snapshot?.active ?? snapshot?.active_jobs);
  const pending = readEntries(snapshot?.pending ?? snapshot?.pending_jobs);
  return {
    active,
    pending,
    activeCount: projectId
      ? active.length
      : numberValue(snapshot?.active_count, active.length),
    pendingCount: projectId
      ? pending.length
      : numberValue(snapshot?.pending_count, pending.length),
    maxActive: numberValue(snapshot?.max_active ?? snapshot?.active_limit, 1),
    maxPending: numberValue(snapshot?.max_pending ?? snapshot?.pending_limit, 8),
    instanceId:
      typeof snapshot?.instance_id === "string"
        ? snapshot.instance_id
        : typeof snapshot?.instanceId === "string"
          ? snapshot.instanceId
          : instanceId,
  };
}

function deliveryEventFromManifest(
  manifest: GenerationDeliveryManifest,
): RadianceDeliveryEvent | null {
  const context = manifest.delivery_context;
  const contextGenerationId = typeof context?.generation_id === "string"
    ? context.generation_id
    : null;
  // Deliveries without a Radiance marker or generation id are not Radiance jobs.
  if (context?.provider !== "radiance" && !contextGenerationId) {
    return null;
  }
  const generationId = contextGenerationId ?? manifest.prompt_id;
  if (!generationId) return null;
  const status = manifest.status === "completed_pending_ack"
    ? "succeeded"
    : manifest.status === "error"
      ? "failed"
      : manifest.status;
  const jobId = typeof context?.job_id === "string"
    ? context.job_id
    : typeof context?.radiance_job_id === "string"
      ? context.radiance_job_id
      : null;
  return {
    generation_id: generationId,
    status,
    event: status,
    job_id: jobId,
    progress: manifest.progress,
    error: manifest.error ?? manifest.last_delivery_error ?? null,
    project_id: manifest.project_id,
    data: {
      ...(context ?? {}),
      outputs: manifest.outputs,
      project_id: manifest.project_id,
    },
  };
}

export function useRadianceGeneration(
  options: UseRadianceGenerationOptions = {},
): RadianceGenerationController {
  const storeProject = useProjectStore((state) => state.project);
  const storeAssets = useAssetStore((state) => state.assets);
  const projectId = options.projectId === undefined ? storeProject?.id ?? null : options.projectId;
  const assets = options.assets ?? storeAssets;
  const deliveryClient = options.deliveryClient ?? null;

  const [models, setModels] = useState<RadianceModelInfo[]>([]);
  const [selectedModel, setSelectedModel] = useState("");
  const selectedModelRef = useRef("");
  const [manifest, setManifest] = useState<RadianceCapabilityManifest | null>(null);
  const [operation, setOperation] = useState<RadianceOperation>("image");
  const [prompt, setPrompt] = useState("");
  const [parameters, setParameters] = useState<Record<string, unknown>>({});
  const [overriddenParameters, setOverriddenParameters] = useState<Record<string, unknown>>({});
  const [references, setReferences] = useState<RadianceReferenceInput[]>([]);
  const [preparedFiles, setPreparedFiles] = useState<ReadonlyMap<string, File>>(
    () => new Map(),
  );
  const [referenceResolution, setReferenceResolutionState] =
    useState<RadianceReferenceResolution>("keep");
  const [queue, setQueue] = useState<RadianceQueueStatus>(emptyQueue);
  const [jobs, setJobs] = useState<RadianceGenerationJob[]>(() => readStoredJobs(projectId));
  const jobsRef = useRef(jobs);
  const importedOutputsRef = useRef(new Set<string>());
  const pendingOutputsRef = useRef(new Set<string>());
  const retryCountsRef = useRef(new Map<string, number>());
  const mountedRef = useRef(true);
  const [backendInstanceId, setBackendInstanceId] = useState<string | null>(() =>
    readStorage(RADIANCE_BACKEND_INSTANCE_STORAGE_KEY),
  );
  const backendInstanceIdRef = useRef(backendInstanceId);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [radianceBaseUrl, setRadianceBaseUrl] = useState<string | null>(null);
  const [settingsReload, setSettingsReload] = useState(0);
  const capabilityRequestRef = useRef(0);
  const regenerationHandlerRef = useRef<(asset: Asset) => Promise<void>>(async () => undefined);

  useEffect(() => {
    const restoredJobs = readStoredJobs(projectId);
    jobsRef.current = restoredJobs;
    // Restore the persisted project snapshot when the project changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setJobs(restoredJobs);
    const storedInstance = readStorage(RADIANCE_BACKEND_INSTANCE_STORAGE_KEY);
    backendInstanceIdRef.current = storedInstance;
    setBackendInstanceId(storedInstance);
  }, [projectId]);

  const commitJobs = useCallback((updater: (current: RadianceGenerationJob[]) => RadianceGenerationJob[]) => {
    const next = updater(jobsRef.current);
    jobsRef.current = next;
    setJobs(next);
  }, []);

  const updateBackendInstance = useCallback((instanceId: string | null) => {
    backendInstanceIdRef.current = instanceId;
    setBackendInstanceId(instanceId);
    if (instanceId) writeStorage(RADIANCE_BACKEND_INSTANCE_STORAGE_KEY, instanceId);
  }, []);

  const markActiveInterrupted = useCallback((message: string) => {
    commitJobs((current) =>
      current.map((job) =>
        isActiveStatus(job.status)
          ? { ...job, status: "interrupted", error: message, updatedAt: Date.now() }
          : job,
      ),
    );
  }, [commitJobs]);

  const applyEvent = useCallback((event: RadianceDeliveryEvent) => {
    if (!event || typeof event.generation_id !== "string") return;
    if (event.project_id && projectId && event.project_id !== projectId) return;
    const eventInstance = event.instance_id ?? event.instanceId;
    if (
      eventInstance &&
      backendInstanceIdRef.current &&
      eventInstance !== backendInstanceIdRef.current
    ) {
      // A delayed event from the previous backend must not revert the live
      // instance identity or reopen work interrupted by the new process.
      return;
    }
    if (eventInstance && !backendInstanceIdRef.current) {
      updateBackendInstance(eventInstance);
    }
    const existing = jobsRef.current.find((job) => job.generationId === event.generation_id);
    const nextStatus = normalizeStatus(event.status);
    const next = jobFromUnknown(event, existing, selectedModelRef.current, operation);
    if (!next) return;
    const retainedStatus = existing && TERMINAL_STATUSES.has(existing.status)
      ? existing.status
      : nextStatus;
    const retained: RadianceGenerationJob = {
      ...next,
      status: retainedStatus,
      error: existing && TERMINAL_STATUSES.has(existing.status) ? existing.error : next.error,
      outputs: next.outputs,
    };
    commitJobs((current) => {
      const index = current.findIndex((job) => job.generationId === event.generation_id);
      if (index < 0) return [...current, retained];
      const copy = [...current];
      copy[index] = retained;
      return copy;
    });
    if (event.error && (retainedStatus === "failed" || retainedStatus === "interrupted")) {
      setError(event.error);
    }
  }, [commitJobs, operation, projectId, updateBackendInstance]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const scheduleImport = useCallback(
    (job: RadianceGenerationJob, output: RadianceOutput) => {
      const importKey = `${projectId ?? ""}:${radianceOutputImportKey(job, output)}`;
      if (
        importedOutputsRef.current.has(importKey) ||
        pendingOutputsRef.current.has(importKey)
      ) {
        return;
      }
      pendingOutputsRef.current.add(importKey);
      void importRadianceOutput(job, output)
        .then(() => {
          importedOutputsRef.current.add(importKey);
          pendingOutputsRef.current.delete(importKey);
          retryCountsRef.current.delete(importKey);
        })
        .catch((cause: unknown) => {
          pendingOutputsRef.current.delete(importKey);
          if (!mountedRef.current) return;
          setError(errorMessage(cause));
          const retries = retryCountsRef.current.get(importKey) ?? 0;
          if (retries >= 1) return;
          retryCountsRef.current.set(importKey, retries + 1);
          setTimeout(() => scheduleImport(job, output), 0);
        });
    },
    [projectId],
  );

  useEffect(() => {
    for (const job of jobs) {
      if (!TERMINAL_STATUSES.has(job.status)) continue;
      for (const output of job.outputs) scheduleImport(job, output);
    }
  }, [jobs, scheduleImport]);

  const changeOperation = useCallback((nextOperation: RadianceOperation) => {
    if (nextOperation === operation) return;
    setOperation(nextOperation);
    setReferences((current) =>
      filterReferencesForOperation(manifest, nextOperation, current),
    );
  }, [manifest, operation]);

  const selectModel = useCallback((model: string) => {
    selectedModelRef.current = model;
    setSelectedModel(model);
    setManifest(null);
    setParameters({});
    setOverriddenParameters({});
    setReferences([]);
    setPreparedFiles(new Map());
    setOperation("image");
    setError(null);
  }, []);

  const restoreRadianceGeneration = useCallback(async (asset: Asset) => {
    const radianceManifest = radianceManifestForAsset(asset);
    if (!radianceManifest?.model) {
      throw new Error("Regeneration is unavailable for this asset.");
    }
    const model = radianceManifest.model;
    capabilityRequestRef.current += 1;
    selectedModelRef.current = model;
    setSelectedModel(model);
    setManifest(null);
    setParameters({});
    setOverriddenParameters({});
    setReferences([]);
    setPreparedFiles(new Map());
    setError(null);
    try {
      const nextManifest = await getRadianceCapabilities(model);
      if (!mountedRef.current || selectedModelRef.current !== model) return;
      setManifest(nextManifest);
      setPrompt(radianceManifest.prompt ?? "");
      const nextOperation = normalizeOperation(radianceManifest.operation);
      changeOperation(nextOperation);
      const submitted = isRecord(radianceManifest.submitted_parameters)
        ? radianceManifest.submitted_parameters
        : {};
      const overridden = isRecord(radianceManifest.overridden_parameters)
        ? radianceManifest.overridden_parameters
        : {};
      setParameters({ ...submitted, ...overridden });
      setOverriddenParameters({ ...overridden });
      const referenceIds = Array.isArray(radianceManifest.reference_asset_ids)
        ? radianceManifest.reference_asset_ids.filter(
            (assetId): assetId is string => typeof assetId === "string",
          )
        : [];
      setReferences(
        referenceIds.map((assetId) => ({
          assetId,
          mediaKind: nextOperation === "edit" ? "edit_image" : "reference",
        })),
      );
    } catch (cause) {
      if (mountedRef.current && selectedModelRef.current === model) {
        setError(errorMessage(cause));
      }
      throw cause;
    }
  }, [changeOperation]);

  useEffect(() => {
    regenerationHandlerRef.current = restoreRadianceGeneration;
  }, [restoreRadianceGeneration]);
  useEffect(
    () =>
      registerRadianceRegenerationHandler((asset) =>
        regenerationHandlerRef.current(asset),
      ),
    [],
  );

  useEffect(
    () =>
      subscribeRadianceSettingsChanged(() => {
        setSettingsReload((current) => current + 1);
        void getRuntimeSettings()
          .then((payload) => {
            if (mountedRef.current) {
              setRadianceBaseUrl(payload.settings.radianceBaseUrl || null);
            }
          })
          .catch(() => undefined);
      }),
    [],
  );

  useEffect(() => {
    let active = true;
    // Model discovery is an external request; the loading flag is its UI state.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setIsLoading(true);
    listRadianceModels()
      .then((items) => {
        if (!active) return;
        setConnectionError(null);
        setModels(items);
        const current = selectedModelRef.current;
        const next = items.some((item) => item.id === current)
          ? current
          : items[0]?.id ?? "";
        if (next !== current) selectModel(next);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setError(errorMessage(cause));
        setConnectionError(errorMessage(cause));
        // The panel names the configured endpoint, so read it best-effort;
        // an unreachable VLO settings route must not mask the model error.
        void getRuntimeSettings()
          .then((payload) => {
            if (active) setRadianceBaseUrl(payload.settings.radianceBaseUrl || null);
          })
          .catch(() => undefined);
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectModel, settingsReload]);

  useEffect(() => {
    const model = selectedModel;
    if (!model) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setManifest(null);
      return;
    }
    const requestId = ++capabilityRequestRef.current;
    // The selected model invalidates all previously rendered controls.
    setManifest(null);
    setIsLoading(true);
    getRadianceCapabilities(model)
      .then((nextManifest) => {
        if (requestId !== capabilityRequestRef.current || selectedModelRef.current !== model) return;
        setManifest(nextManifest);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (requestId !== capabilityRequestRef.current || selectedModelRef.current !== model) return;
        setManifest(null);
        setError(errorMessage(cause));
      })
      .finally(() => {
        if (requestId === capabilityRequestRef.current) setIsLoading(false);
      });
  }, [selectedModel, settingsReload]);

  const refreshCapabilities = useCallback(async (refreshOptions: { loadModel?: boolean } = {}) => {
    const model = selectedModelRef.current;
    if (!model) return;
    const requestId = ++capabilityRequestRef.current;
    setIsRefreshing(true);
    setError(null);
    try {
      const nextManifest = await refreshRadianceCapabilities(model, {
        loadModel: refreshOptions.loadModel === true,
      });
      if (requestId !== capabilityRequestRef.current || selectedModelRef.current !== model) return;
      setManifest(nextManifest);
      setParameters({});
      setOverriddenParameters({});
    } catch (cause) {
      if (requestId === capabilityRequestRef.current) setError(errorMessage(cause));
    } finally {
      if (requestId === capabilityRequestRef.current) setIsRefreshing(false);
    }
  }, []);

  const refreshQueue = useCallback(async () => {
    try {
      const payload = await getRadianceJobs();
      const instanceId = payload.instance_id ?? payload.instanceId ?? payload.queue?.instance_id ?? null;
      const previousInstance = backendInstanceIdRef.current;
      const instanceChanged = Boolean(
        previousInstance && instanceId && previousInstance !== instanceId,
      );
      if (instanceChanged) {
        markActiveInterrupted("Backend restarted before generation completed");
      }
      const normalizedJobs = (payload.jobs ?? []).flatMap((rawJob) => {
        if (!jobBelongsToProject(rawJob, projectId)) return [];
        const job = jobFromUnknown(rawJob, jobsRef.current.find((candidate) =>
          isRecord(rawJob) && candidate.generationId === rawJob.generation_id,
        ), selectedModelRef.current);
        return job ? [job] : [];
      });
      const normalizedById = new Map(normalizedJobs.map((job) => [job.generationId, job]));
      // The jobs endpoint supplies queue status, not durable frontend recovery.
      // Only jobs already owned by this frontend are updated or interrupted.
      const reconciled = jobsRef.current.map((job) => {
        const normalized = normalizedById.get(job.generationId);
        if (normalized) {
          return TERMINAL_STATUSES.has(job.status) ? job : normalized;
        }
        if (!isActiveStatus(job.status)) return job;
        return {
          ...job,
          status: "interrupted" as const,
          error: instanceChanged
            ? "Backend restarted before generation completed"
            : "Backend tracking was lost",
          updatedAt: Date.now(),
        };
      });
      const queueJobs = [...reconciled];
      for (const job of normalizedJobs) {
        if (!queueJobs.some((candidate) => candidate.generationId === job.generationId)) {
          queueJobs.push(job);
        }
      }
      commitJobs(() => reconciled);
      if (instanceId) updateBackendInstance(instanceId);
      setQueue(normalizeQueue(payload.queue, queueJobs, instanceId, projectId));
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [commitJobs, markActiveInterrupted, projectId, updateBackendInstance]);

  useEffect(() => {
    // Queue snapshots are refreshed for each project and on mount.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refreshQueue();
  }, [projectId, refreshQueue]);

  useEffect(() => {
    if (!projectId) return;
    let ownedClient: GenerationDeliveryWebSocket | null = null;
    const client = deliveryClient ?? (() => {
      ownedClient = new GenerationDeliveryWebSocket(
        API_BASE_URL,
        projectId,
        readStorage(RADIANCE_BACKEND_INSTANCE_STORAGE_KEY),
      );
      ownedClient.connect();
      return ownedClient;
    })();
    const unsubscribe = client.onMessage((message: GenerationDeliveryMessage) => {
      if (message.type === "handshake") {
        const data = message.data;
        const instanceId = data.instance_id ?? data.instanceId ?? null;
        const previous = data.previous_instance_id;
        const changed = data.instance_changed === true ||
          (typeof previous === "string" && typeof instanceId === "string" && previous !== instanceId);
        if (instanceId) updateBackendInstance(instanceId);
        if (changed) markActiveInterrupted("Backend restarted before generation completed");
        return;
      }
      if (message.type === "radiance_event") {
        applyEvent(message.data);
        return;
      }
      if (message.type === "delivery_update") {
        const event = deliveryEventFromManifest(message.data.delivery);
        if (event) applyEvent(event);
        return;
      }
      if (message.type === "snapshot") {
        const instanceId = message.data.instance_id ?? null;
        if (instanceId && instanceId !== backendInstanceIdRef.current) {
          updateBackendInstance(instanceId);
          markActiveInterrupted("Backend restarted before generation completed");
        }
        const knownGenerationIds = new Set(
          jobsRef.current.map((job) => job.generationId),
        );
        for (const event of message.data.provider_events ?? []) {
          if (knownGenerationIds.has(event.generation_id)) applyEvent(event);
        }
        for (const delivery of message.data.deliveries ?? []) {
          const event = deliveryEventFromManifest(delivery);
          if (event && knownGenerationIds.has(event.generation_id)) applyEvent(event);
        }
      }
    });
    return () => {
      unsubscribe();
      ownedClient?.disconnect();
    };
  }, [applyEvent, deliveryClient, markActiveInterrupted, projectId, updateBackendInstance]);

  useEffect(() => {
    if (!projectId) return;
    const activeJobs = jobs.filter((job) => isActiveStatus(job.status));
    writeStorage(
      `${RADIANCE_ACTIVE_JOBS_STORAGE_PREFIX}${projectId}`,
      JSON.stringify(activeJobs),
    );
  }, [jobs, projectId]);

  const setParameter = useCallback((name: string, value: unknown) => {
    setParameters((current) => ({ ...current, [name]: value }));
    setOverriddenParameters((current) => ({ ...current, [name]: value }));
  }, []);

  const clearParameter = useCallback((name: string) => {
    setParameters((current) => {
      const next = { ...current };
      delete next[name];
      return next;
    });
    setOverriddenParameters((current) => {
      const next = { ...current };
      delete next[name];
      return next;
    });
  }, []);

  const setPreparedFile = useCallback((assetId: string, file: File) => {
    setPreparedFiles((current) => new Map(current).set(assetId, file));
  }, []);

  const setReferenceResolution = useCallback(
    (value: RadianceReferenceResolution) => setReferenceResolutionState(value),
    [],
  );

  const generate = useCallback(async (): Promise<string | null> => {
    const model = selectedModelRef.current;
    const currentManifest = manifest;
    if (!projectId) {
      setError("No active project is loaded");
      return null;
    }
    if (!model || !currentManifest) {
      setError("Capabilities are unavailable for the selected model");
      return null;
    }
    const readiness = getRadianceGenerationReadiness({
      selectedModel: model,
      manifest: currentManifest,
      operation,
      isLoading,
      isRefreshing,
      isGenerating,
    });
    if (!readiness.canSubmit || !readiness.manifest) {
      setError("Radiance generation is not ready for the selected model");
      return null;
    }
    const activeManifest = readiness.manifest;
    setIsGenerating(true);
    setError(null);
    try {
      const submissionController = {
        selectedModel: model,
        backendInstanceId: backendInstanceIdRef.current,
        operation,
        prompt,
        parameters,
        overriddenParameters,
        references,
        manifest: activeManifest,
        isLoading,
        isRefreshing,
        error,
        isGenerating,
        queue,
      };
      const submissionSession = createRadianceSubmissionSession(
        submissionController,
        assets,
      );
      const contributedEffects = generationSubmissionContributors.collect(
        submissionSession,
        {
          sourceId: model || null,
          instanceId: backendInstanceIdRef.current,
          fingerprint: submissionSession.workflow.fingerprint,
        },
      );
      const submission = applyRadianceSubmissionContributions(
        submissionController,
        contributedEffects,
      );
      if (submission.error) {
        setError(submission.error);
        return null;
      }
      const submittedReferences = filterReferencesForOperation(
        activeManifest,
        operation,
        submission.references,
      );
      // Prepared files (captured frames, trimmed fragments, fit copies) live
      // only in this controller, so they are uploaded under their synthetic
      // IDs before submission. With "fit", unprepared image/video references
      // are fetched from the asset's static URL / local file, downscaled
      // into the selected output size, and replaced by fresh prepared IDs.
      // Audio and song-guide references are never fitted.
      const sizeDefinition = activeManifest.parameters.find(
        (parameter) => parameter.data_type === "size" || parameter.name === "size",
      );
      const rawSizeValue: unknown = sizeDefinition
        ? submission.parameters[sizeDefinition.name]
        : undefined;
      const sizeValue = typeof rawSizeValue === "string" ? rawSizeValue : null;
      const uploads = new Map<string, File>(preparedFiles);
      let finalReferences = submittedReferences;
      if (referenceResolution === "fit" && sizeValue) {
        finalReferences = [];
        for (const reference of submittedReferences) {
          if (uploads.has(reference.assetId) || reference.mediaKind === "song_guide") {
            finalReferences.push(reference);
            continue;
          }
          const asset = assets.find((candidate) => candidate.id === reference.assetId);
          if (!asset || (asset.type !== "image" && asset.type !== "video")) {
            finalReferences.push(reference);
            continue;
          }
          let sourceFile: File | null = asset.file ?? null;
          if (!sourceFile && asset.src) {
            const response = await fetch(asset.src);
            if (!response.ok) throw new Error(`Failed to read asset ${asset.id}`);
            const blob = await response.blob();
            const fallbackType = asset.type === "video" ? "video/mp4" : "image/png";
            sourceFile = new File([blob], asset.name, { type: blob.type || fallbackType });
          }
          if (!sourceFile) {
            finalReferences.push(reference);
            continue;
          }
          const fitted =
            asset.type === "image"
              ? await prepareImageFileFit(sourceFile, sizeValue)
              : await prepareVideoFileFit(sourceFile, sizeValue);
          if (fitted === sourceFile) {
            finalReferences.push(reference);
            continue;
          }
          const preparedId = makePreparedAssetId();
          uploads.set(preparedId, fitted);
          finalReferences.push({ ...reference, assetId: preparedId });
        }
      }
      // Browser-only assets are uploaded under their VLO IDs. Disk-backed
      // assets remain ID-only requests so the backend performs resolution and
      // media-kind validation using its project stores.
      for (const reference of finalReferences) {
        const prepared = uploads.get(reference.assetId);
        if (prepared) {
          await uploadRadianceAsset(projectId, reference.assetId, prepared, prepared.name);
          continue;
        }
        const asset = assets.find((candidate) => candidate.id === reference.assetId);
        if (!asset) continue;
        if (asset.file) {
          await uploadRadianceAsset(projectId, asset.id, asset.file, asset.name);
        } else if (asset.src.startsWith("blob:")) {
          const response = await fetch(asset.src);
          if (!response.ok) throw new Error(`Failed to read asset ${asset.id}`);
          await uploadRadianceAsset(projectId, asset.id, await response.blob(), asset.name);
        }
      }
      const mapParameters = (values: Record<string, unknown>): Record<string, unknown> => {
        // The backend validates capability names and performs api_field
        // mapping itself; forwarding aliases here would reject valid requests.
        return { ...values };
      };
      const generationId = globalThis.crypto.randomUUID();
      const response = await generateRadiance({
        model,
        prompt: submission.prompt,
        operation,
        parameters: mapParameters(submission.parameters),
        references: finalReferences,
        projectId,
        generationId,
        clientSubmissionId: globalThis.crypto.randomUUID(),
        overriddenParameters: mapParameters(submission.overriddenParameters),
        capabilityManifestVersion: activeManifest.schema_version,
      });
      const responseInstance = response.instance_id ?? response.instanceId;
      if (responseInstance) updateBackendInstance(responseInstance);
      const events = response.events ?? [
        {
          generation_id: response.generation_id,
          status: response.status,
          job_id: response.job_id ?? null,
          data: {},
        },
      ];
      for (const event of events) applyEvent(event);
      if (response.queue) {
        setQueue(normalizeQueue(response.queue, jobsRef.current, responseInstance ?? null, projectId));
      }
      return response.generation_id;
    } catch (cause) {
      setError(errorMessage(cause));
      return null;
    } finally {
      setIsGenerating(false);
    }
  }, [applyEvent, assets, error, isGenerating, isLoading, isRefreshing, manifest, operation, overriddenParameters, parameters, preparedFiles, projectId, prompt, queue, referenceResolution, references, updateBackendInstance]);

  const cancel = useCallback(async (generationId: string) => {
    try {
      const result = await cancelRadianceGeneration(generationId);
      applyEvent({
        generation_id: generationId,
        status: typeof result.status === "string" ? result.status : "cancelled",
        event: "cancelled",
        error: typeof result.error === "string" ? result.error : "Generation cancelled by user",
        data: result,
      });
      await refreshQueue();
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [applyEvent, refreshQueue]);

  const activeJob = useMemo(() => {
    const executing = jobs.find(
      (job) =>
        isActiveStatus(job.status) &&
        job.status !== "queued" &&
        job.status !== "submitting",
    );
    return executing ?? jobs.find((job) => isActiveStatus(job.status)) ?? null;
  }, [jobs]);
  const cancelActive = useCallback(async () => {
    if (activeJob) await cancel(activeJob.generationId);
  }, [activeJob, cancel]);

  return {
    models,
    selectedModel,
    manifest,
    operation,
    prompt,
    parameters,
    overriddenParameters,
    references,
    preparedFiles,
    referenceResolution,
    queue,
    jobs,
    activeJob,
    backendInstanceId,
    isLoading,
    isRefreshing,
    isGenerating,
    error,
    connectionError,
    radianceBaseUrl,
    selectModel,
    setOperation: changeOperation,
    setPrompt,
    setParameter,
    clearParameter,
    setReferences,
    setPreparedFile,
    setReferenceResolution,
    refreshCapabilities,
    generate,
    cancel,
    cancelActive,
    refreshQueue,
  };
}
