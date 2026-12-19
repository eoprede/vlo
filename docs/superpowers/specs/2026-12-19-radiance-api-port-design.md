# Radiance API Port Design

Status: Ready for user approval
Branch: `radiance-api-port`

## Intent and why

Create a personal VLO fork that removes ComfyUI and uses Radiance's HTTP API directly for generation. The goal is to retain VLO's familiar editing interface and asset/timeline workflow while avoiding ComfyUI's runtime and workflow overhead.

The intended user flow is:

1. Produce or paste generation text using an external text skill.
2. Generate reference images with Qwen Image.
3. Select those images as VLO assets.
4. Attach them to a MiniMax-H3 video generation request.
5. Import the generated video into the existing VLO asset and timeline flow.

## Goals

- Remove the ComfyUI integration rather than maintaining a compatibility layer.
- Preserve the overall VLO UI, replacing the embedded ComfyUI editor area with a native Radiance settings panel.
- Support Qwen image generation and MiniMax-H3 video generation with image references.
- Expose every setting supported by the selected Radiance model, with less common controls under a collapsed **Advanced** section.
- Reuse VLO's existing media preprocessing, postprocessing, asset import, and timeline functionality where possible.
- Normalize Radiance jobs and outputs into VLO's existing generation-delivery flow.
- Use standalone scripts for live endpoint validation, with artifacts saved to disk.

## Non-goals and anti-goals

- No ComfyUI runtime, embedded ComfyUI editor, or ComfyUI protocol dependency in the target architecture.
- No requirement to preserve arbitrary ComfyUI workflows, custom nodes, or third-party ComfyUI frontend extensions.
- No immediate changes to Radiance's core server implementation; configuration and optional later enhancements are separate.
- No integration of the external text-generation skill into VLO for the initial version.
- No initial Minimax-H3 image-generation feature; it can be added later as another image model.
- Do not hardcode model-specific defaults in VLO. Omit unchanged request fields so Radiance and the model retain their defaults.
- Do not assume that a cold model advertises complete capabilities through `/v1/models`.
- Do not depend on the agent/model process remaining resident while a standalone Radiance test runs; model swapping may unload it.

## Constraints

- This is a personal fork, so upstream maintainer compatibility is not a constraint.
- Work must remain on the separate `radiance-api-port` branch; existing changes in the original `main` checkout must not be overwritten.
- The Radiance server is available at `http://192.168.1.110:8000/` and serves multiple models with on-demand loading and swapping.
- The current Radiance API provides image generation/editing, streaming image responses, asynchronous video jobs, progress, cancellation, content download, model discovery, and LoRA support.
- Existing VLO generation code contains ComfyUI-specific frontend and backend contracts, so a backend-only substitution is insufficient.
- Current Radiance video jobs are retained in memory with TTL and count limits; continuous live video-frame streaming is not guaranteed by the current API.

## Approaches

1. **Hybrid ComfyUI/Radiance providers** — preserves existing workflows but retains ComfyUI and defers the desired full removal.
2. **VLO-native workflow system** — preserves a workflow catalog and rule-driven controls, but requires a new workflow definition and compiler layer.
3. **Model-driven generation panel** — replaces the editor with model-specific forms backed directly by Radiance capabilities. This is the selected approach because it matches the user's linear image-to-video workflow and minimizes unnecessary workflow machinery.

A ComfyUI-compiler-plus-Radiance-executor alternative was also considered, but it retains ComfyUI infrastructure contrary to the chosen direction.

## Decided design

### User interface

Keep the existing VLO layout and generation panel appearance. Replace the embedded ComfyUI editor area with a native Radiance settings panel containing image and video generation forms. The panel is populated from the selected model's capabilities, with essential controls visible and advanced controls collapsed by default.

### Backend and API adapter

Introduce a Radiance provider behind VLO's existing generation and delivery seams. The adapter is responsible for:

- Discovering models and capabilities through `/v1/models`.
- Building image requests for `/v1/images/generations` and `/v1/images/edits`.
- Building video requests for `/v1/videos`, including multipart `ref_image_N` media for `ref2va`.
- Polling `GET /v1/videos/{id}`, downloading `/v1/videos/{id}/content`, and supporting `DELETE` cancellation.
- Translating Radiance responses, progress, errors, and image SSE events into VLO's normalized delivery messages.
- Reusing existing media preparation and asset-import postprocessors.

### Settings behavior

Expose model, prompt, media references, size/aspect, seed, steps, guidance, LoRAs, output options, duration, sampler/schedule controls, keyframes, reference media, song guide, and latent upscaling when supported. Less common controls belong under **Advanced**. Unchanged fields are omitted from requests.

### Lifecycle and compatibility

Generated assets remain compatible with VLO's asset library and timeline. Continuous live video-frame previews may be limited to progress and final output unless Radiance later exposes a streaming-frame API.

Recovery reattaches jobs when possible. VLO persists Radiance job IDs in its delivery manifests, resumes video polling and content downloads after a restart, and marks interrupted image jobs as failed or cancelled. Completed video jobs whose content has not yet been downloaded are downloaded before Radiance TTL expiry when still available.

Legacy ComfyUI video assets are imported as ordinary video assets and do not require regeneration migration. Other legacy asset types are not reused; users start fresh. Regeneration for old ComfyUI assets is explicitly unavailable.

## Validation

Live endpoint checks will use standalone scripts that save request/response metadata, job status, errors, and downloaded media. Scripts must tolerate model loading and swapping and must not rely on an interactive long-lived connection.

## Resolved decisions

- Restart recovery: reattach jobs when possible, resume video polling and downloads, and settle interrupted image jobs as failed or cancelled.
- Legacy assets: import old videos as ordinary videos and do not reuse other legacy asset types.
- Cold-model capabilities: use Radiance's configured `capabilities` or `capabilities-cache` as the primary source. If neither is available, VLO shows an explicit unavailable state rather than inventing controls; the first generation request may load the model, after which capabilities can be refreshed.

## Left to the builder

The implementation plan should choose the concrete provider interface, file layout, state-management changes, error mapping, and test organization after these decisions are approved.
