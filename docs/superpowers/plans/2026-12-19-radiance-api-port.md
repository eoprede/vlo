# Radiance API Port Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace ComfyUI generation with a native Radiance-backed image, image-edit, and video flow while preserving VLO’s editing and asset workflow.

**Architecture:** Add provider-neutral backend contracts and a Radiance adapter, then replace the generation panel and remove ComfyUI generation wiring. Radiance owns model execution; VLO owns normalized capabilities, persistence, provenance, recovery, and delivery.

**Tech Stack:** Python, FastAPI, httpx, pytest; TypeScript, React, Zustand, MUI, Vitest; Radiance HTTP and SSE APIs.

**Spec:** `docs/superpowers/specs/2026-12-19-radiance-api-port-design.md`

## Global Constraints

- Work on `radiance-api-port`; do not overwrite existing changes in the original `main` checkout.
- The browser calls VLO’s backend only; the backend calls Radiance.
- The final generation path has no ComfyUI runtime or protocol dependency.
- Image generation, image editing, and MiniMax-H3 video references are initial scope.
- Capabilities are versioned per model; only genuinely unset fields are omitted.
- Do not build durable generation recovery, submission reconciliation, or automatic retry; unfinished generations are interrupted on restart and manually restarted.
- Radiance owns model loading and execution; VLO uses a bounded request queue.
- Large outputs stream to temporary disk files and are atomically finalized.

## Review Focus

- **Model swap leaves stale controls:** Task 1 tests manifest invalidation per model.
- **Restart during generation:** Task 4 tests `interrupted` state and manual restart without automatic resubmission.
- **Completed video expires before download:** Task 4 tests `output_unavailable` rather than indefinite polling.
- **Image stream or backend connection is interrupted:** Task 4 tests cancellation propagation and preservation of completed images only.
- **Explicit `0`, `false`, `null`, or empty values are lost:** Task 2 tests request construction against the capability schema.

---

### Task 1: Backend capability contracts

**Files:**
- Create: `backend/services/radiance/types.py`
- Create: `backend/services/radiance/capabilities.py`
- Test: `backend/tests/test_radiance_capabilities.py`

**Interfaces:** Produces `RadianceParameterDefinition`, `RadianceCapabilityManifest`, `normalize_capability_manifest(model: str, raw: Mapping[str, object]) -> RadianceCapabilityManifest`, and `validate_capability_manifest(manifest: RadianceCapabilityManifest) -> None`.

- [ ] Create `backend/.venv` with `py -m venv backend/.venv` and install `backend/requirements-test.txt` using `backend/.venv/bin/python -m pip`.
- [ ] Write failing tests for normalization, invalid metadata, and per-model manifest invalidation.
- [ ] Run `backend/.venv/bin/python -m pytest backend/tests/test_radiance_capabilities.py -q`; expected: FAIL because the module is missing.
- [ ] Implement the types and functions; rerun the focused test; expected: PASS.
- [ ] Commit the capability contract and tests.

### Task 2: Radiance transport and request construction

**Files:**
- Create: `backend/services/radiance/client.py`
- Create: `backend/services/radiance/requests.py`
- Create: `backend/scripts/validate_radiance.py`
- Test: `backend/tests/test_radiance_requests.py`
- Test: `backend/tests/test_radiance_client.py`

**Interfaces:** Defines `RadianceGenerationRequest`, `RadianceImageEvent`, and `RadianceVideoJob` in `requests.py`. Produces `RadianceClient` with `list_models() -> list[dict[str, object]]`, `get_capabilities(model: str) -> RadianceCapabilityManifest`, `generate_image(request: RadianceGenerationRequest) -> AsyncIterator[RadianceImageEvent]`, `create_video(request: RadianceGenerationRequest) -> RadianceVideoJob`, `get_video(job_id: str) -> RadianceVideoJob`, `cancel_video(job_id: str) -> None`, and `download_video(job_id: str, destination: Path) -> Path`; produces `build_image_request` and `build_video_request` with schema-validated parameter mapping.

