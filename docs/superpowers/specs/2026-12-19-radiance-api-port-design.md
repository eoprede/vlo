# Radiance API Port Design

Status: Ready for user approval
Branch: `radiance-api-port`

## Intent and why

Create a personal VLO fork that removes ComfyUI and uses Radiance's HTTP API directly for generation. The goal is to retain VLO's familiar editing interface and asset/timeline workflow while avoiding ComfyUI's runtime and workflow overhead.

The intended user flow is:

1. Produce or paste generation text using an external text skill.
2. Generate or edit reference images with Qwen Image.
3. Select those images as VLO assets.
4. Attach ordered images to a MiniMax-H3 video generation request.
5. Import the generated video into the existing VLO asset and timeline flow.

## Goals

- Remove the ComfyUI integration rather than maintaining a compatibility layer.
- Preserve the overall VLO UI, replacing the embedded ComfyUI editor area with a native Radiance settings panel.
- Support Qwen image generation, Qwen image editing, and MiniMax-H3 video generation with image references from the beginning.
- Expose every setting supported by the selected Radiance model through a normalized, model-specific capability manifest, with less common controls under a collapsed **Advanced** section.
- Reuse VLO's media preprocessing, postprocessing, asset import, and timeline functionality where possible without retaining hidden ComfyUI contracts.
- Normalize Radiance jobs and outputs into a provider-neutral generation-delivery flow.
- Preserve generation provenance, job recovery, and explicit failure states.
- Validate the port with standalone scripts, adapter tests, API integration tests, and VLO lifecycle tests.

## Non-goals and anti-goals

- No ComfyUI runtime, embedded ComfyUI editor, or ComfyUI protocol dependency in the target architecture.
- No requirement to preserve arbitrary ComfyUI workflows, custom nodes, or third-party ComfyUI frontend extensions.
- No immediate changes to Radiance's core server implementation; configuration and optional later enhancements are separate.
- No integration of the external text-generation skill into VLO for the initial version.
- No initial Minimax-H3 image-generation feature; it can be added later as another image model.
- No fake ComfyUI-compatible generation layer that merely translates Radiance requests into ComfyUI-shaped structures.
- Do not hardcode model-specific defaults in VLO. Only genuinely unset request fields are omitted.
- Do not assume that a cold model advertises complete capabilities through `/v1/models`.
- Do not build durable generation recovery, submission reconciliation, or automatic retry infrastructure; unfinished generations are interrupted on restart and manually restarted.
- Do not submit unbounded requests while a model is loading or another generation is occupying the server.
- Do not silently degrade reference media through unnecessary compression or resizing.
- Do not depend on the agent/model process remaining resident while a standalone Radiance test runs; model swapping may unload it.

## Constraints

- This is a personal fork, so upstream maintainer compatibility is not a constraint.
- Work must remain on the separate `radiance-api-port` branch; existing changes in the original `main` checkout must not be overwritten.
- The Radiance server address must be configurable in VLO's backend. The current development address is `http://192.168.1.110:8000/`; the browser must not call the private API directly.
- Radiance serves multiple models with on-demand loading and swapping.
- The current Radiance API provides image generation and a separate `/v1/images/edits` endpoint, streaming image responses, asynchronous video jobs, progress, cancellation, content download, model discovery, and LoRA support.
- The current Qwen Image 2.1 plugin declares reference-picture editing and inpainting support. The deployed model's advertised capabilities must still be validated before exposing edit controls.
- Current Radiance video jobs are retained in memory with TTL and count limits; continuous live video-frame streaming is not guaranteed by the current API.
- Current image generation uses a streaming HTTP request without a persistent job ID. Radiance requests cancellation when the client connection closes, but interrupted image generation cannot be resumed after a VLO restart.
- Deployed Radiance model cards may expose capability flags and limits without a `parameters` mapping; VLO must normalize them into the capability manifest or use an explicit adapter fallback with regression coverage.
- Live acceptance must use current model IDs `qwen-image` / `qwen-image-2.1-iq8r` rather than `qwen-image-2.1-fp8`, asynchronous model preload/poll when admin access is available, cancellation wait for running videos, and long-running video timeouts; text reasoning must be handled or effort configured.
- Existing VLO generation code contains ComfyUI-specific frontend and backend contracts, so a backend-only substitution is insufficient.
- Radiance's admin model-load endpoint requires loopback access or a valid API key; VLO uses it only when available and authorized.

## Approaches

1. **Hybrid ComfyUI/Radiance providers** — preserves existing workflows but retains ComfyUI and defers the desired full removal.
2. **VLO-native workflow system** — preserves a workflow catalog and rule-driven controls, but requires a new workflow definition and compiler layer.
3. **Model-driven generation panel** — replaces the editor with model-specific forms backed by normalized capabilities. This is the selected approach because it matches the user's linear image-to-video workflow and minimizes unnecessary workflow machinery.

