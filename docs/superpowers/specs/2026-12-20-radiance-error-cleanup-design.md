# Radiance Error Cleanup Design

Status: Approved
Branch: `radiance-api-port`
Date: 2026-12-20

## Intent and why

Clean up the full test suites without expanding the personal fork beyond its desired workflow: Qwen Image generation/editing and MiniMax-H3 video generation through remote Radiance execution, with no ComfyUI runtime and no LTX model support on Windows.

## Goals and non-goals

- Fix failures that affect the retained Windows application, including the extension host that remains mounted in the real app.
- Remove LTX-specific workflow coverage rather than maintaining LTX model support.
- Preserve the Radiance adapter, generation UI, asset/timeline flow, and existing extension-host contract.
- Do not change unrelated passing tests or expand into Linux support, ComfyUI restoration, or new model support.

## Approaches

1. **Targeted cleanup (approved):** fix applicable Windows/runtime defects and remove only unsupported LTX coverage. This retains useful extension-host coverage.
2. **Generation-only purge:** remove extension template/router suites too. This was not selected because the extension host is part of the application and its contract requires lifecycle coverage.

## Decided design

- Treat the saved branch run's 54 backend failures and one frontend failure as a classification problem, not as 55 Radiance regressions. No `test_radiance*` failure appears in that run.
- Fix Windows `st_ctime_ns` handling in extension package snapshots and staged artifact validation.
- Fix Windows command-line rendering for capability install plans and remediation commands.
- Fix fixture Vite configuration to use `fileURLToPath` on Windows.
- Fix Windows-specific test fixtures and POSIX-only permission-test handling.
- Address the FastAPI included-router compatibility failure and the timing-sensitive extension job test after focused reproduction.
- Remove `backend/tests/test_ltx25_workflow_models.py`; review the other LTX-only modules for removal under the approved no-LTX scope.
- Make the `TextureOutputEncoder` test's timer-based synchronization reliable without changing production encoder behavior.
- Run focused tests sequentially, then the full backend and frontend suites and the required extension-surface check.

## Left to the builder

Implement the approved cleanup with test-first changes, report any remaining baseline or environmental failures explicitly, and do not claim a green suite unless the final runs pass.
