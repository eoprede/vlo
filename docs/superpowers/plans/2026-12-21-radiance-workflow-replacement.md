# Radiance-Only Generation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the ComfyUI-era workflow/continuity system from the `radiance-port` fork, rebuild `RadianceGenerationPanel` with the old panel's look and feel (drop-slot media, sliders, size presets, frame/trim reference workflow), and add runtime-editable Radiance endpoint settings.

**Architecture:** The Radiance controller (`useRadianceGeneration` / `RadianceGenerationController`) and backend provider/queue stay semantically unchanged; everything else is deletion (workflow catalog, rules, legacy input system) and presentation (new panel components fed by the normalized capability manifest). Endpoint settings live in the existing `/app/settings` runtime-settings seam and invalidate the provider singleton.

**Tech Stack:** React 19 + MUI + dnd-kit + vitest (frontend), FastAPI + pytest (backend), uv for Python, mediabunny + canvas for browser-side media prep.

**Spec:** `docs/superpowers/specs/2026-12-21-radiance-workflow-replacement-design.md`

## Global Constraints

- Radiance is called only by the backend; browsers call VLO routes only.
- All Python environment operations go through `uv` from `backend/` (`uv run pytest …`, `uv sync`, `uv pip`); never bare `pip`/`python -m venv`.
- Frontend changes: `npm run test` before commit; backend changes: `npm run test:backend` (root) before commit. During iteration use focused runs (`uv run pytest tests/test_x.py -k pattern`, `npm run test -- --run <pattern>`). Typecheck is `npm run build --prefix frontend` (runs `tsc -b && vite build`); there is no separate typecheck script — do not use `npx tsc --noEmit -p frontend` (the root `tsconfig.json` only lists project references).
- Do not touch temporal-render `continuity` (`FilterRenderContinuity`, `TemporalRenderCoordinator`, extension SDK sample types) — unrelated concept.
- Do not remove the `model_work` coordinator or its lease-width setting (SAM2/beats/SAM-audio depend on them).
- Only qwen-image and minimax-h3 matter; unused model workflows leave with the catalog.
- Keep the generic extension platform (panel-section registry, UI slots, SDK); only workflow coupling is deleted.
- Follow the repo style guide (AGENTS.md): named exports, function declarations, `styled()` for repeated elements, `import type`, tests in `__tests__/`.
- `npm run check:extension-surface` before final handoff.

## Review Focus

Failure modes the spec implies that per-task tests must pin (each gets a test in the named task):

1. **Wrong/unreachable endpoint** — a bad saved URL must surface as a distinct "server unreachable / wrong endpoint" state with a link to settings, never a silent empty model list or a "model not loaded" message (Tasks 1, 3).
2. **API key semantics** — `GET /app/settings` never returns the raw key (only `hasRadianceApiKey`); a PATCH omitting the key keeps it; `null` clears it (Task 1).
3. **Busy guard race** — a PATCH while any Radiance job is active or pending returns 409 and leaves the provider and running job intact; the dialog disables Save in that state (Tasks 1, 3).
4. **Reference limits and legacy loads** — a manifest without numeric caps leaves slots unbounded; with caps, adding N+1 is blocked client-side; a legacy project with persisted workflow-era generation state opens without crashing (Tasks 2, 6, 7).
5. **Prepared media integrity** — "Keep original" submits untouched asset files; "Fit to output size" downscales without ever upscaling; prepared uploads are resolvable by the backend resolver for submission and provenance (Task 9).

---

### Task 1: Radiance endpoint runtime settings (backend)

**Files:**
- Modify: `backend/services/runtime_settings.py`
- Modify: `backend/routers/app_settings.py`
- Modify: `backend/services/radiance/provider.py`
- Test: `backend/tests/test_radiance_settings.py` (create)
- Test: `backend/tests/test_runtime_settings.py` (extend)

