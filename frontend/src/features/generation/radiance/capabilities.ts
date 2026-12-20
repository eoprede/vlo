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
const SUBMISSION_MEDIA_KINDS: Record<RadianceOperation, readonly RadianceMediaKind[]> = {
  image: ["reference", "keyframe", "song_guide", "edit_image", "mask"],
  edit: ["reference", "keyframe", "song_guide", "edit_image", "mask"],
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
const MEDIA_PARAMETER_NAMES = new Set([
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
]);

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
  if (flags.some((flag) => flag !== null)) {
    return OPERATIONS.filter((_, index) => flags[index] === true);
  }
  const evidence = OPERATIONS.map((operation) => operationParameterEvidence(manifest, operation));
  if (evidence.some(Boolean)) {
    return OPERATIONS.filter((_, index) => evidence[index]);
  }
  return [...OPERATIONS];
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

export function filterReferencesForOperation(
  manifest: RadianceCapabilityManifest | null,
  operation: RadianceOperation,
  references: readonly RadianceReferenceInput[],
): RadianceReferenceInput[] {
  const allowed = new Set(SUBMISSION_MEDIA_KINDS[operation]);
  if (manifest) {
    for (const kind of [...allowed]) {
      if (flagValue(manifest, MEDIA_FLAGS[kind]) === false) allowed.delete(kind);
    }
  }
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
