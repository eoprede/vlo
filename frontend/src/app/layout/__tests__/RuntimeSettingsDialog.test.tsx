// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeSettingsDialog } from "../RuntimeSettingsDialog";
import { subscribeRadianceSettingsChanged } from "../../../features/generation/radiance/settingsEvents";

const SAVED_URL = "http://192.168.1.110:8000";
const NEW_URL = "http://localhost:9000";

function settingsPayload(overrides: Record<string, unknown> = {}) {
  return {
    settings: {
      workflowMode: "default",
      highVramPromptStatus: null,
      radianceBaseUrl: SAVED_URL,
      hasRadianceApiKey: true,
      ...overrides,
    },
    hardware: {
      vram: { totalMb: 49152, source: "nvidia_smi", meetsHighVramThreshold: true },
      highVramThresholdMb: 49152,
    },
    recommendations: { shouldPromptForHighVram: false },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface FetchState {
  patches: Array<Record<string, unknown>>;
  testResult: Record<string, unknown>;
  jobs: Record<string, unknown>;
}

function mockFetch(state: FetchState) {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    if (url.endsWith("/app/settings") && method === "PATCH") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      state.patches.push(body);
      return Promise.resolve(jsonResponse(settingsPayload({ radianceBaseUrl: body.radianceBaseUrl as string | undefined })));
    }
    if (url.endsWith("/app/settings/radiance-test")) {
      return Promise.resolve(jsonResponse(state.testResult));
    }
    if (url.endsWith("/app/settings")) {
      return Promise.resolve(jsonResponse(settingsPayload()));
    }
    if (url.endsWith("/radiance/jobs")) {
      return Promise.resolve(jsonResponse(state.jobs));
    }
    return Promise.resolve(jsonResponse({}));
  });
}

function idleJobs(): Record<string, unknown> {
  return {
    jobs: [],
    active: [],
    pending: [],
    queue: { active_count: 0, pending_count: 0, max_active: 1, max_pending: 8 },
  };
}

function renderDialog(onClose = vi.fn()) {
  render(<RuntimeSettingsDialog open onClose={onClose} />);
  return onClose;
}

describe("RuntimeSettingsDialog Radiance section", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders the saved base URL and empty key field with a Key saved hint", async () => {
    mockFetch({ patches: [], testResult: { ok: true, models: 2 }, jobs: idleJobs() });
    renderDialog();

    const urlField = await screen.findByLabelText("Radiance API base URL");
    expect(urlField).toHaveValue(SAVED_URL);
    const keyField = screen.getByLabelText("API key");
    expect(keyField).toHaveValue("");
    expect(keyField).toHaveAttribute("type", "password");
    expect(screen.getByText("Key saved")).toBeInTheDocument();
  });

  it("shows the model count on a successful Test connection", async () => {
    mockFetch({ patches: [], testResult: { ok: true, models: 3 }, jobs: idleJobs() });
    renderDialog();
    await screen.findByLabelText("Radiance API base URL");

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));

    expect(await screen.findByText(/3 models/)).toBeInTheDocument();
  });

  it("shows the error on a failed Test connection", async () => {
    mockFetch({ patches: [], testResult: { ok: false, error: "connection refused" }, jobs: idleJobs() });
    renderDialog();
    await screen.findByLabelText("Radiance API base URL");

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));

    expect(await screen.findByText(/connection refused/)).toBeInTheDocument();
  });

  it("disables Save while GET /radiance/jobs reports an active job", async () => {
    mockFetch({
      patches: [],
      testResult: { ok: true, models: 1 },
      jobs: { jobs: [], active: [], pending: [], queue: { active_count: 1, pending_count: 0, max_active: 1, max_pending: 8 } },
    });
    renderDialog();
    await screen.findByLabelText("Radiance API base URL");

    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeDisabled());
  });

  it("saving posts only edited fields, omits a blank key, and notifies subscribers", async () => {
    const state: FetchState = { patches: [], testResult: { ok: true, models: 1 }, jobs: idleJobs() };
    mockFetch(state);
    const listener = vi.fn();
    const unsubscribe = subscribeRadianceSettingsChanged(listener);
    const onClose = renderDialog();
    const urlField = await screen.findByLabelText("Radiance API base URL");
    fireEvent.change(urlField, { target: { value: NEW_URL } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(state.patches).toHaveLength(1));
    expect(state.patches[0]).toEqual({ radianceBaseUrl: NEW_URL });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
    unsubscribe();
  });

  it("Remove key sends radianceApiKey null on save", async () => {
    const state: FetchState = { patches: [], testResult: { ok: true, models: 1 }, jobs: idleJobs() };
    mockFetch(state);
    renderDialog();
    await screen.findByLabelText("Radiance API base URL");

    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(state.patches).toHaveLength(1));
    expect(state.patches[0]).toEqual({ radianceApiKey: null });
  });

  it("includes a typed API key on save", async () => {
    const state: FetchState = { patches: [], testResult: { ok: true, models: 1 }, jobs: idleJobs() };
    mockFetch(state);
    renderDialog();
    await screen.findByLabelText("Radiance API base URL");

    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "secret-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(state.patches).toHaveLength(1));
    expect(state.patches[0]).toEqual({ radianceApiKey: "secret-key" });
  });

  it("disables Save for a non-http(s) URL", async () => {
    mockFetch({ patches: [], testResult: { ok: true, models: 1 }, jobs: idleJobs() });
    renderDialog();
    const urlField = await screen.findByLabelText("Radiance API base URL");

    fireEvent.change(urlField, { target: { value: "ftp://example.test" } });

    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByText(/http\(s\)/i)).toBeInTheDocument();
  });
});