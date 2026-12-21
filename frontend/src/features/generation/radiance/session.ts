import type { Asset } from "../../../types/Asset";
import type {
  GenerationEditableWidgetSnapshot,
  GenerationInputSnapshot,
  GenerationMediaItemSnapshot,
  GenerationNodeSnapshot,
  GenerationSessionCommit,
  GenerationSessionPublication,
  GenerationSessionJsonValue,
} from "../services/generationSessionTypes";
import type { WorkflowSection } from "../services/workflowRules";
import type { WidgetValueType } from "../types";
import { isCoreParameter, isMediaParameter } from "./capabilities";
import type {
  RadianceGenerationController,
  RadianceParameterDefinition,
  RadianceReferenceInput,
} from "./types";
import { addLocalAsset } from "../../userAssets";
import { getRadianceGenerationReadiness } from "./readiness";

export type RadianceSessionController = Pick<
  RadianceGenerationController,
  | "selectedModel"
  | "backendInstanceId"
  | "operation"
  | "prompt"
  | "parameters"
  | "references"
  | "manifest"
  | "isLoading"
  | "isRefreshing"
  | "error"
  | "isGenerating"
  | "queue"
>;

function sessionJsonValue(value: unknown): GenerationSessionJsonValue {
  try {
    return JSON.parse(JSON.stringify(value)) as GenerationSessionJsonValue;
  } catch {
    return null;
  }
}

function widgetValueType(dataType: string): WidgetValueType {
  if (dataType === "boolean") return "boolean";
  if (dataType === "integer") return "int";
  if (dataType === "number") return "float";
  if (dataType === "string") return "string";
  return "unknown";
}

function primitiveChoices(
  choices: readonly unknown[] | undefined,
): (string | number | boolean)[] | null {
  if (!choices) return null;
  return choices.filter(
    (choice): choice is string | number | boolean =>
      typeof choice === "string" ||
      typeof choice === "number" ||
      typeof choice === "boolean",
  );
}

function assetMediaType(asset: Asset | undefined): "image" | "video" | "audio" {
  if (asset?.type === "video") return "video";
  if (asset?.type === "audio") return "audio";
  return "image";
}

function createPromptInput(prompt: string): GenerationInputSnapshot {
  return {
    id: "prompt",
    nodeId: "prompt",
    param: "prompt",
    label: "Prompt",
    inputType: "text",
    value: prompt,
    presentation: {
      section: { id: "prompts" },
      group: { id: "prompt", title: "Prompt" },
    },
  };
}

function createReferenceInputs(
  controller: RadianceSessionController,
  assets: readonly Asset[],
): GenerationInputSnapshot[] {
  return controller.references.flatMap((reference, index) => {
    const asset = assets.find((candidate) => candidate.id === reference.assetId);
    if (!asset) return [];
    const mediaType = assetMediaType(asset);
    const id = index === 0
      ? `${asset.id}:${reference.mediaKind}`
      : `${asset.id}:${reference.mediaKind}:${index}`;
    const item: GenerationMediaItemSnapshot = {
      slotId: `${asset.id}:${reference.mediaKind}:${index}`,
      itemId: `media-${asset.id}-${index}`,
      ordinal: index,
      source: "asset",
      assetId: asset.id,
      displayName: asset.name,
      thumbnail: asset.thumbnail,
      mediaType,
      hasAudio: asset.hasAudio ?? null,
      options: {
        ...(mediaType === "video" && asset.hasAudio ? { audio: true } : {}),
        ...reference.options,
      },
      preparing: false,
    };
    return [
      {
        id,
        nodeId: asset.id,
        param: reference.mediaKind,
        label: asset.name,
        inputType: mediaType,
        media: [item],
        presentation: {
          section: { id: "inputs" },
          group: { id: "references", title: "References" },
        },
      },
    ];
  });
}

function createEditableWidgets(
  controller: RadianceSessionController,
): GenerationEditableWidgetSnapshot[] {
  return (controller.manifest?.parameters ?? [])
    .filter((parameter) => !isCoreParameter(parameter) && !isMediaParameter(parameter))
    .map((parameter) => ({
      target: { nodeId: parameter.name, widget: parameter.name },
      valueType: widgetValueType(parameter.data_type),
      value: sessionJsonValue(
        Object.prototype.hasOwnProperty.call(controller.parameters, parameter.name)
          ? controller.parameters[parameter.name]
          : parameter.default ?? null,
      ),
      options: primitiveChoices(parameter.choices),
      min: parameter.minimum ?? null,
      max: parameter.maximum ?? null,
      trueValue: parameter.data_type === "boolean" ? true : null,
      falseValue: parameter.data_type === "boolean" ? false : null,
    }));
}

function parameterSessionValue(
  controller: RadianceSessionController,
  parameter: RadianceParameterDefinition,
): GenerationSessionJsonValue {
  return sessionJsonValue(
    Object.prototype.hasOwnProperty.call(controller.parameters, parameter.name)
      ? controller.parameters[parameter.name]
      : parameter.default ?? null,
  );
}

