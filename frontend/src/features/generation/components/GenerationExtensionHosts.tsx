import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { ExtensionPanelSections } from "./ExtensionPanelSections";
import { generationPanelSectionRegistry } from "../services/GenerationPanelSectionRegistry";
import type { PanelSectionDescriptor } from "../services/GenerationPanelSectionRegistry";
import { generationSessionService } from "../services/GenerationSessionService";
import type { GenerationSessionHost } from "../services/generationSessionTypes";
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

/** Mount extension bodies and publish the native generation session. */
export function GenerationExtensionHosts({
  controller,
}: {
  controller: RadianceGenerationController;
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

  const sections = useMemo<readonly PanelSectionDescriptor[]>(
    () => generationPanelSectionRegistry.list(),
    [revision],
  );

  useEffect(() => {
    generationSessionService.publish(
      createRadianceSessionPublication(controller, assets),
    );
  }, [controller, assets]);

  const anchorSlots = useMemo(() => {
    const slots = new Set<string>();
    for (const section of sections) {
      const segment = anchorSegment(section.contributionId);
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
      <ExtensionPanelSections
        sections={sections}
        workflowId={controller.selectedModel || null}
      />
    </>
  );
}