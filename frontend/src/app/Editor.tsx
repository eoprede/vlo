import { useCallback, useMemo } from "react";
import {
  DndContext,
  PointerSensor,
  pointerWithin,
  useSensor,
  useSensors,
  type DragCancelEvent,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { useProjectStore } from "../features/project";
import { AssetDragOverlay, useAssetDrag } from "../features/timeline/ui";
import { TransformationDragOverlay } from "../features/transformations/components/TransformationDragOverlay";
import { useTransformDrag } from "../features/transformations/hooks/useTransformDrag";
import {
  TransitionDragOverlay,
  useTransitionDrag,
} from "../features/transitions";
import { useEditorFocusReconciler } from "../features/editorFocus";
import { EditorLayout } from "./layout/EditorLayout";
import { EditorStageServicesContext } from "./layout/editorStageServices";
import { declareEditorStageSurfaces } from "./layout/editorStageSurfaces";
import { HighVramWorkflowPrompt } from "./layout/HighVramWorkflowPrompt";
import { EditorLeftSidebar } from "./layout/EditorLeftSidebar";
import { EditorTopBar } from "./layout/EditorTopBar";
import { RightSidebarPanel } from "./layout/RightSidebarPanel";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useEditorAssetLibrary } from "./hooks/useEditorAssetLibrary";
import { useEditorClipOverlays } from "./hooks/useEditorClipOverlays";
import { useEditorSelectionLock } from "./hooks/useEditorSelectionLock";
import { useEditorOrchestration } from "./orchestration/useEditorOrchestration";
import { registerColorGradingCustomControls } from "../features/colorGrading";
import { registerHostPanelControls } from "../features/extensions/ui/registerHostPanelControls";
import { EditorBottomDock } from "./layout/EditorBottomDock";
import { PlayerAsidePanel } from "./layout/PlayerAsidePanel";
import {
  declareMiniEditorWorkspace,
  MiniEditorModal,
} from "../features/miniEditor";

registerColorGradingCustomControls();
registerHostPanelControls();
declareEditorStageSurfaces();
declareMiniEditorWorkspace();

const ASSET_DRAG_ACTIVATION_DISTANCE_PX = 1;

const ASSET_AUTO_SCROLL = {
  acceleration: 50,
  interval: 5,
  layoutShiftCompensation: false,
} as const;

export function Editor() {
  const layoutMode = useProjectStore(
    (state) => state.config.layoutMode || "compact",
  );
  const nonTimelineRegionsLocked = useEditorSelectionLock();
  const clipOverlays = useEditorClipOverlays();

  useEditorFocusReconciler();
  useEditorOrchestration();
  useEditorAssetLibrary();

  const {
    handleAssetDragStart,
    handleAssetDragMove,
    handleAssetDragEnd,
    scrollContainerRef,
  } = useAssetDrag();
  const {
    handleTransformDragStart,
    handleTransformDragMove,
    handleTransformDragEnd,
    handleTransformDragCancel,
  } = useTransformDrag(scrollContainerRef);
  const {
    handleTransitionDragStart,
    handleTransitionDragMove,
    handleTransitionDragEnd,
    handleTransitionDragCancel,
  } = useTransitionDrag(scrollContainerRef);

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      if (event.active.data.current?.type === "transform") {
        handleTransformDragStart(event);
        return;
      }
      if (event.active.data.current?.type === "transition") {
        handleTransitionDragStart(event);
        return;
      }
      handleAssetDragStart(event);
    },
    [
      handleAssetDragStart,
      handleTransformDragStart,
      handleTransitionDragStart,
    ],
  );

  const handleDragMove = useCallback(
    (event: DragMoveEvent) => {
      if (event.active.data.current?.type === "transform") {
        handleTransformDragMove(event);
        return;
      }
      if (event.active.data.current?.type === "transition") {
        handleTransitionDragMove(event);
        return;
      }
      handleAssetDragMove(event);
    },
    [
      handleAssetDragMove,
      handleTransformDragMove,
      handleTransitionDragMove,
    ],
  );

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      if (event.active.data.current?.type === "transform") {
        handleTransformDragEnd(event);
        return;
      }
      if (event.active.data.current?.type === "transition") {
        handleTransitionDragEnd(event);
        return;
      }
      handleAssetDragEnd(event);
    },
    [handleAssetDragEnd, handleTransformDragEnd, handleTransitionDragEnd],
  );

  const handleDragCancel = useCallback(
    (event: DragCancelEvent) => {
      if (event.active.data.current?.type === "transform") {
        handleTransformDragCancel(event);
        return;
      }
      if (event.active.data.current?.type === "transition") {
        handleTransitionDragCancel(event);
      }
    },
    [handleTransformDragCancel, handleTransitionDragCancel],
  );

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: ASSET_DRAG_ACTIVATION_DISTANCE_PX,
      },
    }),
  );

  // What the timeline surface needs from the editor around it. Kept in one
  // memo so remounting a stage does not depend on unrelated renders.
  const stageServices = useMemo(
    () => ({ scrollContainerRef, clipOverlays }),
    [clipOverlays, scrollContainerRef],
  );

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={pointerWithin}
      onDragStart={handleDragStart}
      onDragMove={handleDragMove}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
      autoScroll={ASSET_AUTO_SCROLL}
    >
      <EditorStageServicesContext.Provider value={stageServices}>
        <EditorLayout
          layoutMode={layoutMode}
          nonTimelineRegionsLocked={nonTimelineRegionsLocked}
          leftSidebar={
            <ErrorBoundary boundaryName="Left sidebar" variant="region">
              <EditorLeftSidebar />
            </ErrorBoundary>
          }
          topBar={
            <ErrorBoundary boundaryName="Top bar" variant="region">
              <EditorTopBar />
            </ErrorBoundary>
          }
          playerAside={
            <ErrorBoundary boundaryName="Player aside" variant="region">
              <PlayerAsidePanel />
            </ErrorBoundary>
          }
          bottomDock={
            <ErrorBoundary boundaryName="Bottom dock" variant="region">
              <EditorBottomDock />
            </ErrorBoundary>
          }
          rightSidebar={
            <ErrorBoundary boundaryName="Right sidebar" variant="region">
              <RightSidebarPanel />
            </ErrorBoundary>
          }
        />
      </EditorStageServicesContext.Provider>

      <AssetDragOverlay />
      <TransformationDragOverlay />
      <TransitionDragOverlay />
      <HighVramWorkflowPrompt />
      <MiniEditorModal />
    </DndContext>
  );
}
