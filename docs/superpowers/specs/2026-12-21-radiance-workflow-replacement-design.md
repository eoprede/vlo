# Radiance-Only Generation: Workflow Replacement, UI Restore, Endpoint Settings

Status: Ready for user approval
Branch: `radiance-port`
Date: 2026-12-21

## Intent and why

The `radiance-port` fork generates through the Radiance OpenAI-compatible HTTP
API (qwen-image for image generation/editing, minimax-h3 for video) and no
longer executes ComfyUI workflows. Three gaps block thorough testing:

1. ComfyUI-era "Continuity" remnants and the entire legacy workflow catalog
   still exist and surface in the UI (Workflow dropdown, Continuity menu
   category, continuity-bridge extension, ComfyUI `object_info.json`).
2. The new `RadianceGenerationPanel` is a bare functional form; the user wants
   the generation UI to look and feel like the old workflow-driven panel
   (drag-and-drop media slots with thumbnails, sliders, styled sections), even
   though the underlying values now come from the Radiance capability manifest.
3. The Radiance server endpoint is fixed by the `RADIANCE_URL` environment
   variable (default `http://192.168.1.110:8000/`) with no way to change it in
   the app.

The user owns a personal fork, cares only about qwen-image + minimax-h3, and
explicitly does not want to preserve legacy workflow features.

## Goals

- Remove the whole workflow abstraction from the generation surface: the
  Workflow dropdown, `/workflows` API, workflow-rules catalog, ComfyUI workflow
  graphs, `object_info.json`, and the continuity-branded local data and
  extension.
- Rebuild `RadianceGenerationPanel`'s presentation in the old panel's visual
  language: drag-and-drop thumbnail media slots, sliders with custom overrides
  for ranged numbers, clean section layout, familiar buttons — driven entirely
  by the Radiance capability manifest and `RadianceGenerationController`.
- Restore the reference-media workflow the old panel provided: use a frame of
  a video as an image reference, a trimmed video fragment as a video
  reference, and an optional per-submission reference downscale to the output
  size.
- Add a UI to select the Radiance (OpenAI-compatible) API endpoint and API key
  at runtime, without restarting the backend, with a connection test.
- Keep everything that the Radiance flow actually depends on working: asset
  import with provenance (`postprocessors/importAssets`), the reference media
  value layer (`generationInputFieldValues` frame/trim semantics,
  `AssetExtractionService`, mini-editor extraction, mediabunny `processing/`
  resize utilities and `pipeline/utils/media.ts` helpers), generation-delivery
  WebSocket, queue limits, restart-interruption semantics.

## Non-goals and anti-goals

- No attempt to keep ComfyUI workflow replay, workflow menus, or the
  workflow-rules authoring system in any form.
- No work on unused models (LTX, SeedVR2, VACE, klein, krea, gimm): they leave
  with the workflow catalog. Only qwen-image and minimax-h3 matter now.
- Do not touch the unrelated temporal-render "continuity" concept in the
  renderer/transformations/extension-SDK (`FilterRenderContinuity`,
  `TemporalRenderCoordinator`); it is a different word for a different thing.
- Do not remove the generic extension platform (registry, panel takeovers,
  UI slots, SDK). Only its generation-workflow coupling goes away.
- Do not remove the `model_work` coordinator or its lease-width setting: SAM2,
  beats, and SAM-audio local inference still use them.
- No new generation capabilities in this pass beyond the two the user asked
  for: in-slot frame/fragment reference extraction and the reference
  downscale option; this is otherwise removal + presentation + configuration.

## Constraints

- Radiance is called only by the backend; the browser keeps calling VLO's own
  routes.
- The provider singleton must start using an updated endpoint without a
  backend restart (existing client is created lazily in
  `backend/services/radiance/provider.py`).
- Existing tests encode current behavior (`RadianceGenerationPanel.test.tsx`,
  `GenerationPanel.test.tsx`, `useRadianceGeneration.test.ts`, workflow-rules
  backend tests); they must be updated or removed in step with the change.