**Interfaces:**
- Consumes: `RadianceProvider` singleton in `provider.py` (`get_radiance_provider`, `_radiance_provider`), existing `update_runtime_settings`, `config.RADIANCE_URL`/`RADIANCE_API_KEY`.
- Produces:
  - `runtime_settings.get_radiance_endpoint() -> tuple[str, str | None]` — effective `(base_url, api_key)`; resolution order: persisted settings > env > hardcoded fallback.
  - `runtime_settings.update_runtime_settings(..., radiance_base_url: object = _UNSET, radiance_api_key: object = _UNSET)` — `None` clears, `str` sets, `_UNSET` keeps.
  - `provider.invalidate_radiance_provider() -> None` — drops the cached singleton (best-effort async `aclose` of the old client).
  - `GET /app/settings` payload gains `settings.radianceBaseUrl: str` and `settings.hasRadianceApiKey: bool` (never the key itself).
  - `PATCH /app/settings` accepts `radianceBaseUrl?: string`, `radianceApiKey?: string | null`; returns 409 `radiance_busy` when the provider exists and `queue_snapshot()` reports any active/pending job while a radiance field changes; invalidates the provider on a successful radiance change.
  - `POST /app/settings/radiance-test` body `{baseUrl: str, apiKey?: string | null}` → 200 `{ok: true, models: number}` or 200 `{ok: false, status: int | null, error: str}`; 5-second httpx timeout, no provider state touched.

- [ ] **Step 1: Write failing tests in `backend/tests/test_radiance_settings.py`** covering: GET exposes `radianceBaseUrl`/`hasRadianceApiKey` and no raw key; PATCH with `radianceBaseUrl` persists and calls invalidation (assert next `get_radiance_provider().client.base_url` matches); PATCH `radianceApiKey: null` clears (followed by `hasRadianceApiKey: False`); PATCH while a fake job is pending → 409 and provider instance unchanged; `radiance-test` against a stub server returns `{ok: true}` and against an unreachable URL returns `{ok: false}`. Follow `backend/tests/test_radiance_provider.py` fixtures for stubbing the client.
- [ ] **Step 2: Run to verify failure** — `uv run pytest tests/test_radiance_settings.py -v` from `backend/`; expect failures on missing keys.
- [ ] **Step 3: Implement** — add the two fields to `RuntimeSettings`/`update_runtime_settings` (mirror `_normalize_workflow_mode` style; `_normalize_install_dir` shows URL/string normalization), the `radiance-test` endpoint (httpx), the busy guard (`from services.radiance.provider import get_radiance_provider` only when a radiance field is being changed and `_radiance_provider is not None`), and switch `RadianceProvider.__init__` defaults from `config.RADIANCE_URL`/`RADIANCE_API_KEY` to `runtime_settings.get_radiance_endpoint()`.
- [ ] **Step 4: Run tests to verify pass** — `uv run pytest tests/test_radiance_settings.py tests/test_runtime_settings.py tests/test_radiance_provider.py -v`; also `uv run pytest tests/test_release_runtime.py -v` to confirm startup health.
- [ ] **Step 5: Commit** — `git add backend/services/runtime_settings.py backend/routers/app_settings.py backend/services/radiance/provider.py backend/tests/test_radiance_settings.py backend/tests/test_runtime_settings.py && git commit -m "Add runtime-editable Radiance endpoint settings"`

---

### Task 2: Forward numeric reference caps in the capability manifest

**Files:**
- Modify: `backend/services/radiance/capabilities.py` (in `_fallback_parameters`, lines ~466–483)
- Test: `backend/tests/test_radiance_capabilities.py` (extend)
- Modify: `frontend/src/features/generation/radiance/capabilities.ts`
- Test: `frontend/src/features/generation/radiance/__tests__/capabilities.test.ts` (create or extend)

**Interfaces:**
- Consumes: existing `_capability_number`, `RadianceParameterDefinition` (already serializes `minimum`/`maximum`).
- Produces:
  - Manifest video params `ref_image`/`ref_video`/`ref_audio` carry `maximum: <cap>`.
  - Frontend `radiance/capabilities.ts`:
    `export type RadianceReferenceSlot = { kind: RadianceMediaKind; family: "image" | "video" | "audio" | null; limit: number | null }`
    `export function referenceSlotsForOperation(manifest: RadianceCapabilityManifest | null, operation: RadianceOperation): RadianceReferenceSlot[]`
    — derives from `availableMediaKinds` and splits `reference` into image/video slots (video slot only when the operation is `video`); `limit` from the matching parameter's `maximum` (`ref_image`/`ref_video`/`ref_audio`), `null` when absent.