export function radianceReferenceNodeId(
  reference: RadianceReferenceInput,
  index: number,
): string {
  return `reference:${reference.assetId}:${reference.mediaKind}:${index}`;
}

function createRadianceNodes(
  controller: RadianceSessionController,
): readonly GenerationNodeSnapshot[] {
  const nodes: GenerationNodeSnapshot[] = [];
  if (controller.manifest) {
    nodes.push({
      id: "prompt",
      classType: "RadiancePrompt",
      title: "Prompt",
      mode: 0,
      widgets: [
        {
          nodeId: "prompt",
          param: "prompt",
          valueType: "string",
          value: controller.prompt,
          defaultValue: "",
          options: null,
          min: null,
          max: null,
          step: null,
          linked: false,
          controlAfterGenerate: false,
        },
      ],
    });
    for (const parameter of controller.manifest.parameters) {
      const names = [
        parameter.name,
        parameter.api_field,
      ].filter((name): name is string => typeof name === "string" && name.length > 0);
      nodes.push({
        id: parameter.name,
        classType: "RadianceParameter",
        title: parameter.name,
        mode: 0,
        widgets: [...new Set(names)].map((name) => ({
          nodeId: parameter.name,
          param: name,
          valueType: widgetValueType(parameter.data_type),
          value: parameterSessionValue(controller, parameter),
          defaultValue: sessionJsonValue(parameter.default ?? null),
          options: primitiveChoices(parameter.choices),
          min: parameter.minimum ?? null,
          max: parameter.maximum ?? null,
          step: null,
          linked: false,
          controlAfterGenerate: false,
        })),
      });
    }
  }
  controller.references.forEach((reference, index) => {
    nodes.push({
      id: radianceReferenceNodeId(reference, index),
      classType: "RadianceReference",
      title: `${reference.mediaKind}:${reference.assetId}`,
      mode: 0,
      widgets: [],
    });
  });
  return nodes;
}

// Publications are rendered repeatedly; keep catalogue identity stable when
// only input values change so the session service does not republish needlessly.
const RADIANCE_NODE_CACHE = new Map<
  string,
  readonly GenerationNodeSnapshot[]
>();

function cachedRadianceNodes(
  controller: RadianceSessionController,
): readonly GenerationNodeSnapshot[] {
  const nodes = createRadianceNodes(controller);
  const key = JSON.stringify(nodes);
  const cached = RADIANCE_NODE_CACHE.get(key);
  if (cached) return cached;
  if (RADIANCE_NODE_CACHE.size >= 32) RADIANCE_NODE_CACHE.clear();
  RADIANCE_NODE_CACHE.set(key, nodes);
  return nodes;
}

/** Value-free identity of the model-bound workflow catalogue. */
export function radianceSessionFingerprint(
  controller: RadianceSessionController,
): string {
  return JSON.stringify(
    sessionJsonValue({
      model: controller.selectedModel,
      operation: controller.operation,
      schemaVersion: controller.manifest?.schema_version ?? null,
      capabilities: controller.manifest?.capabilities ?? {},
      parameters: (controller.manifest?.parameters ?? []).map((parameter) => ({
        name: parameter.name,
        apiField: parameter.api_field ?? null,
        dataType: parameter.data_type,
        required: parameter.required === true,
        nullable: parameter.nullable === true,
        advanced: parameter.advanced === true,
        dependsOn: [...(parameter.depends_on ?? [])],
        choices: parameter.choices ?? null,
        minimum: parameter.minimum ?? null,
        maximum: parameter.maximum ?? null,
      })),
    }),
  ) ?? "null";
}

export function createRadianceSessionPublication(
  controller: RadianceSessionController,
  assets: readonly Asset[],
  sections: readonly WorkflowSection[] = [],
): GenerationSessionPublication {
  const readiness = getRadianceGenerationReadiness(controller);
  return {
    sourceId: controller.selectedModel || null,
    instanceId: controller.backendInstanceId,
    fingerprint: radianceSessionFingerprint(controller),
    mode: "temporary",
    nodes: cachedRadianceNodes(controller),
    inputs: [
      createPromptInput(controller.prompt),
      ...createReferenceInputs(controller, assets),
    ],
    editableWidgets: createEditableWidgets(controller),
    ...(sections.length > 0 ? { sections } : {}),
    readiness: {
      isLoading: controller.isLoading || controller.isRefreshing,
      isReady: readiness.isReady,
      hasError: Boolean(controller.error),
    },
    submission: {
      isBusy: controller.isGenerating,
      queuedCount: controller.queue.activeCount + controller.queue.pendingCount,
      canSubmit: readiness.canSubmit,
    },
  };
}

function referenceSlotId(
  reference: RadianceReferenceInput,
  index: number,
): string {
  return `${reference.assetId}:${reference.mediaKind}:${index}`;
}

