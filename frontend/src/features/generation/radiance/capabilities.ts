import type { Asset } from "../../../types/Asset";
import type {
  RadianceCapabilityManifest,
  RadianceMediaKind,
  RadianceOperation,
  RadianceParameterDefinition,
  RadianceReferenceInput,
} from "./types";

const OPERATIONS: readonly RadianceOperation[] = ["image", "edit", "video"];
const DEFAULT_MEDIA_KINDS: Record<RadianceOperation, readonly RadianceMediaKind[]> = {
  image: ["reference"],
  edit: ["edit_image", "mask"],
  video: ["reference", "keyframe", "song_guide", "edit_image"],
};
const OPERATION_FLAGS: Record<RadianceOperation, readonly string[]> = {
  image: ["imageGeneration", "image_generation", "generateImage"],
  edit: ["imageEditing", "image_editing", "imageEdit", "image_edit"],
  video: ["videoGeneration", "video_generation"],
};
const MEDIA_FLAGS: Record<RadianceMediaKind, readonly string[]> = {
  reference: ["referenceImages", "referenceImage", "imageReferences", "references", "ref2va"],
  keyframe: ["keyframes", "keyframe", "firstFrame", "lastFrame", "first_frame", "last_frame"],
  song_guide: ["songGuide", "song_guide", "guideAudio", "guide_audio"],
  edit_image: ["editImages", "edit_image", "imageEditing", "inputReference", "input_reference"],
  mask: ["masks", "mask", "inpainting", "inpaint"],
};
const CORE_PARAMETER_NAMES = new Set(["model", "prompt", "operation", "task"]);
const MEDIA_DATA_TYPES = new Set(["image", "video", "audio", "mask", "reference"]);
const MEDIA_PARAMETER_NAMES = new Set(
  [
    "first_frame",
    "last_frame",
    "keyframe",
    "keyframes",
    "guide_audio",
    "song_guide",
    "edit_image",
    "input_reference",
    "mask",
    "masks",
    "ref_image",
    "reference",
    "reference_image",
  ].map(normalizedKey),
);
const VIDEO_ONLY_PARAMETER_NAMES = new Set(
  ["duration", "first_frame", "last_frame", "guide_audio", "song_guide", "task"].map(
    normalizedKey,
  ),
);
const EDIT_ONLY_PARAMETER_NAMES = new Set(
  ["mask", "masks", "edit_image", "input_reference", "image_edit"].map(normalizedKey),
);

function normalizedKey(value: string): string {
  return value.toLowerCase().replaceAll("_", "").replaceAll("-", "").replaceAll(" ", "");
}

const OPERATION_FLAG_NAMES = new Set(
  Object.values(OPERATION_FLAGS).flat().map(normalizedKey),
);

function parameterNames(parameter: RadianceParameterDefinition): Set<string> {
  return new Set(
    [parameter.name, parameter.api_field]
      .filter((name): name is string => typeof name === "string")
      .map(normalizedKey),
  );
}

function hasRequiredParameter(
  manifest: RadianceCapabilityManifest,
  names: ReadonlySet<string>,
): boolean {
  return manifest.parameters.some(
    (parameter) =>
      parameter.required === true &&
      // The backend exempts defaulted required parameters from its unset check.
      !Object.prototype.hasOwnProperty.call(parameter, "default") &&
      [...parameterNames(parameter)].some((name) => names.has(name)),
  );
}

function flagValue(
  manifest: RadianceCapabilityManifest,
  aliases: readonly string[],
): boolean | null {
  const normalizedAliases = new Set(aliases.map(normalizedKey));
  for (const [name, enabled] of Object.entries(manifest.capabilities)) {
    if (normalizedAliases.has(normalizedKey(name))) return enabled === true;
  }
  return null;
}

export function isCoreParameter(parameter: RadianceParameterDefinition): boolean {
  return [parameter.name, parameter.api_field].some(
    (name) => typeof name === "string" && CORE_PARAMETER_NAMES.has(name),
  );
}

export function isMediaParameter(parameter: RadianceParameterDefinition): boolean {
  if (MEDIA_DATA_TYPES.has(parameter.data_type)) return true;
  return [...parameterNames(parameter)].some((name) => MEDIA_PARAMETER_NAMES.has(name));
}

function operationParameterEvidence(
  manifest: RadianceCapabilityManifest,
  operation: RadianceOperation,
): boolean {
  return manifest.parameters.some((parameter) => {
    if (isCoreParameter(parameter)) return false;
    const names = parameterNames(parameter);
    if (operation === "video") {
      return (
        parameter.data_type === "video" ||
        ["duration", "firstframe", "lastframe", "guideaudio", "songguide", "task"].some((name) =>
          names.has(name),
        )
      );
    }
    if (operation === "edit") {
      return ["mask", "masks", "editimage", "inputreference", "imageedit"].some((name) =>
        names.has(name),
      );
    }
    return !isMediaParameter(parameter) || ["image", "reference", "refimage"].some((name) =>
      names.has(name),
    );
  });
}

export function availableOperations(
  manifest: RadianceCapabilityManifest | null,
): RadianceOperation[] {
  if (!manifest) return [...OPERATIONS];
  const flags = OPERATIONS.map((operation) => flagValue(manifest, OPERATION_FLAGS[operation]));
  let candidates: RadianceOperation[];
  if (flags.some((flag) => flag !== null)) {
    candidates = OPERATIONS.filter((_, index) => flags[index] === true);
  } else {
    const evidence = OPERATIONS.map((operation) => operationParameterEvidence(manifest, operation));
    candidates = evidence.some(Boolean)
      ? OPERATIONS.filter((_, index) => evidence[index])
      : [...OPERATIONS];
  }
  const requiredVideo = hasRequiredParameter(manifest, VIDEO_ONLY_PARAMETER_NAMES);
  const requiredEdit = hasRequiredParameter(manifest, EDIT_ONLY_PARAMETER_NAMES);
  return candidates.filter((operation) => {
    if (operation === "image" && (requiredVideo || requiredEdit)) return false;
    if (operation === "edit" && requiredVideo) return false;
    if (operation === "video" && requiredEdit) return false;
    return true;
  });
}