- `useGenerationStore` is hybrid: `useEditorOrchestration` uses
  `regenerateRadianceAsset` from it. The store must shed workflow state but
  keep the radiance regenerate path.
- Repo workflow per AGENTS.md: MUI + feature-based layout, tests before commit,
  `npm run check:extension-surface` before handoff.
- All Python environment management goes through `uv` against `backend/`
  (`uv sync`, `uv run pytest`, `uv pip` for extras) — consistent with the
  existing `install.bat` flow; no bare `pip`/`python -m venv`, and no venv
  regeneration by other means.

## Approaches

1. **Keep the workflow catalog but hide continuity branding** — minimal diff,
   but retains the ComfyUI-era machinery the user no longer wants. Rejected:
   user picked full replacement.
2. **Rip out the whole workflow system, restyle the Radiance panel in place**
   (chosen). Keeps the working radiance controller/services; replaces
   presentation and deletes dead machinery.
3. **Rebuild the generation feature from scratch on the old components** —
   restores pixel-identical UI but re-imports the workflow-rules data model the
   user is deleting. Rejected: wrong direction.

## Decided design

### 1. Workflow/continuity removal

**User-visible and backend (tracked code):**

- `GenerationPanel`: delete the Workflow `Select` and `useWorkflowRules`;
  render the Radiance panel directly.
- Frontend removal: `hooks/useWorkflowRules.ts`,
  `services/workflowRulesApi.ts`, `workflowMenu.ts`, and the workflow-rules
  catalog plumbing in the generation feature (`services/workflowRules.ts`,
  `constants/inputNodeMap.ts`, legacy draft/widget store slices) to the extent
  nothing live imports them. `useGenerationStore` keeps only what the radiance
  path (regeneration, delivery restore) needs.
- Backend removal: `routers/workflows.py`, `services/workflow_rules/`,
  `services/gen_pipeline/` (backend), `services/workflow_modes.py`, the
  workflow-mode/high-VRAM-prompt fields in `services/runtime_settings.py` and
  `routers/app_settings.py`, `frontend/src/app/layout/HighVramWorkflowPrompt.tsx`,
  and the ComfyUI-workflow specs in `routers/downloads.py` (keep non-ComfyUI
  download sources such as SAM2).
- Catalog data: delete `backend/assets/.config/default_workflows/`,
  `high_vram_workflows/`, `workflow_menu.json`, `object_info.json`, `info.txt`,
  and the frontend workflow conformance tests/fixtures that load them.
- Pipeline remnants: the radiance path never ran the ComfyUI-era pipeline
  halves — delete `frontendPreprocess`/`frontendPostprocess`
  (`pipeline/utils/pipeline.ts`, no production callers), the
  workflow-rules-bound preprocessing stages and their `WorkflowRules`
  couplings (`getAspectRatioStage`, `getMaskProcessingStage`,
  `DEFAULT_WORKFLOW_POSTPROCESSING`), the unused collect*/widget draft
  machinery, and backend `services/gen_pipeline/` with the
  `sweep_prepared_media` hook in `main.py`. Keep the pieces the reference
  workflow needs: `postprocessors/importAssets` provenance, `pipeline/types`
  shared types, `pipeline/utils/media.ts`, `processing/` resize/crop math
  (the timeline imports `computeMaskCrop`), and `utils/inputSelection.ts`.
- ComfyUI leftovers: `get_comfyui_url`/`get_comfyui_install_dir` are
  defined in `services/runtime_settings.py` and `is_comfyui_local` in
  `services/model_registry.py` (only the workflow-download path uses them;
  delete the definitions in `runtime_settings.py` and the usage in
  `model_registry.py`) and the `workflowId` branch of
  `services/downloadApi.ts`/`ModelDownloadPanel.tsx`; SAM2/SAM-audio
  downloads and the VRAM readout in Diagnostics stay.
