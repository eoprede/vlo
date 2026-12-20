import { useMemo, useSyncExternalStore } from "react";
import { GenerationInputs } from "./GenerationInputs";
import { generationPanelSectionRegistry } from "../services/GenerationPanelSectionRegistry";
import type { WorkflowSection } from "../services/workflowRules";

const subscribe = (listener: () => void) =>
  generationPanelSectionRegistry.subscribe(listener);
const getRevision = () => generationPanelSectionRegistry.getRevision();
const noop = () => undefined;

/** Mount rule-selected extension bodies without reviving the legacy workflow store. */
export function GenerationExtensionHosts() {
  const revision = useSyncExternalStore(subscribe, getRevision, getRevision);
  const sections = useMemo<WorkflowSection[]>(
    () =>
      generationPanelSectionRegistry.list().map((provider) => ({
        id: provider.contributionId,
        title: provider.contributionId,
        extension: {
          extension_id: provider.providerId,
          contribution_id: provider.contributionId,
          config: {},
        },
      })),
    [revision],
  );

  return (
    <GenerationInputs
      inputs={[]}
      sections={sections}
      workflowId={null}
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
  );
}
