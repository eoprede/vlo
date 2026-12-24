import type { Asset } from "../../../types/Asset";
import type { GenerationSessionSnapshot } from "../services/generationSessionTypes";
import type { GenerationContributedEffectGroup } from "../pipeline/types";
import {
  createRadianceSessionPublication,
  radianceReferenceNodeId,
} from "./session";
import type { RadianceSessionController } from "./session";
import type {
  RadianceGenerationController,
  RadianceReferenceInput,
} from "./types";

export type RadianceSubmissionController = RadianceSessionController &
  Pick<RadianceGenerationController, "overriddenParameters">;

export interface RadianceSubmissionResult {
  readonly prompt: string;
  readonly parameters: Record<string, unknown>;
  readonly overriddenParameters: Record<string, unknown>;
  readonly references: RadianceReferenceInput[];
  readonly error: string | null;
}

/** Build the exact detached session against which a submission is planned. */
export function createRadianceSubmissionSession(
  controller: RadianceSubmissionController,
  assets: readonly Asset[],
): GenerationSessionSnapshot {
  const publication = createRadianceSessionPublication(controller, assets);
  return {
    revision: 0,
    workflow: {
      sourceId: publication.sourceId,
      instanceId: publication.instanceId,
      revision: 0,
      fingerprint: publication.fingerprint,
      mode: publication.mode,
      nodes: publication.nodes,
    },
    inputs: publication.inputs,
    editableWidgets: publication.editableWidgets,
    readiness: publication.readiness,
    submission: publication.submission,
  };
}

/** Apply the validated, normalized effects to one Radiance request plan. */
export function applyRadianceSubmissionContributions(
  controller: RadianceSubmissionController,
  groups: readonly GenerationContributedEffectGroup[],
): RadianceSubmissionResult {
  const result: {
    prompt: string;
    parameters: Record<string, unknown>;
    overriddenParameters: Record<string, unknown>;
    references: RadianceReferenceInput[];
    error: string | null;
  } = {
    prompt: controller.prompt,
    parameters: { ...controller.parameters },
    overriddenParameters: { ...controller.overriddenParameters },
    references: [...controller.references],
    error: null,
  };
  const diagnostics = groups.flatMap((group) =>
    group.diagnostics.filter((diagnostic) => diagnostic.severity === "error"),
  );
  if (diagnostics.length > 0) {
    result.error = diagnostics.map((diagnostic) => diagnostic.message).join("; ");
    return result;
  }

  const bypassedNodes = new Set(
    groups.flatMap((group) => group.bypassNodeIds),
  );
  result.references = controller.references.filter(
    (reference, index) => !bypassedNodes.has(radianceReferenceNodeId(reference, index)),
  );
  for (const nodeId of bypassedNodes) {
    const parameter = controller.manifest?.parameters.find(
      (candidate) => candidate.name === nodeId || candidate.api_field === nodeId,
    );
    if (parameter) {
      delete result.parameters[parameter.name];
      delete result.overriddenParameters[parameter.name];
    }
    if (nodeId === "prompt") result.prompt = "";
  }

  for (const group of groups) {
    for (const override of group.widgetOverrides) {
      if (override.node_id === "prompt" && override.widget === "prompt") {
        if (typeof override.value === "string") result.prompt = override.value;
        continue;
      }
      const parameter = controller.manifest?.parameters.find(
        (candidate) =>
          (candidate.name === override.node_id || candidate.api_field === override.node_id) &&
          (candidate.name === override.widget || candidate.api_field === override.widget),
      );
      if (!parameter) continue;
      result.parameters[parameter.name] = override.value;
      result.overriddenParameters[parameter.name] = override.value;
    }
  }
  return result;
}
