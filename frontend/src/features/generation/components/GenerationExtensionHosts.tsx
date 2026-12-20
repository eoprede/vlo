import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { GenerationInputs } from "./GenerationInputs";
import { generationPanelSectionRegistry } from "../services/GenerationPanelSectionRegistry";
import {
  createDefaultWorkflowRules,
  type WorkflowRules,
  type WorkflowSection,
} from "../services/workflowRules";
import { generationSessionService } from "../services/GenerationSessionService";
import type { GenerationSessionHost } from "../services/generationSessionTypes";
import { useGenerationStore } from "../useGenerationStore";
import { useAssetStore } from "../../userAssets";
import {
  anchorSegment,
  ExtensionUiSlot,
  extensionUiSlotRegistry,
} from "../../extensions/ui/publicApi";
import type { RadianceGenerationController } from "../radiance/types";
import {
  commitRadianceSession,
  createRadianceSessionPublication,
} from "../radiance/session";

const subscribeToPanelSections = (listener: () => void) =>
  generationPanelSectionRegistry.subscribe(listener);
const getPanelSectionRevision = () => generationPanelSectionRegistry.getRevision();
const subscribeToUiSlots = (listener: () => void) =>
  extensionUiSlotRegistry.subscribe(listener);
const getUiSlotRevision = () => extensionUiSlotRegistry.getRevision();
const noop = () => undefined;

/** Mount extension bodies and publish the native generation session. */
export function GenerationExtensionHosts({
  controller,
  workflowId,
  workflowRules,
}: {
  controller: RadianceGenerationController;
  workflowId?: string | null;
  workflowRules?: WorkflowRules | null;
}) {
  const revision = useSyncExternalStore(
    subscribeToPanelSections,
    getPanelSectionRevision,
    getPanelSectionRevision,
  );
  const uiRevision = useSyncExternalStore(
    subscribeToUiSlots,
    getUiSlotRevision,
    getUiSlotRevision,
  );
  const storedWorkflowRules = useGenerationStore(
    (state) => state.activeWorkflowRules,
  );
  const activeWorkflowRules =
    workflowRules === undefined ? storedWorkflowRules : workflowRules;
  const resolvedWorkflowId =
    workflowId === undefined ? controller.selectedModel || null : workflowId;
  const assets = useAssetStore((state) => state.assets);
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  const assetsRef = useRef(assets);
  assetsRef.current = assets;
  const hostRef = useRef<GenerationSessionHost | null>(null);
  if (!hostRef.current) {
    hostRef.current = {
      commit: (update) =>
        commitRadianceSession(controllerRef.current, update, assetsRef.current),
      resolveAsset: (assetId) =>
        assetsRef.current.find((asset) => asset.id === assetId) ?? null,
    };
  }

  useEffect(() => generationSessionService.mount(hostRef.current!), []);

  const sections = useMemo<WorkflowSection[]>(() => {
    const selected = activeWorkflowRules?.sections ?? [];
    const selectedContributionIds = new Set(
      selected.map((section) => section.extension?.contribution_id),
    );
    const providers = generationPanelSectionRegistry
      .list()
      .filter((provider) => !selectedContributionIds.has(provider.contributionId))
      .map((provider) => ({
        id: provider.contributionId,
        title: provider.contributionId,
        extension: {
          extension_id: provider.providerId,
          contribution_id: provider.contributionId,
          config: {},
        },
      }));
    return [...selected, ...providers];
  }, [activeWorkflowRules, revision]);

  useEffect(() => {
    if (activeWorkflowRules) return;
    useGenerationStore.getState().setActiveWorkflowRules(
      createDefaultWorkflowRules({ sections }),
    );
  }, [activeWorkflowRules, sections]);

  useEffect(() => {
    generationSessionService.publish(
      createRadianceSessionPublication(controller, assets, sections),
    );
  }, [controller, assets, sections]);

  const anchorSlots = useMemo(() => {
    const slots = new Set<string>();
    for (const section of sections) {
      const segment = anchorSegment(section.id);
      if (!segment) continue;
      slots.add(`generation.section.${segment}.before`);
      slots.add(`generation.section.${segment}.after`);
    }
    return slots;
  }, [sections]);
  const uiSlots = useMemo(
    () =>
      extensionUiSlotRegistry
        .listSlotIds()
        .filter((slot) => slot.startsWith("generation.") && !anchorSlots.has(slot)),
    [uiRevision, anchorSlots],
  );

  return (
    <>
      {uiSlots.map((slot) => (
        <ExtensionUiSlot key={slot} slot={slot} />
      ))}
      <GenerationInputs
        inputs={[]}
        sections={sections}
        workflowId={resolvedWorkflowId}
        textValues={{}}
        onTextValueCommit={noop}
        mediaInputs={{}}
        onInputDrop={noop}
        onExternalInputDrop={noop}
        onInputClear={noop}
        onSwapMediaInputs={noop}
        onMoveMediaInput={noop}
        onToggleMediaInputOption={noop}
        onClickSelect={noop}
        widgetInputs={[]}
        widgetValues={{}}
        randomizeToggles={{}}
        onWidgetChange={noop}
        onToggleRandomize={noop}
      />
    </>
  );
}
