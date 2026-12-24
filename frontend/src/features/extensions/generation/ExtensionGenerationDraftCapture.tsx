import { useEffect } from "react";

interface ExtensionGenerationDraftCaptureProps {
  controller: unknown;
  inputId: string;
  at: number;
  onDone: (error: string | null) => void;
}

/**
 * Retained for the `runtime.generationUi` surface: staged drafts belonged to
 * the workflow input system, and `createInputsDraft` now returns `null`, so
 * no live draft ever reaches this capture mount.
 */
export function ExtensionGenerationDraftCapture({
  onDone,
}: ExtensionGenerationDraftCaptureProps) {
  useEffect(() => {
    onDone("Drafts are not available for the Radiance panel.");
  }, [onDone]);
  return null;
}