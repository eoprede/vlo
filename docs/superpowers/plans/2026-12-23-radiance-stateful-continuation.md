# Radiance Stateful Continuation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A completed MiniMax H3 video job can be continued by a new request from its latent tail (video + audio), with a new prompt/seed/length per shot, via an `extends` drop slot in VLO.

**Architecture:** Radiance retains the last 3-chunk latent tail of each completed job in the driver, keyed by job id. A request naming `continuation_id` treats window 0 as a continuation window (stored tail as frame-0 keyframe, decode-start offset of `overlap_chunks`, final-step raised-cosine blend), then uses the existing internal rolling windows for any remaining length. VLO surfaces `continuation_id`/`overlap_chunks` from capability flags and adds an extends slot that only accepts assets carrying a retained Radiance job id.

**Tech Stack:** Radiance C++20/HIP (host `ubuntu@192.168.1.110`, `~/radiance`, `build/bin/radiance`, `radiance.service` on :8000, 2× gfx1201 TP2); VLO Python/FastAPI + React/TypeScript (this Windows repo).

**Spec:** `docs/superpowers/specs/2026-12-23-radiance-stateful-continuation-design.md`

## Global Constraints

- H3 grid: `17n + 5` frames / `5n + 2` latent steps per `n` chunks; overlap `m` chunks = `17m + 5` frames / `5m + 2` latent steps. 25 s = exactly 35 chunks.
- Overlap: integer 1–3 chunks, default 2; capture always at max 3 (`kContMaxOvChunks`), slice to requested value on use.
- Continuation requires same model and canvas (width/height) as source job; `first_frame` and `latent_upscale` are rejected with `continuation_id`; `last_frame`, references, `guide_audio` allowed.
- `seconds` on a continuation request = new frames delivered only (overlap generated, not emitted).
- State lifetime: server job retention, `video_ttl_s = 3600`, `max_videos = 32`. Expired/evicted source = named error, never silent `t2va` fallback.
- Radiance work happens on the host via SSH on branch `feature/stateful-continuation` (from `fdf733d`, Radiance 2.13.0); VLO work happens in this repo on branch `radiance-port`.
- Do not restart `radiance.service` until a task explicitly says so; a restart drops all retained tails.

## Review Focus

- Window 0 with continuation decodes `advance` chunks starting at local chunk `ov`, not from 0 — otherwise `ov` duplicate chunks (39 frames at default). Pinned by Task 2 tests + Task 5 live frame-count check.
- Audio tail length is `n_audio - audio_latents_of(emit * frames_per_chunk)`, not a fixed `5m + 2`; `plan_refs` must use the source's last-window geometry. Pinned by Task 2 test.
- `plan_windows` first-window advance cap is `max_chunks - ov`; internal windows keep the fixed `long_overlap_chunks` (2). Pinned by Task 2 test.
- `first_frame` is media, not a parameter, in VLO `requests.py` — the rejection must inspect `media_items`. Pinned by Task 7 test.
- Expired `continuation_id` after restart/eviction must error by name, not regenerate from noise. Pinned by Task 4 + Task 5 live checks.

---

### Task 1: Radiance — request/ABI plumbing for continuation state

**Files:**
- Modify: `core/gen/video.h` (`VideoRequest`), `core/gen/video_driver.h` (`Job`, `Window`), `abi/rad_runtime.h` (`RadVideoGenCont`), `abi/rad_builder.h` (`RadVideoGenDecl`), `abi/rad_abi_layout_rows.h`
- Modify: `arch/minimaxh3/minimaxh3.cpp` (declare new buffers/ops)
- Test: `tests/abi_layout_test.cpp`

