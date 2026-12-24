# Radiance API Port Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace ComfyUI generation with a native Radiance-backed image, image-edit, and video flow while preserving VLO’s editing and asset workflow.

**Architecture:** Add provider-neutral backend contracts and a Radiance adapter, then replace the generation panel and remove ComfyUI generation wiring. Radiance owns model execution; VLO owns normalized capabilities, persistence, provenance, lifecycle, and delivery.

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
- **Restart during generation:** Task 4 tests frontend `interrupted` state after backend tracking is lost, manual restart, and no automatic resubmission.
- **Completed video expires before download:** Task 4 tests `output_unavailable` rather than indefinite polling.
- **Image stream or backend connection is interrupted:** Task 4 tests cancellation propagation and preservation of completed images only.
- **Explicit `0`, `false`, `null`, or empty values are lost:** Task 2 tests request construction against the capability schema.

## Additional Implementation Requirements

- **Media transport:** Frontend submits VLO asset IDs, not filesystem paths; the backend resolves and validates assets and constructs ordered Radiance multipart inputs. Reference images, keyframes, song guides, edit images, and masks remain distinct input types (Tasks 2, 3, and 5).
- **Restart behavior:** Unfinished generations are not recovered or automatically resubmitted after a VLO restart. Previously active frontend jobs are marked interrupted when backend tracking is lost, and the user manually restarts generation (Tasks 4 and 5).
- **Capability bootstrap:** The UI provides an explicit capability-refresh or model-initialization path when a usable manifest is unavailable. Model changes invalidate stale controls in both backend and frontend state (Tasks 3 and 5).
- **Request queue:** Implement a configurable bounded queue with explicit active and pending limits, cancellation, and queue-status reporting. Radiance remains responsible for model execution and residency (Tasks 4 and 5).
- **API contract:** Backend request, response, error, and delivery-event schemas are explicit and contract-tested against frontend types (Tasks 3 and 5).
- **Integration testing:** Provide opt-in tests against the deployed Radiance API for image generation/editing, SSE streaming, video generation, multipart references, cancellation, polling, downloading, cold-model initialization, and model swaps (Task 7).
- **Provenance round-trip:** Generation manifests survive asset serialization, project saving, and reopening. Submitted, overridden, and Radiance-reported resolved parameters remain distinct (Task 6).
- **Final verification:** Include backend startup, frontend production build/type checking, and a repository-wide audit for remaining ComfyUI runtime or protocol dependencies (Task 8).

---

### Task 1: Backend capability contracts

**Files:**
- Create: `backend/services/radiance/types.py`
- Create: `backend/services/radiance/capabilities.py`
- Test: `backend/tests/test_radiance_capabilities.py`

**Interfaces:** Produces `RadianceParameterDefinition`, `RadianceCapabilityManifest`, `normalize_capability_manifest(model: str, raw: Mapping[str, object]) -> RadianceCapabilityManifest`, and `validate_capability_manifest(manifest: RadianceCapabilityManifest) -> None`.

- [ ] Create and manage the backend virtual environment with `uv venv backend/.venv` and install `backend/requirements-test.txt` with `uv pip install --python backend/.venv/bin/python -r backend/requirements-test.txt`.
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

**Interfaces:** Defines `RadianceGenerationRequest`, `RadianceImageEvent`, `RadianceVideoJob`, `RadianceAssetReference`, and `ResolvedRadianceMedia` in `requests.py`. Produces `RadianceClient` with `list_models() -> list[dict[str, object]]`, `get_capabilities(model: str) -> RadianceCapabilityManifest`, `generate_image(request: RadianceGenerationRequest) -> AsyncIterator[RadianceImageEvent]`, `create_video(request: RadianceGenerationRequest) -> RadianceVideoJob`, `get_video(job_id: str) -> RadianceVideoJob`, `cancel_video(job_id: str) -> None`, and `download_video(job_id: str, destination: Path) -> Path`; produces `build_image_request` and `build_video_request` with schema-validated parameter mapping.

- [ ] Write failing request-builder and mocked-transport tests, including explicit `0` and `false`, plus schema-valid `null` and empty values while keeping `unset` distinct.
- [ ] Run `backend/.venv/bin/python -m pytest backend/tests/test_radiance_requests.py backend/tests/test_radiance_client.py -q`; expected: FAIL.
- [ ] Implement the client, request builders, and standalone validation script; rerun both tests; expected: PASS.
- [ ] Commit the transport and request contracts.

### Task 3: Backend provider and routes

**Files:**
- Create: `backend/services/radiance/provider.py`
- Create: `backend/services/radiance/media.py`
- Create: `backend/routers/radiance.py`
- Modify: `backend/config.py`
- Modify: `backend/main.py`
- Modify: `backend/services/generation_delivery/service.py`
- Modify: `backend/routers/generation_delivery.py`
- Test: `backend/tests/test_radiance_provider.py`
- Test: `backend/tests/test_radiance_router.py`

