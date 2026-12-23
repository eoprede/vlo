import { Box } from "@mui/material";
import { PanelSection, usePanelSectionActive } from "../../panelUI";
import type { PanelSectionDescriptor } from "../services/GenerationPanelSectionRegistry";
import { ExtensionUiSlot, anchorSegment } from "../../extensions/ui/publicApi";

const EMPTY_CONFIG: Readonly<Record<string, unknown>> = Object.freeze({});

function formatSectionTitle(sectionId: string): string {
  return sectionId
    .trim()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\b\w/g, (match) => match.toUpperCase());
}

/** The extension anchor for one section edge, or nothing when the id is not a safe slot segment. */
function sectionAnchor(sectionId: string, edge: "before" | "after") {
  const segment = anchorSegment(sectionId);
  if (!segment) return null;
  return (
    <ExtensionUiSlot
      key={`anchor:${edge}:${sectionId}`}
      slot={`generation.section.${segment}.${edge}`}
    />
  );
}

interface ExtensionPanelSectionBodyProps {
  descriptor: PanelSectionDescriptor;
  workflowId: string | null;
}

/** Renders one registered provider inside its panel section, with section-active state. */
function ExtensionPanelSectionBody({
  descriptor,
  workflowId,
}: ExtensionPanelSectionBodyProps) {
  const active = usePanelSectionActive();
  return descriptor.render({
    placementId: descriptor.contributionId,
    sectionId: descriptor.contributionId,
    workflowId,
    active,
    config: Object.freeze({ ...(descriptor.config ?? EMPTY_CONFIG) }),
  });
}

export interface ExtensionPanelSectionsProps {
  sections: readonly PanelSectionDescriptor[];
  workflowId: string | null;
}

/**
 * Sections-only host for registered generation panel sections. Unlike the
 * former workflow input shell, it renders no inputs or widgets — only the
 * extension sections the registry holds, each with its anchors.
 */
export function ExtensionPanelSections({
  sections,
  workflowId,
}: ExtensionPanelSectionsProps) {
  return (
    <Box sx={{ display: "flex", flexDirection: "column" }}>
      {sections.map((descriptor, index) => (
        <PanelSection
          key={`${descriptor.providerId}/${descriptor.contributionId}`}
          title={descriptor.title ?? formatSectionTitle(descriptor.contributionId)}
          bgColor={index % 2 === 0 ? "#202024" : "#18181b"}
          defaultOpen
          keepMounted
        >
          <Box sx={{ display: "flex", flexDirection: "column", gap: 1 }}>
            {sectionAnchor(descriptor.contributionId, "before")}
            <ExtensionPanelSectionBody
              descriptor={descriptor}
              workflowId={workflowId}
            />
            {sectionAnchor(descriptor.contributionId, "after")}
          </Box>
        </PanelSection>
      ))}
    </Box>
  );
}