**Interfaces:**
- Produces: `VideoRequest::job_key` (uint64_t), `VideoRequest::continuation_id` (uint64_t, 0 = none), `VideoRequest::overlap_chunks` (int32_t, 0 = default 2).
- Produces: `RadVideoGenCont::cont_from_store` (int32_t), `cont_capture_v` / `cont_capture_a` (int32_t rows), `cont_store_v` / `cont_store_a` (const void* host-staged tail, or 0).
- Produces: `RadVideoGenDecl::cont_v_out`, `cont_a_out` (device readback buffers, `[max_lanes * contMaxV, kPatchVals]` f32 and `[max_lanes * contMaxA, kAudioC]` f32) and `cont_v_in`, `cont_a_in` (same shapes, host→device upload before step 0).
- Produces: `Job::decode_start` (int32_t chunks, 0 except continuation window 0), `Job::tail_v` / `Job::tail_a` (host f32 rows captured after the final step), `Job::cont_ov` (int32_t, window-0 overlap, 0 = no continuation).

- [ ] **Step 1: Write the failing test** — in `tests/abi_layout_test.cpp`, assert the new `RadVideoGenCont` fields are appended after `cont_weights` and `RadVideoGenDecl` has the four new buffers; run `ctest --preset fast -R abi_layout` on the host and confirm failure.

- [ ] **Step 2: Implement** — append fields to `RadVideoGenCont` and `RadVideoGenDecl` (append-only, ABI additive), add matching rows to `rad_abi_layout_rows.h`, add the three `VideoRequest` fields and `Job` fields above. In `minimaxh3.cpp` declare `cont_v_out`/`cont_a_out`/`cont_v_in`/`cont_a_in` with the same shapes as `b_cont_vc`/`b_cont_a` (`RAD_BUF_PERSIST`), and two load ops: `op_cont_loadv` (`b_cont_v_in` → `b_cont_vc`, cast) and `op_cont_loada` (`b_cont_a_in` → `b_cont_a`, cast), mirroring `op_cont_cpvc`/`op_cont_cpa`.

- [ ] **Step 3: Run** `ctest --preset fast -R abi_layout` on the host. Expected: PASS. Commit on the host branch.

### Task 2: Radiance — window planning, refs, decode offset, audio trim

**Files:**
- Modify: `core/gen/video_driver.cpp` (`plan_windows`, `shape_job`, `shape_window`, `plan_refs`, `build_step`, `build_chunk`, `finish_pass_locked`, `advance_window_locked`)
- Test: `tests/video_gen_test.cpp` (add a `plan_windows` harness case if the file already constructs a `VideoDriver`; otherwise put window-shape assertions in `tests/videos_test.cpp` and keep the decode-offset logic covered by Task 5 live checks)

**Interfaces:**
- Consumes: Task 1 fields.
- Produces: `Window::decode_start` semantics via `Job::decode_start`; `plan_windows(..., cont_ov)` first window `{start_chunk: 0, n_chunks: ov + advance, overlap_chunks: ov, emit_chunks: advance}` with `decode_start = ov` and advance cap `max_chunks - ov`; `plan_refs` adds the continuation keyframe for window 0 when `j.cont_ov > 0`, using `ov_lat = 5*ov + 2` and audio count from the stored source's last-window geometry.

- [ ] **Step 1: Write the failing tests** — assert: (a) continuation request of 10 new chunks, `ov=2` → one window `n_chunks=12, overlap_chunks=2, emit_chunks=10, decode_start=2`; (b) continuation request of 30 new chunks → first window advance ≤ 18, later windows use internal overlap 2; (c) `plan_refs` window-0 continuation keyframe has `ov_lat=12` for `ov=2` and the audio count from the source last window; (d) without continuation, windows are unchanged from current behaviour.

- [ ] **Step 2: Implement** — thread `cont_ov` through `shape_job`/`plan_windows`; set `Job::decode_start` in `shape_window` for window 0 only; make `build_chunk`/`pick_pass_locked` decode while `j.chunk < j.emit_chunks` starting from `decode_start` (initialise `j.chunk = decode_start` in `shape_window`/`advance_window_locked`, and use it for the `CHUNK_LAST` boundary check); trim the single-window `ADECODE` path to emit only new audio when `decode_start > 0` (mirror the multi-window trim at `emit_chunks * frames_per_chunk`); replace `win > 0` gates for `cont_has_cond`, final-step blend staging, and `need_cont_copy` with `j.win > 0 || j.decode_start > 0`; set `upscaling = r.upscale > 1.0 && win_idx == 0 && j.cont_ov == 0` in `shape_window`.