function mediaParameterMatches(
  parameter: RadianceParameterDefinition,
  kind: RadianceMediaKind,
): boolean {
  const names = parameterNames(parameter);
  const expected: Record<RadianceMediaKind, readonly string[]> = {
    reference: ["reference", "refimage", "imagereference", "inputimage", "image"],
    keyframe: ["firstframe", "lastframe", "keyframe", "keyframes"],
    song_guide: ["guideaudio", "songguide", "audioguide"],
    edit_image: ["editimage", "inputreference", "imageedit"],
    mask: ["mask", "masks", "inpaint", "inpainting"],
  };
  return expected[kind].some((name) => names.has(name));
}

export function availableMediaKinds(
  manifest: RadianceCapabilityManifest | null,
  operation: RadianceOperation,
): RadianceMediaKind[] {
  if (!manifest) return [...DEFAULT_MEDIA_KINDS[operation]];
  const defaults = DEFAULT_MEDIA_KINDS[operation];
  const hasMediaFlags = Object.keys(MEDIA_FLAGS).some((kind) =>
    MEDIA_FLAGS[kind as RadianceMediaKind].some((alias) =>
      !OPERATION_FLAG_NAMES.has(normalizedKey(alias)) &&
      flagValue(manifest, [alias]) !== null,
    ),
  );
  const hasMediaParameters = manifest.parameters.some(isMediaParameter);
  if (!hasMediaFlags && !hasMediaParameters) return [...defaults];
  return defaults.filter((kind) => {
    const flag = flagValue(manifest, MEDIA_FLAGS[kind]);
    if (flag !== null) return flag;
    return manifest.parameters.some((parameter) => mediaParameterMatches(parameter, kind));
  });
}

export type RadianceReferenceSlot = {
  kind: RadianceMediaKind;
  family: "image" | "video" | "audio" | null;
  limit: number | null;
};

function referenceLimit(
  manifest: RadianceCapabilityManifest | null,
  parameterName: string,
): number | null {
  if (!manifest) return null;
  const normalized = normalizedKey(parameterName);
  const parameter = manifest.parameters.find((candidate) =>
    parameterNames(candidate).has(normalized),
  );
  return typeof parameter?.maximum === "number" &&
    Number.isFinite(parameter.maximum)
    ? parameter.maximum
    : null;
}

export function referenceSlotsForOperation(
  manifest: RadianceCapabilityManifest | null,
  operation: RadianceOperation,
): RadianceReferenceSlot[] {
  const slots: RadianceReferenceSlot[] = [];
  for (const kind of availableMediaKinds(manifest, operation)) {
    if (kind !== "reference") {
      slots.push({ kind, family: null, limit: null });
      continue;
    }
    // A `reference` kind holds one grid per media family. Video and audio
    // references only exist for video operations; image references apply to
    // every operation. A missing `maximum` means the slot is unbounded.
    slots.push({
      kind,
      family: "image",
      limit: referenceLimit(manifest, "ref_image"),
    });
    if (operation === "video") {
      slots.push({
        kind,
        family: "video",
        limit: referenceLimit(manifest, "ref_video"),
      });
      slots.push({
        kind,
        family: "audio",
        limit: referenceLimit(manifest, "ref_audio"),
      });
    }
  }
  return slots;
}

export function filterReferencesForOperation(
  manifest: RadianceCapabilityManifest | null,
  operation: RadianceOperation,
  references: readonly RadianceReferenceInput[],
): RadianceReferenceInput[] {
  const allowed = new Set(availableMediaKinds(manifest, operation));
  return references.filter((reference) => allowed.has(reference.mediaKind));
}

function referenceFamily(asset: Asset | undefined): "image" | "video" | "audio" {
  if (asset?.type === "video") return "video";
  if (asset?.type === "audio") return "audio";
  return "image";
}

/** Build the same multipart field names used by the backend media resolver. */
export function referenceMediaFields(
  references: readonly RadianceReferenceInput[],
  operation: RadianceOperation,
  assets: readonly Asset[] = [],
): string[] {
  const familyIndexes: Record<string, number> = {};
  return references.flatMap((reference) => {
    const asset = assets.find((candidate) => candidate.id === reference.assetId);
    let field: string;
    if (operation === "video") {
      switch (reference.mediaKind) {
        case "reference": {
          const family = referenceFamily(asset);
          familyIndexes[family] = (familyIndexes[family] ?? 0) + 1;
          field = `ref_${family}_${familyIndexes[family]}`;
          break;
        }
        case "keyframe":
          field = reference.position === "last" ? "last_frame" : "first_frame";
          break;
        case "song_guide":
          field = "guide_audio";
          break;
        case "edit_image":
          field = "input_reference";
          break;
        case "mask":
          field = "mask";
          break;
      }
    } else {
      switch (reference.mediaKind) {
        case "reference":
        case "edit_image":
          field = "image";
          break;
        case "song_guide":
          field = "guide_audio";
          break;
        case "mask":
          field = "mask";
          break;
        case "keyframe":
          field = "keyframe";
          break;
      }
    }
    return [field];
  });
}
