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
import type { RadianceGenerationController, RadianceReferenceInput } from "./types";
import { addLocalAsset } from "../../userAssets";

function sessionJsonValue(value: unknown): GenerationSessionJsonValue {
  try {
    return JSON.parse(JSON.stringify(value)) as GenerationSessionJsonValue;
  } catch {
    return null;
  }
}

const EMPTY_NODES: readonly GenerationNodeSnapshot[] = [];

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
  controller: RadianceGenerationController,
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
  controller: RadianceGenerationController,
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

export function createRadianceSessionPublication(
  controller: RadianceGenerationController,
  assets: readonly Asset[],
  sections: readonly WorkflowSection[] = [],
): GenerationSessionPublication {
  return {
    sourceId: controller.selectedModel || null,
    instanceId: controller.backendInstanceId,
    fingerprint: JSON.stringify({
      model: controller.selectedModel,
      operation: controller.operation,
      parameters: controller.parameters,
      references: controller.references,
    }),
    mode: "temporary",
    nodes: EMPTY_NODES,
    inputs: [
      createPromptInput(controller.prompt),
      ...createReferenceInputs(controller, assets),
    ],
    editableWidgets: createEditableWidgets(controller),
    ...(sections.length > 0 ? { sections } : {}),
    readiness: {
      isLoading: controller.isLoading || controller.isRefreshing,
      isReady: Boolean(controller.manifest),
      hasError: Boolean(controller.error),
    },
    submission: {
      isBusy: controller.isGenerating,
      queuedCount: controller.queue.activeCount + controller.queue.pendingCount,
      canSubmit: Boolean(controller.manifest && !controller.isGenerating),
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