**Interfaces:** Consumes Tasks 1–2. Produces `RadianceDeliveryEvent`, provider functions, and `resolve_media_inputs(references: Iterable[RadianceAssetReference]) -> list[ResolvedRadianceMedia]`, implemented in `media.py` rather than `provider.py`, which resolves and validates VLO asset IDs while preserving order and distinct media kinds. Adds `/radiance/models`, `/radiance/capabilities`, `/radiance/capabilities/refresh`, `/radiance/generate`, `/radiance/cancel`, and `/radiance/jobs` routes, configurable `RADIANCE_URL`, and a provider-neutral delivery service. Generates a unique backend `instance_id` at startup and exposes it through `/radiance/jobs` and the generation-delivery WebSocket handshake. Capability-cache refresh and cold-model initialization remain separate operations; VLO uses Radiance's documented model-load operation only when available and authorized.

- [ ] Write failing provider and router tests for image generation, image editing, nonexistent asset IDs, unsupported media types, missing files, incorrect media-kind mappings, ordered asset-ID-to-multipart transport, valid multipart fields, video submission, capability refresh versus cold-model initialization, backend instance-ID handshake, and normalized delivery events.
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

**Interfaces:** Produces normalized generation states, `GenerationManifest`, and `GenerationQueue` with `enqueue(request: RadianceGenerationRequest) -> str`, `cancel(generation_id: str) -> None`, and `snapshot() -> GenerationQueueStatus`. The queue defaults to one active generation with a configurable pending limit, preserves FIFO ordering across image generation, image editing, and video generation, explicitly rejects a full pending queue, and removes cancelled queued requests without submitting them to Radiance. Active jobs are tracked for status and cancellation without durable recovery; manifests contain submitted, overridden, and Radiance-reported resolved parameters.

- [ ] Write failing tests for video state transitions and progress, immediate download and atomic finalization, FIFO ordering, full-queue rejection, queued cancellation without Radiance submission, queued and active cancellation, queue limits and status, failure handling, interrupted image SSE, restart with an unfinished generation, backend instance-ID changes, successful generation manifest persistence, and expired or unavailable output.
- [ ] Run `backend/.venv/bin/python -m pytest backend/tests/test_radiance_jobs.py -q`; expected: FAIL.
- [ ] Implement active lifecycle management, the bounded request queue, interruption handling, download finalization, and provenance; rerun the test; expected: PASS.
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

- [ ] Install frontend dependencies reproducibly with `npm ci --prefix frontend`.
- [ ] Write failing component and hook tests for capability-driven controls, Advanced grouping, ordered asset IDs without filesystem paths, capability-unavailable loading and refresh, model-switch invalidation in the React component, backend instance-ID changes, browser reload behavior, queue status, and cancellation of queued and active requests.
- [ ] Run `npm run test:run --prefix frontend -- src/features/generation/components/__tests__/RadianceGenerationPanel.test.tsx src/features/generation/components/__tests__/ReferenceAssetPicker.test.tsx src/features/generation/hooks/__tests__/useRadianceGeneration.test.ts`; expected: FAIL.
- [ ] Implement the UI, API client, hook, barrel exports, and `GenerationPanel` integration; rerun the focused tests; expected: PASS.
- [ ] Commit the native generation UI.

### Task 6: Asset provenance and import integration

**Files:**
- Modify: `frontend/src/types/Asset.ts`
- Modify: `frontend/src/features/generation/pipeline/postprocessors/importAssets.ts`
- Modify: `frontend/src/features/project/services/ProjectPersistenceService.ts`
- Modify: `backend/services/radiance/jobs.py`
- Test: `frontend/src/features/generation/pipeline/postprocessors/__tests__/importAssets.test.ts`
- Test: `frontend/src/features/project/__tests__/ProjectPersistenceService.test.ts`
- Test: `backend/tests/test_radiance_jobs.py`

**Interfaces:** Persists the generation manifest with generated assets while keeping legacy ComfyUI metadata out of new Radiance assets. Project save, close, and reopen preserve submitted, overridden, Radiance-reported resolved parameters, model revision when available, and capability-manifest version.

- [ ] Write failing tests for manifest persistence, reference asset IDs and order, output metadata, legacy regeneration behavior, and project save/close/reopen provenance round-trip.
- [ ] Run `npm run test:run --prefix frontend -- src/features/generation/pipeline/postprocessors/__tests__/importAssets.test.ts src/features/project/__tests__/ProjectPersistenceService.test.ts`; expected: FAIL.
- [ ] Run `backend/.venv/bin/python -m pytest backend/tests/test_radiance_jobs.py -q`; expected: FAIL.
- [ ] Implement provenance persistence and import integration; rerun both frontend and backend tests; expected: PASS.
- [ ] Commit asset provenance and import behavior.

