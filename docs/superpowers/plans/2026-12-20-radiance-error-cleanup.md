# Radiance Error Cleanup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the retained Windows application test suite pass while keeping the fork scoped to Qwen Image, MiniMax, remote Radiance execution, and no ComfyUI/LTX model support.

**Architecture:** Fix the Windows host defects exposed by the existing tests, remove only dedicated LTX coverage, and stabilize platform-sensitive tests without changing the Radiance generation architecture.

**Tech Stack:** Python, FastAPI, pytest; TypeScript, React, Vitest; Windows `cmd.exe` and filesystem behavior.

**Spec:** `docs/superpowers/specs/2026-12-20-radiance-error-cleanup-design.md`

## Global Constraints

- Work only on `radiance-api-port`; preserve the original `main` checkout and its uncommitted files.
- Desired generation path: Qwen Image and MiniMax through remote Radiance; no ComfyUI runtime and no LTX model support.
- Target Windows only; do not add Linux support or remove generic extension-host coverage merely because it is unrelated to Radiance.
- Use the Windows interpreter `backend/.venv/Scripts/python.exe` for backend tests.
- Run focused backend and frontend tests sequentially in the foreground; no background or parallel tests.
- Use at most two simultaneous subagents and one implementation subagent at a time.
- Use test-first changes; existing saved failures may serve as the red check when they reproduce the exact defect.
- Run `npm run check:extension-surface` before handoff.

## Review Focus

- Windows file metadata changes during open/hash must not mark an unchanged extension package invalid; Task 1 covers it through the existing extension manager/runtime tests.
- Windows command rendering must represent the same argv as the executed install plan; Task 2 covers it through capability descriptor/install tests.
- Windows fixture URLs must resolve to real entry modules; Task 3 covers it through extension template build tests.
- FastAPI included routers must preserve extension route ordering and introspection; Task 4 covers it through the backend runtime test.
- Unsupported LTX tests must not remain as a reason for the suite to fail; Task 5 removes the dedicated LTX modules.
- POSIX permission semantics and timer-sensitive tests must not fail on Windows; Tasks 6 and 7 cover them.

---

### Task 1: Windows extension snapshot and artifact integrity

**Files:**
- Modify: `backend/services/extensions/package_digest.py`
- Modify: `backend/services/extensions/backend_artifacts.py`
- Modify: `backend/services/extensions/frontend_artifacts.py`
- Test: `backend/tests/test_extension_manager.py`
- Test: `backend/tests/test_backend_extension_runtime.py`
- Test: `backend/tests/test_extension_capabilities.py`
- Test: `backend/tests/test_extensions_router.py`

**Interfaces:** Preserve `compute_package_digest`, `inspect_package_snapshot`, `BackendArtifactStore._same_file`, and `FrontendArtifactStore._same_file`; change only platform-sensitive metadata comparison.

- [ ] Run the existing failing extension tests to confirm RED, especially `test_package_digest_is_deterministic_and_content_sensitive`, `test_pending_backend_code_is_not_imported`, and `test_inventory_approval_and_immutable_artifact_delivery`.
- [ ] Exclude Windows `st_ctime_ns` from content identity while retaining device, inode, size, mtime, and regular-file checks; use a zero/ignored Windows change timestamp in package snapshots.
- [ ] Run the same focused tests and the extension manager/runtime files; expected: PASS or only failures with a separately documented root cause.
- [ ] Commit the Windows snapshot fix.

### Task 2: Windows capability command rendering

**Files:**
- Modify: `backend/services/ai_models/capabilities/profiles.py`
- Modify: `backend/services/ai_models/capabilities/installs.py`
- Test: `backend/tests/test_capability_descriptors.py`
- Test: `backend/tests/test_capability_installs.py`

**Interfaces:** Preserve `InstallPlan.argv` and `InstallPlan.display`; use `cmd.exe`-correct rendering on Windows and POSIX rendering elsewhere.

- [ ] Confirm the three existing command failures are RED.
- [ ] Allow package version specifiers such as `vlo-fake==1.2.3` to remain unquoted when the target shell permits them.
- [ ] Render `InstallPlan.display` with the platform-correct command-line quoting contract and update the test to assert that contract rather than POSIX `.split()` behavior.
- [ ] Run both focused test files; expected: PASS.
- [ ] Commit the command-rendering fix.

### Task 3: Windows extension fixture entry paths