- [ ] **Step 3: Run** the new tests plus `ctest --preset fast` on the host. Expected: PASS. Commit.

### Task 3: Radiance — arch capture and load-from-store

**Files:**
- Modify: `arch/minimaxh3/minimaxh3.cpp` (step function, final-step blend, `rad_arch_video_positions` untouched)

**Interfaces:**
- Consumes: Task 1 decl buffers/ops and `RadVideoGenCont` fields; Task 2's `cont_has_cond`/blend gating.

- [ ] **Step 1: Implement capture** — on the final step of the last window, copy the tail from `b_vstate`/`b_astate` into `b_cont_vc`/`b_cont_a` via `op_cont_cpvc`/`op_cont_cpa` with `cont_capture_v`/`cont_capture_a` row counts, then read back into `cont_v_out`/`cont_a_out`; `build_step` attaches the readback on that pass and `finish_pass_locked` stores it in `Job::tail_v`/`tail_a`.

- [ ] **Step 2: Implement load-from-store** — at step 0 of a continuation window 0 with `cont_from_store`, load the stored tail from `cont_v_in`/`cont_a_in` into `b_cont_vc`/`b_cont_a` via `op_cont_loadv`/`op_cont_loada`, then run the existing `op_cont_cpv` + `op_cont_augv` path. The driver uploads `Job::tail_v`/`tail_a` into `cont_v_in`/`cont_a_in` before step 0 (new `build_step` staging, guarded by `cont_from_store`).

- [ ] **Step 3: Verify** — `cmake --build build -j16` on the host, `ctest --preset fast`. Expected: build clean, tests PASS. Commit. (No service restart yet.)

### Task 4: Radiance — server API, validation, caps, eviction

**Files:**
- Modify: `core/server/videos.cpp` (`handle_video_create`, `video_caps`, `video_json`, job sweep), `core/server/iface.h` if the caps gate needs it
- Test: `tests/videos_test.cpp`

**Interfaces:**
- Produces: `POST /v1/videos` accepts `continuation_id` (string, the HTTP job id) and `overlap_chunks` (integer 1–3, default 2); caps gain `video_continuation: true` and `video_continuation_max_overlap_chunks: 3` when `max_long_chunks > max_chunks`; completed jobs report `continuation_available` and echo `continuation_id`/`overlap_chunks`.

- [ ] **Step 1: Write the failing tests** — unknown id → error naming `continuation_id`; size mismatch → error; `first_frame` + `continuation_id` → error; `latent_upscale` + `continuation_id` → error; `overlap_chunks` 0/4 → error; caps contain the two new flags.

- [ ] **Step 2: Implement** — parse both fields in `handle_video_create` (JSON and multipart form, as today), resolve `continuation_id` against the driver tail store (server keeps the HTTP-id → driver `job_key` mapping on `VideoJob`), validate model/size/overlap/conflicts before submit, pass `job_key`/`continuation_id`/`overlap_chunks` into `VideoRequest`, emit the new caps and `video_json` fields, and drop tails in the existing job sweep (`video_ttl_s`/`max_videos`) alongside the MP4.

- [ ] **Step 3: Run** `ctest --preset fast -R videos` on the host. Expected: PASS. Commit.

### Task 5: Radiance — build, restart, live smoke

**Files:** none (host only)

- [ ] **Step 1:** `cmake --build build -j16 && ctest --preset fast` on the host. Expected: clean build, all fast tests pass.
- [ ] **Step 2:** `sudo systemctl restart radiance`, wait for `systemctl is-active`, confirm `/v1/models` lists `minimax-h3-ref2va` with `video_continuation: true`.
- [ ] **Step 3:** Live smoke (small canvas, e.g. `640x384`, 7 chunks, 8 steps if the model accepts it): generate shot 1; generate shot 2 with `continuation_id` + `overlap_chunks: 2`, different prompt. Assert: shot 2's reported frame count equals its requested new chunks only (no 39 extra frames), `continuation_available: true` on shot 1, and a second continuation from shot 2 works (chain of 3). Download both MP4s and eyeball the cut for motion/audio continuity.
- [ ] **Step 4:** Push branch `feature/stateful-continuation` to Codeberg. Report commit hash back for VLO integration.

