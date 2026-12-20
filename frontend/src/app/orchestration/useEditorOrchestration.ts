import { useEffect, useLayoutEffect } from "react";
import { registerPreSaveHook } from "../../core/persistence/preSaveHooks";
import { installCompositeSessionPersistence } from "../../features/composite";
import { flushAllBrushMaskCommits } from "../../features/masks/api";
import {
  useModelWorkStore,
} from "../../features/modelWork";
import { useProjectStore } from "../../features/project";
import {
  flushPendingTimelinePersistence,
  replaceTimelineSnapshot,
} from "../../features/timeline/api";
import type { ProjectTimelineSnapshotRequest } from "../../features/project";

function applyTimelineSnapshotRequest(
  request: ProjectTimelineSnapshotRequest | null,
): void {
  if (!request) {
    return;
  }

  replaceTimelineSnapshot(request.snapshot);
  useProjectStore.getState().acknowledgeTimelineSnapshotRequest(request.id);
}

export function useEditorOrchestration(): void {
  useEffect(() => {
    const unregisterBrushMaskFlush = registerPreSaveHook(
      flushAllBrushMaskCommits,
    );
    const unregisterTimelineFlush = registerPreSaveHook(
      flushPendingTimelinePersistence,
    );

    return () => {
      unregisterTimelineFlush();
      unregisterBrushMaskFlush();
    };
  }, []);

  // A subtimeline edit reaches the composite library only when the editor
  // returns to the main timeline, so an edit still open is saved with the
  // project and resumed when it reopens.
  useEffect(() => installCompositeSessionPersistence(), []);

  useEffect(() => {
    // The model-work ledger is operational state, not panel state. A hidden
    // Queue panel must not take the socket down with it.
    const { connect, disconnect } = useModelWorkStore.getState();
    connect();
    return disconnect;
  }, []);

  useLayoutEffect(() => {
    applyTimelineSnapshotRequest(
      useProjectStore.getState().timelineSnapshotRequest,
    );

    return useProjectStore.subscribe((state, previousState) => {
      if (
        state.timelineSnapshotRequest !==
        previousState.timelineSnapshotRequest
      ) {
        applyTimelineSnapshotRequest(state.timelineSnapshotRequest);
      }
    });
  }, []);
}
