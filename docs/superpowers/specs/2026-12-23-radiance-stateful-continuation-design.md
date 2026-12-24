# Radiance Stateful Continuation — Design

## Intent

Let VLO generate a sequence of shots on MiniMax H3 where each shot continues
the previous one from its latent tail — not from a decoded last frame — with a
new prompt, seed and length per shot. This is the flexibility Continuity's
timeline seams give, adapted to Radiance's existing rolling-window machinery.

## Why

Radiance already carries latent continuity *within* one `POST /v1/videos`
request longer than 20 chunks (345 frames): `VideoDriver::plan_windows`
splits it into overlapping windows, the previous window's clean tail latents
(video and audio) are copied from `b_vstate`/`b_astate` into continuation
buffers, noise-augmented, fed as a frame-0 keyframe, and raised-cosine
crossfaded on the final step. But:

- one request = one prompt and one step count (the noise seed advances
  per window via `stage_seed`), so no per-shot direction (e.g. "fire
  alarm at 25 s" is a soft cue, not a clock, and the window containing
  25 s has no absolute time marker);
- positions are window-local (`positions()` takes only the window's
  `lat_frames`), and window 2+ reuses window 0's prompt rows
  (`cond_tables_only`), so the model sees independent windows, not the whole
  sequence;
- a finished job returns only an MP4. Continuing from it today means
  decode → last frame → VAE encode (`first_frame`, `i2va`).

## Goals

- A completed video job can be continued by a new request with a new prompt,
  seed, steps and length, carrying video **and** audio latents across the
  boundary.
- `seconds` on a continuation request means *new* frames delivered; the
  overlap is generated but not emitted, so VLO appends clips directly with
  no trimming.
- A continuation request may itself be long (>20 chunks of new frames):
  window 0 uses the stored tail, later windows use the existing internal
  rolling-window path.
- Overlap is configurable (1–3 chunks, default 2 = 39 frames / 12 latent
  steps), matching `kContMaxOvChunks = 3` buffer capacity.

## Non-goals (v1)

