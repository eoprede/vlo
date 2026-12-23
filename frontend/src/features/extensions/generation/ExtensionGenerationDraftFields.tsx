export interface ExtensionGenerationDraftFieldsProps {
  /** A draft from `api.generation.createInputsDraft`. */
  readonly controller: unknown;
}

/**
 * Retained for the `runtime.generationUi` surface: staged drafts belonged to
 * the workflow input system, and `createInputsDraft` now returns `null`, so
 * no live draft ever reaches this renderer.
 */
export function ExtensionGenerationDraftFields({
  controller: _controller,
}: ExtensionGenerationDraftFieldsProps) {
  return null;
}