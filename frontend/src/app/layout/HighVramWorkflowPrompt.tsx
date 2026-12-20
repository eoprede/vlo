import { useEffect, useState } from "react";
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Typography,
} from "@mui/material";
import {
  getRuntimeStatus,
  updateRuntimeSettings,
} from "../../services/runtimeApi";
import type {
  RuntimeStatus,
  RuntimeSettingsPatch,
} from "../../types/RuntimeStatus";

function formatVram(totalMb: number | null | undefined): string {
  if (typeof totalMb !== "number") return "48 GB or more";
  return `${Math.round(totalMb / 1024)} GB`;
}

export function HighVramWorkflowPrompt() {
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [dismissedThisSession, setDismissedThisSession] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void getRuntimeStatus()
      .then((status) => {
        if (active) setRuntimeStatus(status);
      })
      .catch(() => {
        // The prompt remains closed when runtime status is unavailable.
      });
    return () => {
      active = false;
    };
  }, []);

  const shouldPrompt =
    runtimeStatus?.recommendations?.shouldPromptForHighVram === true &&
    !dismissedThisSession;

  const saveChoice = async (patch: RuntimeSettingsPatch) => {
    setBusy(true);
    setError(null);
    try {
      await updateRuntimeSettings(patch);
      setRuntimeStatus(await getRuntimeStatus());
      setDismissedThisSession(true);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to save high VRAM choice",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={shouldPrompt} onClose={() => void saveChoice({ highVramPromptStatus: "declined" })}>
      <DialogTitle>Use High VRAM Workflows?</DialogTitle>
      <DialogContent>
        {error ? (
          <Alert severity="error" sx={{ mb: 2 }}>
            {error}
          </Alert>
        ) : null}
        <Typography variant="body2">
          This machine reports {formatVram(runtimeStatus?.hardware?.vram.totalMb)}
          {" "}of VRAM. High VRAM workflows use larger precision models where
          available.
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button
          onClick={() => void saveChoice({ highVramPromptStatus: "declined" })}
          disabled={busy}
        >
          Not now
        </Button>
        <Button
          variant="contained"
          onClick={() =>
            void saveChoice({
              workflowMode: "high_vram",
              highVramPromptStatus: "accepted",
            })
          }
          disabled={busy}
        >
          Use High VRAM
        </Button>
      </DialogActions>
    </Dialog>
  );
}