- Keystone/capstone anchors, levelled seams, context noise, keystone
  attention, masked-prefix seams (Continuity's drift controls). Phase 2.
- Per-window prompt rewriting / global RoPE offset inside one request.
- Exporting latents as files; state lives in Radiance keyed by job id.
- Changing LTX-2.5 / other video models. The mechanism is in the driver,
  but v1 validates against MiniMax H3 only.

## Constraints

- H3 grid: `17n + 5` frames / `5n + 2` latent steps per `n` chunks; overlap
  widths are therefore `17m + 5` frames. 25 s is exactly 35 chunks — a legal
  shot boundary.
- Continuation requires the same model and canvas (width/height) as the
  source job; a latent cannot be resized.
- State lifetime = Radiance job retention (`video_ttl_s` / `max_videos`).
  A continuation request after eviction fails with a named error, it does
  not silently degrade to `t2va`.
- `first_frame` conflicts with continuation (both are window-0 pins);
  `last_frame` is allowed (final window only). References stay allowed on
  every window, as today. `latent_upscale` is rejected entirely on
  continuation requests for now (window 0 must run at full size; see
  below).

## Approaches considered

1. **Expose long only.** Use `video_max_long_frames` in VLO. Zero Radiance
   work, up to ~60 s, but one prompt for the whole piece. Rejected as the
   main path; still worth doing as a one-line VLO fix.
2. **Stateful continuation (chosen).** Radiance retains the last `5m + 2`
   latent steps (video + audio) of a completed job; the next request names
   it via `continuation_id`. Reuses `b_cont_vc`/`b_cont_v`/`b_cont_a`,
   `cont_aug`, and the final-step `cont_blend` crossfade. Smallest change
   that gives per-shot prompts/seeds and event-aligned boundaries.
3. **Explicit latent export/import.** `GET /v1/videos/{id}/latent` +
   `continuation_latent` upload part; VLO owns the chain and survives
   restarts. More flexible, but format versioning, payload size and
   trimming move into VLO. Deferred.
4. **Full Continuity port.** Masked prefix + keystone/capstone + attention
   hooks in the DiT. Biggest drift win, largest sampler/attention change.
   Phase 2/3.

## Design

### Radiance API

New fields on `POST /v1/videos` (JSON or multipart form, as today):

- `continuation_id` (string): id of a completed job on the same model.
- `overlap_chunks` (integer, 1–3, default 2): overlap between the source
  tail and the new request.

Capabilities (`video_caps`): `video_continuation: true` and
`video_continuation_max_overlap_chunks: 3` when the generator supports
rolling-window continuation.

`video_json` for a completed job gains `continuation_available: bool` (tail
retained) and the request echoes `continuation_id` / `overlap_chunks`.

Validation: unknown/expired id → 404/410-style error naming
`continuation_id`; model or size mismatch → error; `overlap_chunks` out of
range → error; `first_frame` + `continuation_id` → error;
`latent_upscale` + `continuation_id` → error.

### Radiance internals

- **Capture.** On the final step of a job's last window, the arch copies
  the tail (capture always at max overlap `m = 3`, sliced to the
  requested `ov` on use; video rows + audio latents) into the existing
  per-lane persistent `b_cont_vc`/`b_cont_a` buffers. There is no current
  host readback for these buffers, so the decl exposes them as new
  readback buffers and the driver reads them back after the final step,
  before decodes and lane reuse, into a driver-side store keyed by job
  id, alongside model id, width/height, fps and last-window geometry.
  Store eviction follows the server job eviction (`video_ttl_s = 3600`,
  `max_videos = 32`).
- **Window 0 as a continuation window.** `plan_windows` (and the
  single-window path in `shape_job`) treats a continuation request's first
  window like a `win > 0` window whose previous window is the stored tail:
  `Window{ start_chunk: 0, n_chunks: ov + advance, overlap_chunks: ov,
  emit_chunks: advance }`. Unlike internal intermediate windows — where
  `emit_chunks` decodes from window-local 0 because the previous window
  generated but did *not* emit its tail — a continuation source already
  emitted its tail, so decoding from local 0 would re-deliver `ov`
  duplicate chunks. Window 0 therefore also carries a decode-start
  offset of `ov`: decoding starts at local chunk `ov` and emits `advance`
  chunks, and the audio decode path trims the first `ov` chunks the same
  way. The first window's advance cap is `max_chunks - ov`.
  `plan_refs` adds the frame-0 continuation keyframe when window 0 has a
  continuation (it currently only does this for `!is_first_win`, and
  returns early when `refs` is empty and `is_first_win`) with
  `ov_lat = 5*ov + 2` and the audio count derived from the source's
  *last-window* geometry (`n_audio - audio_latents_of(emit *
  frames_per_chunk)`), not its total length. New fields on
  `VideoRequest` (`job_key`, `continuation_id`, `overlap_chunks`) and on
  `RadVideoGenCont` (`cont_from_store`) let the driver stage the stored
  tail: the arch loads it into `b_cont_vc`/`b_cont_v`/`b_cont_a` at step 0
  instead of copying from `b_vstate`/`b_astate`, then noise-augments as
  today. All current `win > 0` gates for `cont_has_cond`, the final-step
  blend and `need_cont_copy` become a continuation predicate
  (`win > 0 || win0_continuation`).
- **Final-step blend.** The raised-cosine `cont_blend_v`/`cont_blend_a`
  crossfade already staged for `win > 0` runs for window 0 when it has a
  continuation. Audio decode follows the multi-window path: the overlap
  audio is generated but not emitted.
- **Upscale.** A continuation window runs at full size throughout:
  `shape_window`'s `upscaling = r.upscale > 1.0 && win_idx == 0` gains
  `&& !continuation`, so `split = 0` follows. Same reason as today: its
  small steps could only be conditioned on the previous window's small
  latents, which the refine moves away from the final ones the overlap
  holds.
- Later windows of a long continuation request are unchanged.

### VLO

- `backend/services/radiance/capabilities.py` `_fallback_parameters`:
  when `video_continuation` is set, add `continuation_id` (string,
  nullable) and `overlap_chunks` (integer 1–3, default 2, advanced).
  Also use `video_max_long_frames` for the `seconds` maximum when present
  (approach 1, free lunch).
- `backend/services/radiance/requests.py`: `continuation_id` /
  `overlap_chunks` pass through the generic parameter path once defined
  in the manifest. The `first_frame` rejection must inspect
  `media_items` in `_build_payload` (a keyframe is media, not a
  parameter), and the non-video rejection must use the `operation`
  argument, not `request.operation`.
- `provider.py` / `jobs.py`: reuse the existing `job_id` /
  `radiance_job_id` in the delivery manifest as the continuation handle;
  no separate alias needed.
- Frontend: beside the existing reference/keyframe drop slots, a single
  **extends** drop slot (video only). Dropping a video there sets
  `continuation_id` to the Radiance job that produced it, with
  `overlap_chunks: 2` (editable) and seed pre-filled as previous seed + 1
  (editable). The slot only accepts assets that carry a retained Radiance
  job id (recorded on import from a completed video generation); a
  file-imported video has no latent tail, so the slot refuses it with a
  "no latent retained" note. Completed continuation clips are appended
  to the timeline directly — no frame trimming, since Radiance does not
  emit the overlap (see decode-start offset).
- No changes to the extension SDK surface; this is a native Radiance
  adapter feature. Add `.gitattributes` adapter entries for
  `backend/services/radiance/{capabilities,requests,provider}.py`
  (`jobs.py` is already listed) and run `npm run check:extension-surface`.

## Error handling

- Expired/evicted source → named error surfaced by the panel, not a silent
  `t2va` fallback.
- Model/size mismatch → error at submit, before any step runs.
- Continuation of a failed or still-running job → error.

## Testing

- Radiance: unit tests for `plan_windows` with a continuation first
  window (n/emit/overlap fields), `shape_window` continuation keyframe
  geometry, and a `videos_test` case for `continuation_id` validation
  (unknown id, size mismatch, `first_frame` conflict, `overlap_chunks`
  bounds).
- VLO backend: capability fallback emits the two new parameters and the
  long `seconds` maximum; `build_video_request` passes
  `continuation_id`/`overlap_chunks` through and rejects the
  `first_frame` combination; provider records the job id.
- Frontend: Extend action pre-fills model/size/steps/continuation/seed+1;
  existing generation tests still pass.
- Manual: two-shot H3 render (shot 1: 25 s, shot 2: alarm starts
  immediately) — check motion/audio continuity at the cut and no
  duplicated 39 frames.

## Phasing

1. Radiance continuation API + VLO plumbing (capabilities, request,
   provider, Extend action).
2. Keystone: retain the scene's first latent alongside the tail; graft
   into window 0, restore before decode. Levelled seam as a flag.
3. Masked-prefix seam and per-window prompt rewriting if drift or timing
   measurements demand them.