A ComfyUI-compiler-plus-Radiance-executor alternative was also considered, but it retains ComfyUI infrastructure contrary to the chosen direction.

## Decided design

### User interface and asset workflow

Keep the existing VLO layout and generation panel appearance. Replace the embedded ComfyUI editor area with a native Radiance settings panel containing image-generation, image-editing, and video-generation forms. The panel is populated from the selected model's capability manifest, with essential controls visible and advanced controls collapsed by default.

The panel must support selecting multiple existing VLO assets as generation inputs. Reference selection preserves user-controlled order and maps ordered assets to the appropriate API fields. Reference images, keyframes, song guides, and other media inputs remain distinct because their API semantics differ. Legacy ComfyUI assets do not show a misleading regeneration action.

### Capability contract

VLO owns a normalized, versioned capability manifest for each model. It translates Radiance's capability flags and limits into UI metadata and validates that metadata before rendering controls.

Each parameter definition includes, where applicable:

- Data type and valid range or enumerated choices
- Required/optional status and default value
- Basic versus Advanced placement
- Dependencies on other parameters
- Mapping to the actual API request field

The manifest has a schema version and is cached per model. A model swap invalidates the previous model's manifest so controls cannot leak between models. Radiance's configured `capabilities` or `capabilities-cache` is the primary source when available. If no usable manifest exists, VLO shows an explicit unavailable state rather than inventing controls. When Radiance's admin load endpoint is available and authorized, VLO provides an explicit **Load model / Refresh capabilities** action; the user must invoke it before generation controls become available. The first generation request is not an implicit model-loading operation. If no load or refresh mechanism is available, the operator must load the model outside VLO and refresh the manifest. The frontend also clears previously displayed controls when the selected model changes. Refreshing VLO's capability cache and initializing a cold Radiance model are separate operations; VLO uses Radiance's documented model-load operation only when available and authorized, and live integration tests verify the deployed behavior.

### Backend and API adapter

Introduce a Radiance provider behind VLO's generation and delivery seams. The adapter is responsible for:

- Discovering models and capabilities through `/v1/models`.
- Building image requests for `/v1/images/generations` and `/v1/images/edits`, including reference pictures and optional masks.
- Building video requests for `/v1/videos`, including multipart `ref_image_N` media for `ref2va`.
- Polling `GET /v1/videos/{id}`, downloading `/v1/videos/{id}/content`, and supporting `DELETE` cancellation.
- Consuming image SSE responses, including partial-image and completed-image events.
- Translating Radiance responses, progress, errors, and job states into VLO's provider-neutral delivery messages.
- Reusing existing media preparation and asset-import postprocessors without retaining ComfyUI-specific execution contracts.

### Settings and request semantics

Expose model, prompt, media references, size/aspect, seed, steps, guidance, LoRAs, output options, duration, sampler/schedule controls, keyframes, reference media, song guide, and latent upscaling when supported. Advanced placement comes from capability metadata rather than a hardcoded VLO list.

Only genuinely unset fields are omitted from requests. A user-modified value is sent even when it equals the displayed default, including explicit `0` and `false`. Empty strings, empty arrays, and `null` are distinct states and are sent only when the capability schema defines them as valid. The UI and request builder distinguish `unset`, `null`, empty values, untouched model defaults, and user overrides.

### Generation lifecycle and provenance

Use a normalized lifecycle with states including `submitting`, `queued`, `running`, `streaming`, `partial`, `completed`, `downloading`, `succeeded`, `failed`, `cancelled`, `expired`, `output_unavailable`, and `interrupted`. Image generation may use a separate streaming state machine with `streaming` and `partial` states. Partial preview events do not enter the normal asset library as finished images; only completed image outputs become finalized assets. Radiance job completion, successful content download, and successful VLO asset import are separate events.

While VLO is running, it tracks active video job IDs for status and cancellation, downloads completed content immediately, and handles API errors, timeouts, cancellation, and expired or missing content explicitly. Expired or missing content becomes `output_unavailable`, not an indefinite polling loop. Large video downloads are streamed to temporary disk files and atomically finalized before asset import.

The backend generates a unique `instance_id` at startup and exposes it through `/radiance/jobs` and the generation-delivery WebSocket handshake. When VLO restarts, every unfinished generation is marked `interrupted`. The frontend remembers the previous instance ID and marks previously active generations `interrupted` when reconnecting with a different ID. If the browser reloads, active-job state is restored from the existing persisted frontend store when available; otherwise the UI starts with no active generation. There is no durable job recovery, submission reconciliation, automatic resubmission, or automatic retry; the user manually restarts the generation. An orphaned asynchronous Radiance video job may be left to finish or expire unless best-effort cancellation is available.