- Extensions coupling: `GenerationExtensionHosts` keeps mounting extension
  panel sections and UI slots, but sections come only from the panel-section
  registry (no `activeWorkflowRules`), and the `GenerationInputs` shell it
  renders is reduced to a sections-only host. Extension bridges typed against
  `WorkflowRules`/workflow ids move to the radiance session publication or
  drop the workflow fields; keep the conformance tests compiling by deleting
  tests for packages that are not installed.

**Local data (untracked, this machine):**

- Delete `backend/assets/workflows/Continuity-*.json` (+ rules),
  `workflow_menu.json` (the Continuity category/placements live there), and
  `backend/assets/.config/object_info.json`.
- Uninstall `continuity-bridge`: remove `extensions/installed/continuity-bridge/`,
  `extensions/.continuity-bridge.commit`, its entry in
  `backend/runtime/extensions/approvals.json`, and its frontend-artifacts copy
  under `backend/runtime/extensions/`.

**Kept:** model_work coordinator + lease width, sam2/beats/sam-audio flows,
generic extension system, renderer "continuity" (temporal) code,
`GenerationSessionService` publication for extensions.

### 2. Generation panel UI (old look and feel, Radiance data)

Keep `useRadianceGeneration` / `RadianceGenerationController` semantics
unchanged; rewrite only `RadianceGenerationPanel` presentation (splitting into
subcomponents where sensible). Restored visual language, matched to the old
panel:

- **Media inputs as drop-slot grids** per available kind (reference images,
  reference videos, keyframes, song guide, edit image, mask): thumbnail tiles
  using the same drop mechanism as the old `MediaInputSection`/
  `BatchMediaInputSection` (draggable `MediaAssetCard`s from the asset
  browser; drop targets accept the same asset drag payload), plus click-to-add
  via the existing asset picker as fallback, inline remove/reorder, and
  first/last keyframe position control. Replace the current
  `ReferenceAssetPicker` rows. Slot grids show the per-kind reference limit
  ("up to N") and stop accepting more; the backend capability builder already
  reads `video_max_ref_images`/`video_max_ref_videos`/`video_max_ref_audios`
  and must forward these numbers through the manifest instead of dropping
  them. No frontend per-model hardcoding.
- **Size/aspect preset picker** replacing the plain `size` text field: a grid
  of aspect ratios × resolutions with a "Custom…" free-text override (same
  pattern as the slider-with-override), using server-provided choices
  automatically when a model's manifest exposes them.
- **Numeric parameters with min/max as sliders with custom override**, reusing
  `SliderWithCustomOverride`; free numbers/ints without range and text/enum
  parameters keep labeled MUI inputs; booleans stay switches styled as the old
  section controls; enum choices use labeled selects.
- **Basic/Advanced split kept** but rendered with the old collapsible-section
  affordance (chevron section header) instead of the current bare text button.
- **Panel structure/spacing/typography** aligned with the old panel: section
  headers, consistent field spacing, same Generate button placement/prominence.
  The Model and Operation selects stay (values differ from the old workflow
  menu; that is expected).
- Queue status and job rows get the same visual polish as other panel
  sections; cancel stays one click.

The old `GenerationInputs`/`generationInputFields` components stay only as the
extension sections host or are deleted; new radiance controls adapt their
presentational patterns (drop zone, thumbnail tile, section header, slider row)
rather than importing the workflow-rules types.

### 3. Reference media workflow

The request builder already maps reference assets to `ref_image_N` /
`ref_video_N` / `ref_audio_N` by file family, so the plumbing exists; the
panel must restore the authoring affordances:

- **Frame-of-video as image reference.** Dropping (or picking) a video asset
  into an image-kind slot (reference image, keyframe, edit image) opens an
  in-slot frame picker: preview with a scrub position, capture still, commit.
  The capture uses the existing `AssetExtractionService`/
  `captureVideoFrameFile` path and is uploaded as an asset through the backend
  upload path (`radiance/media.py#store_asset_upload`), then referenced by the
  resulting asset ID. The old "Capturing frame…" value state and its slot
  feedback return for these tiles.