- [ ] Write failing request-builder and mocked-transport tests, including explicit `0`, `false`, `null`, and empty values.
- [ ] Run `backend/.venv/bin/python -m pytest backend/tests/test_radiance_requests.py backend/tests/test_radiance_client.py -q`; expected: FAIL.
- [ ] Implement the client, request builders, and standalone validation script; rerun both tests; expected: PASS.
- [ ] Commit the transport and request contracts.

### Task 3: Backend provider and routes

**Files:**
- Create: `backend/services/radiance/provider.py`
- Create: `backend/routers/radiance.py`
- Modify: `backend/config.py`
- Modify: `backend/main.py`
- Modify: `backend/services/generation_delivery/service.py`
- Modify: `backend/routers/generation_delivery.py`
- Test: `backend/tests/test_radiance_provider.py`
- Test: `backend/tests/test_radiance_router.py`

**Interfaces:** Consumes Tasks 1–2. Produces `RadianceDeliveryEvent` and provider functions, plus `/radiance/models`, `/radiance/capabilities`, `/radiance/generate`, `/radiance/cancel`, and `/radiance/jobs` routes. Adds configurable `RADIANCE_URL` and adapts the existing delivery service without a ComfyUI-shaped contract.

- [ ] Write failing provider and router tests for image generation, image editing, video submission, and normalized delivery events.
- [ ] Run `backend/.venv/bin/python -m pytest backend/tests/test_radiance_provider.py backend/tests/test_radiance_router.py -q`; expected: FAIL.
- [ ] Implement the provider, routes, configuration, and router registration; rerun both tests; expected: PASS.
- [ ] Commit the backend generation path.

### Task 4: Generation lifecycle and provenance

**Files:**
- Create: `backend/services/radiance/jobs.py`
- Modify: `backend/services/radiance/provider.py`
- Modify: `backend/routers/radiance.py`
- Modify: `backend/main.py`
- Modify: `backend/services/generation_delivery/service.py`
- Modify: `backend/routers/generation_delivery.py`
- Test: `backend/tests/test_radiance_jobs.py`

**Interfaces:** Produces normalized generation states and `GenerationManifest`, with `normalize_job_state(raw: Mapping[str, object]) -> str`. Active jobs are tracked for status and cancellation without durable recovery; manifests contain submitted, overridden, and Radiance-reported resolved parameters.

- [ ] Write failing tests for video state transitions and progress, immediate download and atomic finalization, cancellation and failure handling, interrupted image SSE, restart with an unfinished generation, successful generation manifest persistence, and expired or unavailable output.
- [ ] Run `backend/.venv/bin/python -m pytest backend/tests/test_radiance_jobs.py -q`; expected: FAIL.
- [ ] Implement active lifecycle management, interruption handling, download finalization, and provenance; rerun the test; expected: PASS.
- [ ] Commit the generation lifecycle and provenance contract.

### Task 5: Native generation UI

**Files:**
- Create: `frontend/src/features/generation/radiance/types.ts`
- Create: `frontend/src/features/generation/radiance/index.ts`
- Create: `frontend/src/features/generation/components/RadianceGenerationPanel.tsx`
- Create: `frontend/src/features/generation/components/ReferenceAssetPicker.tsx`
- Create: `frontend/src/features/generation/hooks/useRadianceGeneration.ts`
- Create: `frontend/src/features/generation/services/radianceBackendApi.ts`
- Modify: `frontend/src/features/generation/GenerationPanel.tsx`
- Modify: `frontend/src/features/generation/index.ts`
- Modify: `frontend/src/features/generation/store/executionStoreState.ts`
- Modify: `frontend/src/features/generation/store/jobStoreState.ts`
- Modify: `frontend/src/features/generation/services/GenerationDeliveryWebSocket.ts`
- Modify: `frontend/src/features/generation/services/generationDeliveryApi.ts`
- Test: `frontend/src/features/generation/components/__tests__/RadianceGenerationPanel.test.tsx`
- Test: `frontend/src/features/generation/components/__tests__/ReferenceAssetPicker.test.tsx`
- Test: `frontend/src/features/generation/hooks/__tests__/useRadianceGeneration.test.ts`