Image generation follows a separate streaming lifecycle with `streaming` and `partial` states. Frontend cancellation propagates through the VLO backend: the backend detects the abort and closes its connection to Radiance, allowing Radiance to cancel generation. An interrupted image stream is marked `interrupted`; the user can restart it. Completed images already received before an interrupted stream may be preserved and marked as interrupted rather than silently discarded; partial previews are not finalized assets.

Successful generated assets and their generation manifests persist through the existing asset-import flow independently of the in-progress job lifecycle.

### Model swapping and concurrency

Radiance remains the authority for model loading and execution. Cold or loading models are normal generation states, not unexplained failures. VLO keeps track of submitted jobs independently of model residency and surfaces loading, refusal, retry, and failure responses accurately.

VLO starts with one active generation request and a configurable maximum number of pending requests rather than an elaborate scheduler. The queue preserves FIFO ordering across image generation, image editing, and video generation, explicitly rejects a full pending queue, and removes cancelled queued requests without submitting them to Radiance. Queued and active requests can be cancelled, and queue status is reported to the UI. A second active request is allowed only where Radiance supports it and testing confirms that it behaves well. VLO does not manage model residency, VRAM allocation, or speculative model swapping; those decisions remain with Radiance. It does not submit unbounded requests while a model is loading or another generation is occupying the server.

### Reference assets and provenance

The adapter maps ordered VLO asset IDs to `ref_image_N` or the appropriate edit fields. It uses original asset files where possible; any Radiance-required preprocessing is explicit and recorded rather than silently applied. The frontend submits VLO asset IDs rather than filesystem paths. The backend resolves and validates each asset, then constructs ordered Radiance multipart inputs. Reference images, keyframes, song guides, edit images, and masks remain distinct input types, and their ordering is preserved exactly. The resolver rejects nonexistent asset IDs, unsupported media types, missing underlying files, and incorrect media-kind mappings before constructing multipart fields.

Every generated asset retains a generation manifest containing at least:

- Provider and model identifier
- Model revision or server version, when exposed
- Prompt
- Submitted parameters, exactly as sent by VLO
- User-overridden parameters
- Resolved parameters, only when Radiance reports them
- Seed, where applicable
- Reference asset IDs and their order
- LoRA selections and weights
- Radiance job ID, where applicable
- Client submission ID
- Capability manifest version
- Generation timestamp
- Output filename and media metadata

Submitted, overridden, and resolved values remain distinct. Capability-manifest defaults are not copied into resolved parameters and are not treated as effective generation values.

### Reuse and replacement

Reusable functionality includes media conversion, validation, thumbnail generation, asset storage, and timeline integration. Functionality to replace includes workflow execution, ComfyUI API communication, ComfyUI event handling, workflow-specific UI state, generation parameters, and ComfyUI-specific persistence. The new normalized generation/delivery contract is independent of ComfyUI.

Legacy ComfyUI video assets are imported as ordinary video assets and do not require regeneration migration. Other legacy asset types are not reused; users start fresh. Regeneration for old ComfyUI assets is explicitly unavailable.

## Validation

Standalone scripts validate the actual API without relying on VLO or an interactive development session. They save exact request metadata, responses, job status, errors, and downloaded media, and tolerate model loading and swapping. An opt-in integration suite uses `RADIANCE_URL` for actual image generation/editing, SSE streaming, multipart references, cancellation, cold-model initialization, model swaps, and video progress/download. Expensive video tests are separately gated by `RADIANCE_LIVE_VIDEO=1` and are not required in ordinary CI. Live acceptance uses `qwen-image` / `qwen-image-2.1-iq8r` and `minimax-h3-ref2va`, asynchronous preload/poll when admin access is available, cancellation wait for running videos, and long-running video timeouts; text reasoning is handled or effort configured. All live tests must be pre-planned and run in the foreground sequentially; no background or parallel tests; analyze results and redispatch failed tests only after diagnosis.

Additional validation covers:

- **Adapter unit tests:** request construction, omitted fields, parameter mapping, and response normalization.
- **API integration tests:** cold and warm models, model swaps, failed generation, cancellation, backend cancellation propagation, interrupted polling, restart before download, expired jobs, restart with an unfinished generation, capability bootstrap, and interrupted image SSE streams.
- **VLO lifecycle tests:** asset import, timeline integration, restart interruption, manual restart after interruption, project save/close/reopen provenance round-trip, and error handling.
- **Final verification:** backend startup, frontend production build/type checking, and a repository-wide audit using `git grep -n -i comfyui -- backend frontend`; every remaining match must be reviewed and justified.

## Left to the builder

The implementation plan should choose the concrete provider interface, file layout, state-management changes, error mapping, and test organization after these decisions are approved.