function referenceMediaKind(asset: Asset | undefined): RadianceReferenceInput["mediaKind"] {
  return asset?.type === "audio" ? "song_guide" : "reference";
}

const REFERENCE_MEDIA_KINDS: readonly RadianceReferenceInput["mediaKind"][] = [
  "reference",
  "keyframe",
  "song_guide",
  "edit_image",
  "mask",
];

function isReferenceMediaKind(
  value: string | undefined,
): value is RadianceReferenceInput["mediaKind"] {
  return value !== undefined && REFERENCE_MEDIA_KINDS.includes(value as RadianceReferenceInput["mediaKind"]);
}

function referenceKindFromSlot(
  slotId: string,
  fallback: RadianceReferenceInput["mediaKind"],
): RadianceReferenceInput["mediaKind"] {
  const segments = slotId.split(":");
  // Slot ids end in the ordinal; input ids may end in the media kind instead.
  for (const candidate of [segments.at(-1), segments.at(-2)]) {
    if (isReferenceMediaKind(candidate)) return candidate;
  }
  return fallback;
}

function referenceKindForSlot(
  references: readonly RadianceReferenceInput[],
  slotId: string,
  fallback: RadianceReferenceInput["mediaKind"],
): RadianceReferenceInput["mediaKind"] {
  const index = references.findIndex(
    (reference, referenceIndex) =>
      referenceSlotId(reference, referenceIndex) === slotId,
  );
  return index >= 0
    ? references[index].mediaKind
    : referenceKindFromSlot(slotId, fallback);
}

function referenceOptions(
  itemOptions: readonly { readonly optionId: string; readonly value: boolean }[],
): Readonly<Record<string, boolean>> | undefined {
  if (itemOptions.length === 0) return undefined;
  return Object.fromEntries(
    itemOptions.map(({ optionId, value }) => [optionId, value]),
  );
}

/** Apply a validated session commit to the native Radiance controller. */
export function commitRadianceSession(
  controller: RadianceGenerationController,
  update: GenerationSessionCommit,
  assets: readonly Asset[],
): void {
  for (const [inputId, value] of update.textInputs) {
    if (inputId === "prompt") {
      controller.setPrompt(value);
      continue;
    }
    const parameter = controller.manifest?.parameters.find(
      (candidate) => candidate.name === inputId || candidate.api_field === inputId,
    );
    if (parameter) controller.setParameter(parameter.name, value);
  }

  for (const widget of update.widgets) {
    const parameter = controller.manifest?.parameters.find(
      (candidate) =>
        candidate.name === widget.target.widget ||
        candidate.api_field === widget.target.widget,
    );
    if (parameter) controller.setParameter(parameter.name, widget.value);
  }

  const references = [...controller.references];
  for (const media of update.media) {
    if (media.kind === "attach") {
      const asset = assets.find((candidate) => candidate.id === media.assetId);
      if (!asset) continue;
      const fallbackKind = referenceKindForSlot(
        [],
        media.inputId,
        referenceMediaKind(asset),
      );
      const options = referenceOptions(media.itemOptions);
      const reference: RadianceReferenceInput = {
        assetId: asset.id,
        mediaKind: referenceKindForSlot(references, media.slotId, fallbackKind),
        ...(options ? { options } : {}),
      };
      references.splice(media.moveTo ?? references.length, 0, reference);
      continue;
    }
    if (media.kind === "attach-capture") {
      const file =
        media.capture.kind === "frame"
          ? media.capture.file
          : media.capture.options?.preparedVideoFile ?? media.capture.thumbnailFile;
      if (!file) continue;
      const fallbackKind = referenceKindForSlot([], media.inputId, "reference");
      const mediaKind = referenceKindForSlot(references, media.slotId, fallbackKind);
      const options = referenceOptions(media.itemOptions);
      void addLocalAsset(file)
        .then((asset) => {
          if (!asset) return;
          controller.setReferences([
            ...controller.references,
            { assetId: asset.id, mediaKind, ...(options ? { options } : {}) },
          ]);
        })
        .catch(() => undefined);
      continue;
    }
    if (media.kind === "set-option") {
      const index = references.findIndex(
        (reference, referenceIndex) =>
          referenceSlotId(reference, referenceIndex) === media.slotId,
      );
      if (index >= 0) {
        references[index] = {
          ...references[index],
          options: {
            ...(references[index].options ?? {}),
            [media.optionId]: media.value,
          },
        };
      }
      continue;
    }
    if (media.kind === "remove") {
      const index = references.findIndex(
        (reference, referenceIndex) =>
          referenceSlotId(reference, referenceIndex) === media.slotId,
      );
      if (index >= 0) references.splice(index, 1);
      continue;
    }
    if (media.kind === "move") {
      const from = references.findIndex(
        (reference, referenceIndex) =>
          referenceSlotId(reference, referenceIndex) === media.slotId,
      );
      if (from >= 0) {
        const [reference] = references.splice(from, 1);
        references.splice(media.toOrdinal, 0, reference);
      }
    }
  }
  controller.setReferences(references);
}