- **Video fragment as reference.** Reference-video slots get a trim control
  (start/end range) backed by `extractAssetRangeFile`; the extracted fragment
  is uploaded and referenced the same way. Opening the asset in the mini
  editor and extracting a frame/range as a standalone asset keeps working as
  the heavyweight path.
- **Reference resolution option.** A per-submission Advanced control:
  "Reference resolution: Keep original (default) | Fit to output size". With
  "Fit", each image/video reference is downscaled (aspect-preserving, fit
  inside the selected output size; upscales skipped) before submission.
  Images reuse the canvas/`resolveResizeTarget` path; video fragments reuse
  the mediabunny `processing/` resize. Mechanically, prepared media goes
  through the same upload-and-reference-by-ID route; "Keep original" keeps
  sending raw asset files with no processing. The capability manifest must
  carry the numeric per-kind reference caps (see above) so slot grids can
  enforce limits client-side before submission.

### 4. Radiance endpoint settings

- New runtime settings: `radiance_base_url` and `radiance_api_key`, persisted
  in `backend/runtime/app_settings.json` via `GET/PATCH /app/settings`.
  Resolution order: saved UI setting > `RADIANCE_URL`/`RADIANCE_API_KEY` env
  (with the current hardcoded default kept only as last-resort fallback).
- `RuntimeSettingsDialog` Settings tab gains "Radiance API base URL" (text,
  validated as http/https URL) and "API key" (password field, write-only:
  blank means keep existing; explicit clear button), plus a **Test
  connection** button that calls the models list through the backend proxy and
  reports success/failure without saving.
- Live apply: the provider factory reads effective settings at client creation,
  and the settings PATCH invalidates the cached `RadianceProvider` and its
  capabilities cache so the next request uses the new endpoint. No restart.
- Busy guard: the provider owns the live job queue, so the PATCH is rejected
  (and the dialog's Save disabled) while any generation is active or pending;
  Test connection is always allowed. After a successful save the generation
  panel refetches the model list and capabilities automatically; the user does
  not need to hit Refresh manually.
- The generation panel's capability-unavailable state surfaces
  "server unreachable / wrong endpoint" distinctly from "model not loaded",
  and links to the settings dialog.

## Validation

- Backend: focused pytest for runtime-settings radiance fields, settings-change
  provider invalidation, removed-router 404s (run from `backend/` via `uv run
  pytest …`); full `npm run test:backend` before commit.
- Frontend: updated `RadianceGenerationPanel`/`GenerationPanel` tests (no
  workflow dropdown; slider/drop-slot rendering from a fixture manifest),
  `ReferenceAssetPicker` tests replaced by drop-slot tests,
  `npm run test` and production build/typecheck.
- Manual smoke against the live Radiance server: switch endpoint in the dialog
  and generate without restart (Save disabled while a job runs); qwen-image
  generate + edit with dragged-in references and the size picker; minimax-h3
  video job with ordered references including a captured frame and a trimmed
  fragment; reference limits enforced per manifest; "Fit to output size"
  visibly sending downscaled uploads; cancel; restart interruption unchanged.
- Final audit: `git grep -in "comfyui\|continuity" -- backend frontend` leaves
  only temporal-render continuity and documented exceptions (e.g. legacy
  provenance notes).

## Left to the builder

- Exact component decomposition inside `components/`, CSS/`styled()` details,
  and how much of `generationInputFields` is shared vs. re-implemented, as long
  as the visible behavior above holds.
- Whether the extension generation bridge keeps a slimmed `WorkflowRules`-free
  contract or a radiance-native one (tests must not reference uninstalled
  packages).
- The concrete size-preset list (aspect ratios × resolutions) shown when a
  model exposes no choices, and the upload mechanics for prepared reference
  media (transient project upload vs. visible asset), as long as "Keep
  original" sends untouched files and "Fit to output size" visibly sends
  downscaled media.
- Deletion order and intermediate commits; keep the tree green (typecheck +
  touched tests) after each.
