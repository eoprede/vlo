import { useEffect, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  InputLabel,
  MenuItem,
  Select,
  Tab,
  Tabs,
  TextField,
  Typography,
} from "@mui/material";
import { RuntimeDiagnosticsPanel } from "../../features/runtimeCapabilities";
import type {
  RuntimeSettingsPatch,
  RuntimeSettingsPayload,
  WorkflowMode,
} from "../../types/RuntimeStatus";
import {
  getRuntimeSettings,
  testRadianceConnection,
  updateRuntimeSettings,
} from "../../services/runtimeApi";
import { getRadianceJobs } from "../../features/generation/services/radianceBackendApi";
import { notifyRadianceSettingsChanged } from "../../features/generation/radiance/settingsEvents";

interface RuntimeSettingsDialogProps {
  open: boolean;
  onClose: () => void;
}

function formatVram(totalMb: number | null): string {
  if (totalMb === null) return "Unknown";
  return `${Math.round(totalMb / 1024)} GB`;
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function countValue(source: Record<string, unknown> | undefined, key: string): number {
  const value = source?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isRadianceBusy(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  const queue = record.queue && typeof record.queue === "object" && !Array.isArray(record.queue)
    ? (record.queue as Record<string, unknown>)
    : undefined;
  if (countValue(queue, "active_count") > 0 || countValue(queue, "pending_count") > 0) return true;
  if (countValue(record, "active_count") > 0 || countValue(record, "pending_count") > 0) return true;
  for (const key of ["active", "pending", "active_jobs", "pending_jobs"] as const) {
    if (Array.isArray(record[key]) && record[key].length > 0) return true;
    if (queue && Array.isArray(queue[key]) && queue[key].length > 0) return true;
  }
  return false;
}

export function RuntimeSettingsDialog({
  open,
  onClose,
}: RuntimeSettingsDialogProps) {
  const [payload, setPayload] = useState<RuntimeSettingsPayload | null>(null);
  const [workflowMode, setWorkflowMode] = useState<WorkflowMode>("default");
  const [radianceBaseUrl, setRadianceBaseUrl] = useState("");
  const [hasRadianceApiKey, setHasRadianceApiKey] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [radianceBusy, setRadianceBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; models?: number; error?: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<"settings" | "diagnostics">("settings");

  useEffect(() => {
    if (!open) return;

    const controller = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true);
    setError(null);
    setTestResult(null);
    setApiKeyInput("");
    setClearApiKey(false);

    void getRuntimeSettings({ signal: controller.signal })
      .then((nextPayload) => {
        setPayload(nextPayload);
        setWorkflowMode(nextPayload.settings.workflowMode);
        setRadianceBaseUrl(nextPayload.settings.radianceBaseUrl ?? "");
        setHasRadianceApiKey(nextPayload.settings.hasRadianceApiKey === true);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(
          err instanceof Error ? err.message : "Failed to load runtime settings",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    // The busy guard mirrors the backend 409: only queue state disables Save.
    void getRadianceJobs({ signal: controller.signal })
      .then((jobsPayload) => {
        if (!controller.signal.aborted) setRadianceBusy(isRadianceBusy(jobsPayload));
      })
      .catch(() => {
        if (!controller.signal.aborted) setRadianceBusy(false);
      });

    return () => controller.abort();
  }, [open]);

  const baseUrlValid = isHttpUrl(radianceBaseUrl.trim());
  const radianceChanged =
    payload !== null &&
    (radianceBaseUrl.trim() !== (payload.settings.radianceBaseUrl ?? "") ||
      clearApiKey ||
      apiKeyInput.trim().length > 0);

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await testRadianceConnection({
        baseUrl: radianceBaseUrl.trim(),
        apiKey: apiKeyInput.trim().length > 0 ? apiKeyInput : clearApiKey ? null : undefined,
      });
      setTestResult(result);
    } catch (err) {
      setTestResult({
        ok: false,
        error: err instanceof Error ? err.message : "Connection test failed",
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      // Post only edited fields: an untouched workflow mode or blank key
      // must not overwrite what the backend already holds.
      const patch: RuntimeSettingsPatch = {};
      if (payload && workflowMode !== payload.settings.workflowMode) {
        patch.workflowMode = workflowMode;
      }
      if (payload && radianceBaseUrl.trim() !== (payload.settings.radianceBaseUrl ?? "")) {
        patch.radianceBaseUrl = radianceBaseUrl.trim();
      }
      if (clearApiKey) {
        patch.radianceApiKey = null;
      } else if (apiKeyInput.trim().length > 0) {
        patch.radianceApiKey = apiKeyInput;
      }
      await updateRuntimeSettings(patch);
      if (radianceChanged) notifyRadianceSettingsChanged();
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to save runtime settings",
      );
    } finally {
      setSaving(false);
    }
  };

  const vram = payload?.hardware.vram ?? null;

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>Runtime &amp; Diagnostics</DialogTitle>
      <Tabs
        value={view}
        onChange={(_event, next: "settings" | "diagnostics") => setView(next)}
        sx={{ px: 3, borderBottom: 1, borderColor: "divider" }}
      >
        <Tab value="settings" label="Settings" sx={{ textTransform: "none" }} />
        <Tab
          value="diagnostics"
          label="Diagnostics"
          sx={{ textTransform: "none" }}
        />
      </Tabs>
      <DialogContent>
        {view === "diagnostics" ? <RuntimeDiagnosticsPanel /> : null}
        <Box
          sx={{
            display: view === "settings" ? "flex" : "none",
            flexDirection: "column",
            gap: 2,
            pt: 1,
          }}
        >
          {error ? <Alert severity="error">{error}</Alert> : null}
          <FormControl fullWidth size="small" disabled={loading || saving}>
            <InputLabel id="workflow-mode-label">Workflow mode</InputLabel>
            <Select
              labelId="workflow-mode-label"
              label="Workflow mode"
              value={workflowMode}
              onChange={(event) =>
                setWorkflowMode(event.target.value as WorkflowMode)
              }
            >
              <MenuItem value="default">Default</MenuItem>
              <MenuItem value="high_vram">High VRAM</MenuItem>
            </Select>
          </FormControl>
          <Box>
            <Typography variant="caption" color="text.secondary">
              Detected VRAM
            </Typography>
            <Typography variant="body2">
              {formatVram(vram?.totalMb ?? null)}
              {vram?.source ? ` via ${vram.source}` : ""}
            </Typography>
          </Box>
          <Box sx={{ display: "flex", flexDirection: "column", gap: 1.5 }}>
            <Typography variant="subtitle2">Radiance</Typography>
            <TextField
              fullWidth
              size="small"
              label="Radiance API base URL"
              value={radianceBaseUrl}
              onChange={(event) => {
                setRadianceBaseUrl(event.target.value);
                setTestResult(null);
              }}
              error={radianceBaseUrl.length > 0 && !baseUrlValid}
              helperText={
                radianceBaseUrl.length > 0 && !baseUrlValid
                  ? "Enter an http(s) URL"
                  : undefined
              }
              disabled={loading || saving}
            />
            <Box sx={{ display: "flex", gap: 1, alignItems: "flex-start" }}>
              <TextField
                fullWidth
                size="small"
                type="password"
                label="API key"
                value={apiKeyInput}
                onChange={(event) => {
                  setApiKeyInput(event.target.value);
                  if (event.target.value.length > 0) setClearApiKey(false);
                }}
                disabled={loading || saving}
              />
              {hasRadianceApiKey && !clearApiKey ? (
                <Button size="small" onClick={() => { setApiKeyInput(""); setClearApiKey(true); }} disabled={loading || saving}>
                  Remove key
                </Button>
              ) : null}
            </Box>
            {hasRadianceApiKey && !clearApiKey && apiKeyInput.length === 0 ? (
              <Typography variant="caption" color="text.secondary">
                Key saved
              </Typography>
            ) : null}
            {clearApiKey ? (
              <Typography variant="caption" color="text.secondary">
                Key will be removed on save
              </Typography>
            ) : null}
            <Box sx={{ display: "flex", gap: 1, alignItems: "center", flexWrap: "wrap" }}>
              <Button
                size="small"
                variant="outlined"
                onClick={() => void handleTestConnection()}
                disabled={loading || saving || testing || !baseUrlValid}
              >
                Test connection
              </Button>
              {radianceBusy ? (
                <Typography variant="caption" color="text.secondary">
                  Radiance is busy; wait for the active job to finish before saving.
                </Typography>
              ) : null}
            </Box>
            {testResult ? (
              testResult.ok ? (
                <Alert severity="success">
                  Connection successful — {testResult.models ?? 0} models available
                </Alert>
              ) : (
                <Alert severity="error">{testResult.error ?? "Connection failed"}</Alert>
              )
            ) : null}
          </Box>
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={saving}>
          {view === "settings" ? "Cancel" : "Close"}
        </Button>
        {view === "settings" ? (
          <Button
            variant="contained"
            onClick={() => void handleSave()}
            disabled={loading || saving || radianceBusy || !baseUrlValid}
          >
            Save
          </Button>
        ) : null}
      </DialogActions>
    </Dialog>
  );
}