### Task 7: Live Radiance integration acceptance

**Files:**
- Create: `backend/tests/test_radiance_live.py`
- Create: `backend/tests/test_radiance_live_video.py`

**Interfaces:** Opt-in tests use `RADIANCE_URL`; expensive video tests additionally require `RADIANCE_LIVE_VIDEO=1`. The standalone `backend/scripts/validate_radiance.py` script remains available. Use `qwen-image` or `qwen-image-2.1-iq8r`, never `qwen-image-2.1-fp8`, and use `minimax-h3-ref2va` for video acceptance.

Live acceptance requirements:
- Deployed model cards may expose capability flags and limits without a `parameters` mapping. Normalize them into the existing manifest contract or use direct wire tests with an explicit adapter follow-up, and add regression coverage.
- Submission timeout must exceed model load time (~30s for MiniMax/text, ~10s for Qwen-Image), or preload asynchronously with `POST /admin/models/<name>/load?wait=0`, poll `/v1/models/<name>` state/load progress or `/admin/fleet`, then submit.
- Before switching away from a running video, `DELETE /v1/videos/:id` and poll job/fleet state until it is actually stopped, allowing one denoise step (~5–30s depending on size and steps).
- Treat video generation as long-running async: poll job status rather than using a chat-suited request timeout. At 1344×768/50 steps, budget ~20+ minutes or use fewer steps, a smaller size, or turbo LoRA.
- For text models, handle `reasoning_content` or set reasoning effort appropriately.

- [ ] Add opt-in tests for actual Qwen image generation and editing, SSE partial images, ordered multipart references, cancellation, capability-cache refresh versus cold-model initialization, and model swaps after the required models are installed.
- [ ] Add separately gated video tests for progress, completion, and download, including asynchronous preload/poll, cancellation wait, and long-running async behavior.
- [ ] With `RADIANCE_URL` unset, run `backend/.venv/bin/python -m pytest backend/tests/test_radiance_live.py backend/tests/test_radiance_live_video.py -q`; expected: SKIP.
- [ ] Run against deployed Radiance with `RADIANCE_URL=http://192.168.1.110:8000/` and `RADIANCE_LIVE_VIDEO=1` for video tests; expected: PASS before final acceptance, or report the exact model/server blocker.
- [ ] Pre-plan all live tests and run them in the foreground sequentially; do not use background or parallel tests. Analyze results and redispatch failed tests only after diagnosis.
- [ ] Commit the opt-in live integration suite.

### Task 8: ComfyUI removal and final verification

**Files:**
- Delete: `backend/routers/comfyui.py`, `backend/routers/comfyui_compat.py`, `backend/services/comfyui/`, and `backend/services/model_work/comfyui_admission.py`
- Delete: `frontend/src/features/generation/components/ComfyUIEditor.tsx`, `frontend/src/features/generation/iframeTimelineSelection/`, and the ComfyUI-only files `comfyuiApi.ts`, `ComfyUIWebSocket.ts`, `IframeGenerationAdoptionController.ts`, `comfyAssetDrop.ts`, `iframeBridgeClient.ts`, `workflowBridge.ts`, `workflowSyncController.ts`, `GenerationInputCapture.ts`, `manualWorkflowWidgets.ts`, `objectInfoWidgets.ts`, and `workflowNodeCatalogue.ts` under `frontend/src/features/generation/services/`
- Modify: `backend/main.py`, `backend/config.py`, `backend/services/model_registry.py`, `backend/services/model_work/coordinator.py`, `backend/services/model_work/locality.py`, `backend/services/generation_delivery/service.py`, and `backend/routers/generation_delivery.py`
- Modify: The generation store and delivery files listed in Task 5, plus `frontend/src/features/generation/GenerationPanel.tsx`, `frontend/src/features/generation/index.ts`, and `frontend/src/types/Asset.ts`
- Test: Update or remove ComfyUI-specific generation tests without deleting unrelated service tests.

- [ ] Remove remaining ComfyUI generation wiring and obsolete replay paths while preserving unrelated services.
- [ ] Install full backend development dependencies from the backend directory with `cd backend && uv pip install --python .venv/bin/python -e ".[dev]"` before the full backend suite.
- [ ] Run a backend startup smoke test and `npm run build --prefix frontend` for production build and type checking.
- [ ] Audit `git grep -n -i comfyui -- backend frontend`; expected: no remaining runtime or protocol dependencies, with any legacy metadata or intentional documentation matches explicitly justified.
- [ ] Run `npm run test:run --prefix frontend`, `npm run test:backend`, and `npm run check:extension-surface`.
- [ ] Expected: PASS. Do not claim a green full frontend suite while the known `TextureOutputEncoder` baseline timeout remains unresolved.
- [ ] Commit the completed Radiance-only port.