**Files:**
- Modify all 17 `extension-fixtures/*/vite.config.mjs` files that currently pass `new URL(".", import.meta.url).pathname` to `createExtensionBuildConfig`.
- Test: `backend/tests/test_extension_template.py`

**Interfaces:** Preserve `createExtensionBuildConfig(root)`; pass a filesystem path produced by `fileURLToPath(new URL(".", import.meta.url))`.

- [ ] Confirm the fixture build failures are RED and show unresolved `.../C:/...` entry modules.
- [ ] Replace the URL `.pathname` usage in every affected fixture config with `fileURLToPath`, adding the required `node:url` import.
- [ ] Run `backend/tests/test_extension_template.py`; expected: all applicable fixture builds and lifecycle tests PASS.
- [ ] Commit the fixture path fix.

### Task 4: FastAPI router compatibility and byte-exact fixtures

**Files:**
- Modify: `backend/services/extensions/backend_runtime.py`
- Test: `backend/tests/test_backend_extension_runtime.py`
- Test: `backend/tests/test_extensions_router.py`

**Interfaces:** Preserve `_include_router_before_frontend_fallback(app, router, prefix)` and extension route ordering; support FastAPI 0.168.3 included-router objects without losing effective route paths.

- [ ] Confirm `test_approved_backend_activates_from_staged_digest_with_relative_imports` is RED with `_IncludedRouter` lacking `.path`.
- [ ] Update route inspection/ordering to use effective included routes or an equivalent compatibility path while preserving fallback order and duplicate validation.
- [ ] Change the router fixture's chunk creation to `write_bytes()` so its expected LF bytes are platform-independent.
- [ ] Run both focused test files; expected: PASS.
- [ ] Commit the router compatibility fix.

### Task 5: Remove dedicated LTX coverage

**Files:**
- Delete: `backend/tests/test_ltx25_workflow_models.py`
- Delete: `backend/tests/test_ltx25_enhance_workflows.py`
- Delete: `backend/tests/test_ltx25_inpaint_workflow.py`

**Interfaces:** No production API changes; generic workflow-rule and gating tests remain because they exercise shared UI logic rather than LTX model execution.

- [ ] Remove the three dedicated LTX test modules from the branch.
- [ ] Run backend collection and the remaining workflow-rule/gating tests; expected: no LTX module collection errors and PASS.
- [ ] Commit the LTX scope cleanup.

### Task 6: Windows permission and extension-job timing tests

**Files:**
- Test: `backend/tests/test_runtime_capabilities.py`
- Test: `backend/tests/test_extension_jobs.py`

**Interfaces:** Preserve production permission and job-manager behavior; make the tests' platform assumptions and deadlines explicit.

- [ ] Confirm the POSIX-only permission test and timing-sensitive job test are RED on Windows.
- [ ] Skip the directory-permission semantics test on `os.name == "nt"` with an explicit reason.
- [ ] Replace the extension job test's fixed 200×5 ms polling window with a 5-second monotonic deadline in `_wait_for_terminal`, and wrap manager cleanup in `finally`.
- [ ] Run both focused test files; expected: PASS, with the POSIX test reported as skipped on Windows.
- [ ] Commit the test robustness fix.

### Task 7: Stabilize the frontend encoder test

**Files:**
- Test: `frontend/src/features/renderer/services/__tests__/TextureOutputEncoder.test.ts`

**Interfaces:** No production encoder API or backpressure behavior changes.

- [ ] Confirm `does not hold rendering before the encoder's first packet` is RED at the default 5000 ms timeout; the focused run with a 15000 ms timeout passed, confirming timer overhead rather than a backpressure failure.
- [ ] Replace the test's two real-timer `flushMicrotasks` waits with microtask-based draining; retain the existing assertions and 200-frame coverage.
- [ ] Run the focused test file; expected: all 40 tests PASS at the default timeout. If timer-free draining is insufficient on Windows, use an explicit 15000 ms timeout for this test and document why.
- [ ] Commit the test stabilization.

### Task 8: Final verification and handoff

**Files:**
- Test: all affected backend and frontend suites

- [ ] Run the full backend suite sequentially: `backend/.venv/Scripts/python.exe -m pytest backend -q`.
- [ ] Run the full frontend suite sequentially: `npm run test:run --prefix frontend`.
- [ ] Run `npm run check:extension-surface` and review every reported category.
- [ ] Run the frontend production build if any production TypeScript or fixture source changed.
- [ ] Record exact remaining failures, if any, and complete the branch-finish review; do not claim success without the command output.
