import { useEffect, useRef, useState } from "react";
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Slider,
  Typography,
} from "@mui/material";
import { mediaSecondsToTick, tickToMediaSeconds } from "../../../core/time";
import type { Asset } from "../../../types/Asset";
import { extractAssetFrameFile } from "../../userAssets/services/AssetExtractionService";

export interface FramePickerDialogProps {
  open: boolean;
  asset: Asset;
  onClose: () => void;
  onCapture: (file: File) => void | Promise<void>;
  /** Injectable for tests; defaults to the asset-frame extraction path. */
  captureFrame?: (asset: Asset, tick: number) => Promise<File>;
  /** Slider ceiling; defaults to the asset duration, else one second. */
  durationTicks?: number;
}

const FALLBACK_DURATION_TICKS = 96_000;

export function FramePickerDialog({
  open,
  asset,
  onClose,
  onCapture,
  captureFrame,
  durationTicks,
}: FramePickerDialogProps) {
  const maxTick =
    durationTicks ??
    (typeof asset.duration === "number" && Number.isFinite(asset.duration) && asset.duration > 0
      ? mediaSecondsToTick(asset.duration)
      : FALLBACK_DURATION_TICKS);
  const [tick, setTick] = useState(0);
  const [isCapturing, setIsCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setTick(0);
      setError(null);
    }
  }, [open, asset.id]);

  function seekTo(nextTick: number): void {
    const video = videoRef.current;
    if (video) video.currentTime = tickToMediaSeconds(nextTick);
  }

  async function handleCapture(): Promise<void> {
    setIsCapturing(true);
    setError(null);
    try {
      const file = captureFrame
        ? await captureFrame(asset, tick)
        : await extractAssetFrameFile(
            { sourceUrl: asset.src, sourceFilename: asset.name },
            tick,
          );
      await onCapture(file);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Frame capture failed");
    } finally {
      setIsCapturing(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Capture frame from {asset.name}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: "flex", flexDirection: "column", gap: 1.5, pt: 1 }}>
          <video
            ref={videoRef}
            data-testid="frame-picker-video"
            src={asset.src}
            controls
            muted
            preload="metadata"
            style={{ width: "100%", maxHeight: 320, backgroundColor: "#000" }}
          />
          <Slider
            aria-label="Frame position"
            value={tick}
            min={0}
            max={Math.max(1, maxTick)}
            step={1}
            onChange={(_, value) => {
              const nextTick = Array.isArray(value) ? value[0] : value;
              setTick(nextTick);
              seekTo(nextTick);
            }}
          />
          <Typography variant="caption" color="text.secondary">
            Tick {tick} of {Math.max(1, maxTick)}
          </Typography>
          {error ? (
            <Typography role="alert" variant="caption" color="error">
              {error}
            </Typography>
          ) : null}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={isCapturing}>
          Cancel
        </Button>
        <Button variant="contained" onClick={() => void handleCapture()} disabled={isCapturing}>
          {isCapturing ? "Capturing…" : "Capture"}
        </Button>
      </DialogActions>
    </Dialog>
  );
}