**Interfaces:** Defines `RadianceCapabilityManifest`, `RadianceDeliveryEvent`, and `RadianceGenerationController` types. Produces `useRadianceGeneration(): RadianceGenerationController`, model-driven controls, ordered reference selection, queue status, and cancellation without direct browser calls to Radiance. Consumes VLO’s `/radiance/*` routes and the normalized generation-delivery socket.

- [ ] Install frontend dependencies with `npm install --prefix frontend` if needed.
- [ ] Write failing component and hook tests for capability-driven controls, Advanced grouping, ordered assets, statuses, and cancellation.
- [ ] Run `npm run test:run --prefix frontend -- src/features/generation/components/__tests__/RadianceGenerationPanel.test.tsx src/features/generation/components/__tests__/ReferenceAssetPicker.test.tsx src/features/generation/hooks/__tests__/useRadianceGeneration.test.ts`; expected: FAIL.
- [ ] Implement the UI, API client, hook, barrel exports, and `GenerationPanel` integration; rerun the focused tests; expected: PASS.
- [ ] Commit the native generation UI.

### Task 6: Asset provenance and import integration

**Files:**
- Modify: `frontend/src/types/Asset.ts`
- Modify: `frontend/src/features/generation/pipeline/postprocessors/importAssets.ts`
- Modify: `backend/services/radiance/jobs.py`
- Test: `frontend/src/features/generation/pipeline/postprocessors/__tests__/importAssets.test.ts`
- Test: `backend/tests/test_radiance_jobs.py`

**Interfaces:** Persists the generation manifest with generated assets while keeping legacy ComfyUI metadata out of new Radiance assets.

- [ ] Write failing tests for manifest persistence, reference asset IDs and order, output metadata, and legacy regeneration behavior.
- [ ] Run the focused frontend and backend tests; expected: FAIL.
- [ ] Implement provenance persistence and import integration; rerun both tests; expected: PASS.
- [ ] Commit asset provenance and import behavior.

### Task 7: ComfyUI removal and final verification

**Files:**
- Delete: `backend/routers/comfyui.py`, `backend/routers/comfyui_compat.py`, `backend/services/comfyui/`, and `backend/services/model_work/comfyui_admission.py`
- Delete: `frontend/src/features/generation/components/ComfyUIEditor.tsx`, `frontend/src/features/generation/iframeTimelineSelection/`, and the ComfyUI-only files `comfyuiApi.ts`, `ComfyUIWebSocket.ts`, `IframeGenerationAdoptionController.ts`, `comfyAssetDrop.ts`, `iframeBridgeClient.ts`, `workflowBridge.ts`, `workflowSyncController.ts`, `GenerationInputCapture.ts`, `manualWorkflowWidgets.ts`, `objectInfoWidgets.ts`, and `workflowNodeCatalogue.ts` under `frontend/src/features/generation/services/`
- Modify: `backend/main.py`, `backend/config.py`, `backend/services/model_registry.py`, `backend/services/model_work/coordinator.py`, `backend/services/model_work/locality.py`, `backend/services/generation_delivery/service.py`, and `backend/routers/generation_delivery.py`
- Modify: The generation store and delivery files listed in Task 5, plus `frontend/src/features/generation/GenerationPanel.tsx`, `frontend/src/features/generation/index.ts`, and `frontend/src/types/Asset.ts`
- Test: Update or remove ComfyUI-specific generation tests without deleting unrelated service tests.

- [ ] Remove remaining ComfyUI generation wiring and obsolete replay paths while preserving unrelated services.
- [ ] Install full backend development dependencies with `backend/.venv/bin/python -m pip install -e "backend[dev]"` before the full backend suite.
- [ ] Run `npm run test:run --prefix frontend`, `npm run test:backend`, and `npm run check:extension-surface`.
- [ ] Expected: PASS. Do not claim a green full frontend suite while the known `TextureOutputEncoder` baseline timeout remains unresolved.
- [ ] Commit the completed Radiance-only port.