### Task 6: VLO — capabilities: long maximum and continuation parameters

**Files:**
- Modify: `backend/services/radiance/capabilities.py` (`_fallback_parameters`)
- Test: `backend/tests/test_radiance_capabilities.py`

- [ ] **Step 1: Write the failing tests** — manifest with `video_max_frames: 345`, `video_max_long_frames: 1450`, `video_continuation: true`, `video_continuation_max_overlap_chunks: 3` → `seconds` maximum is `1450/24`, and parameters include `continuation_id` (string, nullable) and `overlap_chunks` (integer 1–3, default 2, advanced). Without `video_continuation`, neither parameter appears.

- [ ] **Step 2: Implement** — in the video section, use `video_max_long_frames` when present and greater than `video_max_frames`; add the two parameters under the `video_continuation` flag (use `video_continuation_max_overlap_chunks` when present, else 3).

- [ ] **Step 3: Run** `backend/.venv/bin/python -m pytest backend/tests/test_radiance_capabilities.py -q` from the repo root. Expected: PASS. Commit.

### Task 7: VLO — request validation and job-id reuse

**Files:**
- Modify: `backend/services/radiance/requests.py`, `backend/services/radiance/provider.py` if needed
- Test: `backend/tests/test_radiance_client.py`

- [ ] **Step 1: Write the failing tests** — `build_video_request` passes `continuation_id`/`overlap_chunks` through; rejects `first_frame` keyframe + `continuation_id`; rejects `continuation_id` on an image request.

- [ ] **Step 2: Implement** — in `_build_payload`, when `operation == "video"` and `continuation_id` is supplied, raise if any media item is a `first` keyframe; when `operation != "video"`, raise if `continuation_id` is supplied. Confirm the delivery manifest already carries `job_id` (it does — `jobs.py`/`provider.py`); no alias needed.

- [ ] **Step 3: Run** `backend/.venv/bin/python -m pytest backend/tests/test_radiance_client.py -q`. Expected: PASS. Commit.

### Task 8: VLO — extends drop slot in the frontend

**Files:**
- Modify: `frontend/src/features/generation/components/RadianceMediaSlots.tsx` (or a new `ExtendsSlot` component if the slot needs its own state), `frontend/src/features/generation/components/RadianceGenerationPanel.tsx`, `frontend/src/features/generation/radiance/types.ts`, `frontend/src/features/generation/radiance/submission.ts` / `session.ts` as needed
- Test: `frontend/src/features/generation/components/__tests__/RadianceGenerationPanel.test.tsx`

- [ ] **Step 1: Write the failing tests** — dropping a video asset that carries a Radiance job id sets `continuation_id` (and `overlap_chunks: 2`, seed = previous + 1); dropping a file-imported video (no job id) shows "no latent retained" and sets nothing; clearing the slot removes `continuation_id`.

- [ ] **Step 2: Implement** — single extends drop slot beside the reference slots, using the existing dnd-kit droppable pattern; record the Radiance `job_id` on the imported asset when a video generation completes (in `radianceOutputImport.ts` / generation session); submit `continuation_id`/`overlap_chunks` through the existing parameter path.

- [ ] **Step 3: Run** `npm run test` (frontend). Expected: PASS. Commit.

### Task 9: Integration — `.gitattributes`, full suites, manual two-shot check

**Files:**
- Modify: `.gitattributes`

- [ ] **Step 1:** Add adapter entries for `backend/services/radiance/{capabilities,requests,provider}.py`; run `npm run check:extension-surface` and review the reported categories.
- [ ] **Step 2:** Run `npm run test:backend` and `npm run test` from the repo root. Expected: all pass.
- [ ] **Step 3:** Manual: in VLO, generate a 25 s H3 shot, drop it in the extends slot, generate a second shot "fire alarm starts immediately" — verify no duplicated frames at the cut, audio continues, and the total timeline length is the sum of the two shots.
- [ ] **Step 4:** Commit; open the Radiance PR from `feature/stateful-continuation` and note the VLO commit in its description (and vice versa).