- [ ] **Step 1: Write failing backend test** — a video-capable card with `video_max_ref_images: 9` yields a `ref_image` parameter whose `maximum == 9` (mirror existing `_fallback_parameters` tests in `test_radiance_capabilities.py`).
- [ ] **Step 2: Run to fail** — `uv run pytest tests/test_radiance_capabilities.py -k ref_ -v`.
- [ ] **Step 3: Implement** — `add("ref_image", "reference", maximum=max_ref_images)` (same for video/audio).
- [ ] **Step 4: Run backend test to pass.**
- [ ] **Step 5: Write failing frontend tests** — fixture manifest with caps: video operation returns `[{kind:"reference",family:"image",limit:9},{kind:"reference",family:"video",limit:4},…]`; caps absent → `limit: null`; image operation returns no video-family slot.
- [ ] **Step 6: Run to fail, implement `referenceSlotsForOperation`, run to pass** — `npm run test -- --run radiance/__tests__/capabilities`.
- [ ] **Step 7: Commit** — both files + tests, message "Expose per-kind reference limits to the UI".

---

### Task 3: Endpoint settings UI, live refresh, and unreachable state

**Files:**
- Modify: `frontend/src/types/RuntimeStatus.ts`, `frontend/src/services/runtimeApi.ts`
- Modify: `frontend/src/app/layout/RuntimeSettingsDialog.tsx`
- Create: `frontend/src/features/generation/radiance/settingsEvents.ts`
- Modify: `frontend/src/features/generation/hooks/useRadianceGeneration.ts`
- Modify: `frontend/src/features/generation/components/RadianceGenerationPanel.tsx`
- Test: `frontend/src/app/layout/__tests__/RuntimeSettingsDialog.test.tsx` (create/extend), `frontend/src/features/generation/hooks/__tests__/useRadianceGeneration.test.ts` (extend)

**Interfaces:**
- Consumes: Task 1 payload fields + `POST /app/settings/radiance-test`; `GET /radiance/jobs` (queue counts for the busy guard).
- Produces:
  - `settingsEvents.ts`: `export function notifyRadianceSettingsChanged(): void` and `export function subscribeRadianceSettingsChanged(listener: () => void): () => void`; plus `export function requestOpenRuntimeSettings(): void` / `subscribeOpenRuntimeSettings` (same module) so the generation panel can open the dialog.
  - `runtimeApi.ts`: `export async function testRadianceConnection(input: { baseUrl: string; apiKey?: string | null }): Promise<{ ok: boolean; models?: number; error?: string }>`.
  - `useRadianceGeneration` subscribes to settings changes and refetches models + capabilities (existing load path; no new exposed surface).
- [ ] **Step 1: Write failing dialog tests** — Radiance section renders saved `baseUrl` and empty key field with "Key saved" hint when `hasRadianceApiKey`; Test connection success shows models count, failure shows error; Save disabled while `GET /radiance/jobs` reports an active job; saving posts only edited fields (`radianceBaseUrl` changed, `radianceApiKey` omitted when left blank) and calls `notifyRadianceSettingsChanged`.
- [ ] **Step 2: Run to fail** — `npm run test -- --run RuntimeSettingsDialog`.
- [ ] **Step 3: Implement** — extend payload types (`radianceBaseUrl: string; hasRadianceApiKey: boolean`), the dialog section (URL TextField with http/https validation, password key field + "Remove key" button sending `null`, Test button, busy fetch), `settingsEvents.ts`, `testRadianceConnection`, and hook subscription. Wire `requestOpenRuntimeSettings` to the existing dialog mount (`AppSettingsMenu`/layout host — subscribe and open).
- [ ] **Step 4: Panel unreachable state** — extend the "Capabilities unavailable" block: when the models list request failed (add `connectionError: string | null` to `useRadianceGeneration`'s returned controller and `RadianceGenerationController` in `radiance/types.ts`), show "Cannot reach the Radiance server at <baseUrl>" + **Open settings** button instead of the load-model buttons. Add a panel test for this branch.
- [ ] **Step 5: Run all touched tests to pass; `npm run build --prefix frontend` (canonical typecheck + production build).**
- [ ] **Step 6: Commit** — message "Add Radiance endpoint settings UI with live refresh".

---

### Task 4: Backend workflow/ComfyUI removal

**Files:**
- Delete: `backend/routers/workflows.py`, `backend/services/workflow_rules/`, `backend/services/gen_pipeline/`, `backend/services/workflow_modes.py`, `backend/assets/.config/default_workflows/`, `backend/assets/.config/high_vram_workflows/`, `backend/assets/.config/workflow_menu.json`, `backend/assets/.config/info.txt`
- Modify: `backend/main.py` (drop `workflows_router` include + `sweep_prepared_media` hook), `backend/services/runtime_settings.py` (drop `workflow_mode`/`high_vram_prompt_status` + helpers, and the `get_comfyui_url`/`get_comfyui_install_dir` definitions — they live here, not in `model_registry.py`), `backend/routers/app_settings.py` (drop those payload fields + `build_public_settings_payload` wiring), `backend/services/model_registry.py` (drop `is_comfyui_local` and the `get_comfyui_url`/`get_comfyui_install_dir` imports/usage), `backend/routers/downloads.py` (drop workflow-model specs), `backend/services/runtime_settings.py` `RuntimeSettings` TypedDict
- Test: delete/adjust `backend/tests/test_workflow_rules*`, `test_legacy_workflow_downloads.py`, and every test importing removed modules or reading the deleted catalogs — including `test_minimax_h3_*_workflow.py`, `test_minimax_h3_inpaint_*.py`, `test_image_workflow_lora_stacks.py`, `test_inpaint_mask_grow.py`, `test_downloads.py`, `test_downloads_routes_workflow_graph.py`, `minimax_h3_profiles.py` (find the rest via `uv run pytest tests -q --collect-only 2>&1 | Select-String "Error"`); extend `test_runtime_settings.py` for the removed fields.

**Interfaces:**
- Consumes: Task 1 (radiance fields already live in runtime settings).
- Produces: `GET /workflows` → 404; `update_runtime_settings` silently ignores stale `workflowMode` keys (browsers mid-session still PATCH it — do not 400).

- [ ] **Step 1: Write failing test** — in `backend/tests/test_release_runtime.py` (or new `test_workflow_removal.py`): `GET /workflows` returns 404 and `/app/settings` GET omits `workflowMode`/`shouldPromptForHighVram`.
- [ ] **Step 2: Run to fail** — `uv run pytest tests/test_workflow_removal.py -v`.
- [ ] **Step 3: Delete the files above; edit the modified files.** Keep `model_work` coordinator, lease width, hardware/VRAM payload, SAM2 download specs. Remove the `downloads` workflow path only where `model_type == "comfyui-workflow"`.
- [ ] **Step 4: Fix collection errors** — run `uv run pytest tests -q --collect-only` from `backend/`; delete tests of removed modules and catalog-only workflow tests (see Files list), trim assertions referencing `workflow_mode` in `test_runtime_settings.py`/`test_release_runtime.py`/`test_data_dir_config.py`.
- [ ] **Step 5: Run full backend suite** — `uv run pytest -q`; expect green. Also `uv run python -c "import main"` health check.
- [ ] **Step 6: Commit** — message "Remove ComfyUI workflow catalog and pipeline from the backend".

---

### Task 5: Frontend workflow surface removal (dropdown, modes, menus)

**Files:**
- Modify: `frontend/src/features/generation/GenerationPanel.tsx` (drop `useWorkflowRules`, the Workflow `Select`, `workflowId`/`workflowRules` props → renders `RadianceGenerationPanel` directly)
- Modify: `frontend/src/features/generation/components/RadianceGenerationPanel.tsx` + `components/GenerationExtensionHosts.tsx` (drop the two workflow props; section resolution from `generationPanelSectionRegistry` alone)
- Delete: `frontend/src/features/generation/hooks/useWorkflowRules.ts`, `frontend/src/features/generation/services/workflowRulesApi.ts`, `frontend/src/features/generation/workflowMenu.ts`, `frontend/src/app/layout/HighVramWorkflowPrompt.tsx` (+ its mount in the app shell)
- Modify: `frontend/src/app/layout/RuntimeSettingsDialog.tsx` (remove Workflow mode select), `frontend/src/types/RuntimeStatus.ts` + `frontend/src/services/runtimeApi.ts` (drop `workflowMode`), `frontend/src/services/downloadApi.ts` + `ModelDownloadPanel.tsx` (drop `workflowId` paths)
- Test: update `frontend/src/features/generation/components/__tests__/GenerationPanel.test.tsx`, `__tests__/AppSettingsMenu.test.tsx`, `runtimeApi.test.ts`, `downloadApi.test.ts` as touched.

**Interfaces:**
- Consumes: Task 3's dialog changes; `GenerationExtensionHosts` keeps `controller` prop only.
- Produces: `<GenerationPanel />` takes no props (verify all mount sites: `rightSidebarHostViews.ts`, tests).

- [ ] **Step 1: Update `GenerationPanel.test.tsx` first** — asserts no workflow `Select` in the DOM and the radiance panel renders; run to fail (`npm run test -- --run GenerationPanel`).
- [ ] **Step 2: Implement removals and prop drops; fix every import the compiler flags** (`npm run build --prefix frontend` loop).
- [ ] **Step 3: Run touched suites** — `npm run test -- --run GenerationPanel RuntimeSettingsDialog AppSettingsMenu downloadApi runtimeApi`; green.
- [ ] **Step 4: Commit** — message "Drop the workflow dropdown, workflow mode, and workflow download UI".

---

### Task 6: Delete the legacy workflow-input system and trim the store

**Files:**
- Delete: `frontend/src/features/generation/components/GenerationInputs.tsx`, `GenerationInputsDraftFields.tsx`, `generationInputFields.tsx`, `generationInputFieldValues.ts`, `GenerationPanelSectionHost.tsx`, `WidgetInputs.tsx`, `constants/inputNodeMap.ts`, `draft/` (all three modules), `frontend/src/features/extensions/generation/ExtensionGenerationBridge.ts`, `ExtensionGenerationDraftCapture.tsx`, `ExtensionGenerationDraftFields.tsx`, `GenerationInputCapture.ts`, `extensionGenerationInputsDraft.ts`, `extensionGenerationTransactionPort.ts`, plus the workflow-rules-only utils `utils/workflowInputs.ts`, `utils/workflowNodeSignature.ts`, `utils/widgetValueReconciliation.ts`, `utils/widgetSubmissionState.ts`, `utils/storedWidgetValues.ts`, `utils/dynamicWidgetBounds.ts`, `utils/nodeBypassWidgets.ts`, `utils/rangeWidgetPairs.ts`, `utils/loraStacks.ts`, `utils/loraLoaderWidgets.ts`, `utils/slotExtractionRequests.ts`, `utils/familyAssignment.ts`, `store/useMediaInputPreparationStore.ts` (and any file that only compiles against deleted types), plus their tests and the conformance tests that load the uninstalled `vlo.minimax-prompt` package (`extensions/views/__tests__/Minimax*`, `extensions/generation/__tests__/LoraPolicyConformance*` if applicable). Note: `services/workflowRules` is a directory (`types.ts` + helpers), not a single file — delete the whole directory if nothing radiance-native still types against it.
- Keep in place: `frontend/src/features/generation/components/SliderWithCustomOverride.tsx` (Task 8 reuses it)
- Create: `frontend/src/features/generation/components/ExtensionPanelSections.tsx` — thin replacement for the `GenerationInputs` sections shell used by `GenerationExtensionHosts`: renders registered panel sections + `ExtensionUiSlot`s (copy the section-header markup from `GenerationInputs`, no workflow-rules types)
- Modify: `frontend/src/features/generation/components/GenerationExtensionHosts.tsx` (mount `ExtensionPanelSections`; publish the radiance session without the workflow sections argument), `frontend/src/features/generation/radiance/session.ts` (drop `sections` parameter of `createRadianceSessionPublication` or keep it fed from the registry), `frontend/src/features/generation/useGenerationStore.ts` + `persistence/generationPanelSnapshot.ts` (strip workflow id/rules/draft state; keep `regenerateRadianceAsset` and delivery/restore state)
- **Keep:** `pipeline/`, `processing/`, `utils/inputSelection.ts`, `constants/mediaKinds.ts`, `radiance/` module, `GenerationSessionService`, panel-section registry, `services/workflowRules/` directory (only if the session/extension surface still types against it; otherwise delete and fix the session types to be radiance-native — the spec allows either).

**Interfaces:**
- Consumes: Task 5's propless `GenerationExtensionHosts` contract.
- Produces: `useGenerationStore` exposes at minimum: `regenerateRadianceAsset(asset: Asset): Promise<void>`, plus whatever Task 8/9 keep for parameter/reference drafts; `ExtensionPanelSections` props: `{ sections: readonly PanelSectionDescriptor[] }` (exact type from `GenerationPanelSectionRegistry`).

- [ ] **Step 1: Write the guard test** — extend `GenerationPanel.test.tsx`: rendering `GenerationPanel` inside a project with legacy persisted generation state (fixture with `workflowId: "vlo_ltx2_5.json"` in the snapshot) renders the radiance panel without throwing. Run; note which parts crash.
- [ ] **Step 2: Replace the sections host** — build `ExtensionPanelSections`, switch `GenerationExtensionHosts` to it, drop the all-noop `GenerationInputs` mount. Run `npm run test -- --run GenerationExtensionHosts panelTakeovers hostMenus` (adjust as needed).
- [ ] **Step 3: Delete files in the list above in one sweep; run `npm run build --prefix frontend` and fix fallout by deleting any remaining dead consumers (not by resurrecting types). Trim `useGenerationStore` and the snapshot persistence to radiance-relevant fields, migrating the persisted snapshot reader to ignore unknown legacy keys.**
- [ ] **Step 4: Run the full frontend suite** — `npm run test` (this is the task where many tests die with their subjects; every surviving test passes).
- [ ] **Step 5: Commit** — message "Remove ComfyUI-era generation inputs and legacy store state".

---

### Task 7: Drop-slot reference media grid

**Files:**
- Create: `frontend/src/features/generation/components/RadianceMediaSlots.tsx`
- Create: `frontend/src/features/generation/components/__tests__/RadianceMediaSlots.test.tsx`
- Delete: `frontend/src/features/generation/components/ReferenceAssetPicker.tsx` + `__tests__/ReferenceAssetPicker.test.tsx` (drop its mount point too: `ReferenceFields` inside `RadianceGenerationPanel.tsx`)
- Modify: `frontend/src/features/generation/components/RadianceGenerationPanel.tsx` (mount `RadianceMediaSlots`)

**Interfaces:**
- Consumes: Task 2 `referenceSlotsForOperation`; `controller.references` / `controller.setReferences`; dnd-kit `DndContext` already wraps the editor (`app/Editor.tsx`); drag payload from `MediaAssetCard` (`useDraggable` data `{ type: "asset", asset, clip }` — read `active.data.current.type === "asset"`); acceptance rules copied from `ReferenceAssetPicker.acceptsAsset` (move into `RadianceMediaSlots.tsx` as `acceptsAssetForSlot(asset, slot)`); drag-over styling pattern from the deleted `GenerationInputsDraftFields` (`useDroppable` + `isOver`).
- Produces: `RadianceMediaSlots({ manifest, operation, references, onChange }: { manifest: RadianceCapabilityManifest; operation: RadianceOperation; references: RadianceReferenceInput[]; onChange(references: RadianceReferenceInput[]): void })`. Tiles carry `data-testid="radiance-media-tile"` and `data-media-kind`.

- [ ] **Step 1: Write failing tests** — with a fixture manifest (limits 9 images / 4 videos): one labeled grid per slot; dropping an image asset on the image-reference slot calls `onChange` with `{assetId, mediaKind:"reference"}`; dropping a video asset on the image-reference slot calls `onChange` too (Task 9 turns this into the frame picker; for now store the reference); at the limit, drop and the add-menu stop producing new references and the grid shows "9 / 9"; remove/reorder round-trips preserve order across kinds; keyframe tiles expose a First/Last position select writing `position`.
- [ ] **Step 2: Run to fail** — `npm run test -- --run RadianceMediaSlots`.
- [ ] **Step 3: Implement** — one `useDroppable` per grid (`id: radiance-slot-${kind}-${family ?? "any"}`), `styled()` tile (thumbnail via the same preview source `MediaAssetCard` uses), header with label + count/limit, tile actions (up/down/remove, keyframe position), click-to-add opens a compact asset-list popover filtered by `acceptsAssetForSlot` and remaining limit.
- [ ] **Step 4: Run tests to pass; update `RadianceGenerationPanel.test.tsx` expectations for the replaced picker; commit** — message "Replace reference rows with drag-and-drop media slots".

---

### Task 8: Capability controls in the old visual language

**Files:**
- Create: `frontend/src/features/generation/components/SizePresetPicker.tsx` (+ test)
- Modify: `frontend/src/features/generation/components/RadianceGenerationPanel.tsx` (rework `CapabilityParameterControl`, section layout, Advanced as collapsible `Accordion` with chevron header, styled `PanelSection` headers, Generate button/spacing aligned with the old panel)
- Reuse unchanged: `frontend/src/features/generation/components/SliderWithCustomOverride.tsx`
- Test: `frontend/src/features/generation/components/__tests__/RadianceGenerationPanel.test.tsx` (extend)

**Interfaces:**
- Consumes: `RadianceParameterDefinition` (`data_type: "size"`, `choices`, `minimum`/`maximum`), `controller.setParameter/clearParameter`.
- Produces: `SizePresetPicker({ value, onChange, choices, default }: { value: string | undefined; onChange(size: string | null): void; choices?: readonly unknown[]; default?: unknown })`. Preset table constant `SIZE_PRESETS` in the component file: ratios `1:1, 4:3, 3:4, 16:9, 9:16, 3:2, 2:3` × base edge `512, 768, 1024, 1280, 1536` (each ratio resolves the base edge to `WxH` rounded to multiples of 16); a "Custom…" mode toggles a text field committing `WxH`; when `choices` is non-empty the picker lists exactly those choices plus Custom.

- [ ] **Step 1: Write failing tests** — a parameter `size` renders preset chips, not a text box; choosing 16:9 @ 1024 commits `"1024x576"`; Custom mode commits typed text verbatim; a parameter with min/max renders `SliderWithCustomOverride` and commits numbers; a `choices` enum renders a labeled select; Advanced params hidden until the Accordion opens; `data_type: "size"` never renders the plain text path.
- [ ] **Step 2: Run to fail** — `npm run test -- --run RadianceGenerationPanel SizePresetPicker`.
- [ ] **Step 3: Implement** the picker and control dispatch; restyle sections: `PanelSection` styled wrapper (header + body), order Model/Operation → Prompt → Media slots → Parameters → Advanced (Accordion) → Generate → Queue/Jobs.
- [ ] **Step 4: Run tests to pass; commit** — message "Rebuild generation controls with size presets and sliders".

---

### Task 9: Frame capture, fragment trim, and "fit to output size" references

**Files:**
- Create: `frontend/src/features/generation/radiance/mediaPrep.ts`
- Create: `frontend/src/features/generation/radiance/__tests__/mediaPrep.test.ts`
- Create: `frontend/src/features/generation/components/FramePickerDialog.tsx` (video preview + tick slider + Capture; reuse `captureFramePngAtTick` from `generation/utils/inputSelection.ts` and the extraction helpers in `userAssets/services/AssetExtractionService.ts`)
- Modify: `frontend/src/features/generation/components/RadianceMediaSlots.tsx` (tile action menu: "Capture frame…" for video assets in image slots; "Trim fragment…" for reference-video slots; both commit via prepared uploads)
- Modify: `frontend/src/features/generation/hooks/useRadianceGeneration.ts` (prepared-upload step before `generateRadiance`; `referenceResolution: "keep" | "fit"` handling)
- Modify: `frontend/src/features/generation/radiance/types.ts` (`RadianceGenerationController` gains `preparedFiles: ReadonlyMap<string, File>`, `setPreparedFile(assetId: string, file: File): void`, `referenceResolution: "keep" | "fit"`, `setReferenceResolution(value): void`)
- Modify: `frontend/src/features/generation/components/RadianceGenerationPanel.tsx` (Advanced: "Reference resolution" select with the two options)

**Interfaces:**
- Consumes: `uploadRadianceAsset(projectId, assetId, file)` (`services/radianceBackendApi.ts` → `POST /radiance/assets/upload`, backend `store_asset_upload` makes the synthetic ID resolvable); `extractAssetRangeFile({sourceFile, mediaType}, startTicks, endTicks)`; `captureFramePngAtTick`; `resolveResizeTarget` + canvas helpers in `pipeline/utils/media.ts`; mediabunny resize in `processing/videoResize.ts`.
- Produces (`mediaPrep.ts`):
  - `fitSizeWithin(target: string, width: number, height: number): { width: number; height: number } | null` — pure; parses `"WxH"`, returns null when target ≥ source (never upscale) or malformed.
  - `prepareImageFileFit(file: File, target: string): Promise<File>` (canvas path)
  - `prepareVideoFileFit(file: File, target: string): Promise<File>` (mediabunny path)
  - Synthetic ids: `export function makePreparedAssetId(): string` → `"prepared_" + crypto.randomUUID()`.

- [ ] **Step 1: Write failing `mediaPrep` tests** — `fitSizeWithin("1024x1024", 2048, 1536)` → `{1024, 768}` (fit, never upscale, no upscale when source smaller → null); prepare functions mocked on the canvas/mediabunny seams; `makePreparedAssetId` uniqueness/prefix.
- [ ] **Step 2: Run to fail** — `npm run test -- --run mediaPrep`; implement; run to pass.
- [ ] **Step 3: Write failing hook tests** — `generate()` with a prepared file for `prepared_x` in references first calls `uploadRadianceAsset(projectId, "prepared_x", file)` (mock `radianceBackendApi`), then `generateRadiance` with the same reference id; when `referenceResolution === "fit"`, unprepared image/video references are fetched and run through the fit helpers before submission and replaced by synthetic ids; when `"keep"`, no upload calls happen (Review Focus 5).
- [ ] **Step 4: Implement hook changes in `useRadianceGeneration.ts`** (fetch original bytes via the asset's static URL; skip audio/`song_guide`).
- [ ] **Step 5: Write failing slot tests for dialogs** — dropping a video asset into an image-reference slot opens `FramePickerDialog` (test by rendering the panel with a stubbed capture) instead of committing the video reference; Capture commits `setPreparedFile(newId, pngFile)` + reference `{assetId: newId, mediaKind: "reference"}`; the tile menu on a reference-video tile offers Trim and commits a range file the same way.
- [ ] **Step 6: Implement the dialogs and tile menu; run all touched suites; commit** — message "Add frame capture, trim, and reference fit-to-output workflow".

---

### Task 10: Continuity cleanup, audit, full verification

**Files:**
- Delete (local data, untracked): `backend/assets/workflows/Continuity-Cleanup.json`, `Continuity-Cleanup.rules.json`, `Continuity-Still.json`, `Continuity-Video.json`, `backend/assets/workflows/workflow_menu.json` (keep `.gitignore`, `place_workflows_here`, `HOW_TO_WRITE_WORKFLOW_RULES.md` only if still referenced after Task 4 — otherwise delete), `backend/assets/.config/object_info.json`
- Delete (extension install): `extensions/installed/continuity-bridge/`, `extensions/.continuity-bridge.commit`, `backend/runtime/extensions/frontend-artifacts/continuity-bridge/`; edit `backend/runtime/extensions/approvals.json` to drop its entry
- No source changes expected beyond fixes surfaced by the audit.

- [ ] **Step 1: Remove the local files above** (remove the approvals entry with a JSON edit, e.g. `pwsh -c "(Get-Content … | ConvertFrom-Json) …"` or a direct edit).
- [ ] **Step 2: Audit** — `git grep -in "comfyui" -- backend frontend` and `git grep -in "continuity" -- backend frontend`: remaining hits must only be temporal-render continuity, doc notes, or provenance comments; fix stragglers found (e.g. stale comments in touched files).
- [ ] **Step 3: Full verification** — `npm run test`, `npm run test:backend`, `npm run build` (production frontend build), `npm run check:extension-surface` and review every reported category per AGENTS.md §8.
- [ ] **Step 4: Live smoke checklist (manual, with the user's Radiance server)** — switch endpoint in Settings and generate without restart; qwen-image generate + edit with dragged references and the size picker; minimax-h3 video with ordered refs incl. one captured frame and one trimmed fragment; "Fit to output size" visibly shrinks uploads; Cancel; kill/restart backend → jobs marked interrupted.
- [ ] **Step 5: Commit** — message "Retire Continuity remnants and verify the radiance-only surface".

---

## Plan self-review notes

- Spec coverage: §1 removal → Tasks 4, 5, 6, 10 (+ Task 3 unreachable-state); §2 panel UI → Tasks 7, 8; §3 reference workflow → Tasks 2, 9; §4 endpoint settings → Tasks 1, 3; Validation section → Task 10.
- Review Focus tests: (1) Tasks 1+3 steps; (2) Task 1 step 1; (3) Tasks 1+3; (4) Tasks 2, 6 step 1, 7 step 1; (5) Task 9 step 3.
