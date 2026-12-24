import { useId, useState } from "react";
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  IconButton,
  InputLabel,
  MenuItem,
  Popover,
  Select,
  Slider,
  Typography,
} from "@mui/material";
import { styled } from "@mui/material/styles";
import { useDndContext, useDroppable } from "@dnd-kit/core";
import GradientIcon from "@mui/icons-material/Gradient";
import ImageIcon from "@mui/icons-material/Image";
import MovieIcon from "@mui/icons-material/Movie";
import MusicNoteIcon from "@mui/icons-material/MusicNote";
import { mediaSecondsToTick } from "../../../core/time";
import { useAssetStore } from "../../userAssets";
import { extractAssetRangeFile } from "../../userAssets/services/AssetExtractionService";
import { makePreparedAssetId } from "../radiance/mediaPrep";
import { FramePickerDialog } from "./FramePickerDialog";
import { referenceSlotsForOperation } from "../radiance/capabilities";
import type { RadianceReferenceSlot } from "../radiance/capabilities";
import {
  CONTINUATION_DEFAULT_OVERLAP_CHUNKS,
  continuationForAsset,
  hasSeedParameter,
  nextContinuationSeed,
  radianceJobIdForAsset,
  supportsContinuation,
} from "../radiance/continuation";
import type {
  RadianceCapabilityManifest,
  RadianceOperation,
  RadianceReferenceInput,
} from "../radiance/types";
import type { Asset } from "../../../types/Asset";

export interface RadianceMediaSlotsProps {
  manifest: RadianceCapabilityManifest;
  operation: RadianceOperation;
  references: RadianceReferenceInput[];
  onChange: (references: RadianceReferenceInput[]) => void;
  onPreparedFile?: (assetId: string, file: File) => void;
  /** Prepared files by synthetic ID; their MIME type decides the family grid. */
  preparedFiles?: ReadonlyMap<string, File>;
  captureFrame?: (asset: Asset, tick: number) => Promise<File>;
  extractRange?: (asset: Asset, startTicks: number, endTicks: number) => Promise<File>;
  /** Current parameters, used to show the extends slot's occupied state. */
  parameters?: Record<string, unknown>;
  onSetParameter?: (name: string, value: unknown) => void;
  onClearParameter?: (name: string) => void;
}

const SlotGrid = styled(Box, {
  shouldForwardProp: (prop) => prop !== "isOver",
})<{ isOver?: boolean }>(({ theme, isOver }) => ({
  display: "flex",
  flexWrap: "wrap",
  gap: theme.spacing(1),
  alignItems: "flex-start",
  padding: theme.spacing(1),
  borderRadius: theme.shape.borderRadius,
  border: `1px dashed ${isOver ? theme.palette.primary.main : theme.palette.divider}`,
  backgroundColor: isOver ? theme.palette.action.hover : "transparent",
  minHeight: 48,
}));

const MediaTile = styled(Box)(({ theme }) => ({
  display: "flex",
  flexDirection: "column",
  gap: theme.spacing(0.5),
  width: 168,
  padding: theme.spacing(0.5),
  border: `1px solid ${theme.palette.divider}`,
  borderRadius: theme.shape.borderRadius,
}));

const TilePreview = styled(Box)(({ theme }) => ({
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  height: 64,
  overflow: "hidden",
  borderRadius: theme.shape.borderRadius,
  backgroundColor: "#000",
  color: "#888",
}));

const KIND_LABELS: Record<string, string> = {
  reference: "Reference",
  keyframe: "Keyframes",
  song_guide: "Song guide",
  edit_image: "Edit images",
  mask: "Masks",
};

function slotLabel(slot: RadianceReferenceSlot): string {
  if (slot.kind === "reference") {
    if (slot.family === "video") return "Reference videos";
    if (slot.family === "audio") return "Reference audio";
    return "Reference images";
  }
  return KIND_LABELS[slot.kind] ?? slot.kind;
}

function slotId(slot: RadianceReferenceSlot): string {
  return `radiance-slot-${slot.kind}-${slot.family ?? "any"}`;
}

/** Acceptance rules copied from the deleted ReferenceAssetPicker. */
export function acceptsAssetForSlot(asset: Asset, slot: RadianceReferenceSlot): boolean {
  if (slot.kind === "reference") {
    if (slot.family === "video") return asset.type === "video";
    if (slot.family === "audio") return asset.type === "audio";
    // The image slot also takes videos: a dropped video opens the frame
    // picker and commits a prepared still instead of a plain reference.
    return asset.type === "image" || asset.type === "video";
  }
  if (slot.kind === "song_guide") return asset.type === "audio";
  return asset.type === "image";
}

function assetFamily(asset: Asset | undefined): "image" | "video" | "audio" {
  if (asset?.type === "video") return "video";
  if (asset?.type === "audio") return "audio";
  return "image";
}

/** Image-kind slots take a video by capturing a frame from it. */
function isImageSlot(slot: RadianceReferenceSlot): boolean {
  if (slot.kind === "reference") return slot.family === "image";
  return slot.kind !== "song_guide";
}

/** Family of a prepared file, from its MIME type. */
function preparedFileFamily(file: File | undefined): "image" | "video" | "audio" {
  if (file?.type.startsWith("video/")) return "video";
  if (file?.type.startsWith("audio/")) return "audio";
  return "image";
}

function referenceFamily(
  reference: RadianceReferenceInput,
  assetsById: ReadonlyMap<string, Asset>,
  preparedFiles: ReadonlyMap<string, File> | undefined,
): "image" | "video" | "audio" {
  const asset = assetsById.get(reference.assetId);
  if (asset) return assetFamily(asset);
  // Prepared IDs have no Asset: a trimmed fragment is video/* and a captured
  // frame is image/*, so the file's MIME type keeps each in its own grid.
  // Without preparedFiles (e.g. a standalone render) the old image default
  // still applies.
  return preparedFileFamily(preparedFiles?.get(reference.assetId));
}

/**
 * Family-aware slot membership: a `reference` belongs to the grid for its
 * asset's family (or its prepared file's MIME family), so the same asset may
 * appear once per family and each grid's limit counts only its own family.
 */
function referenceBelongsToSlot(
  reference: RadianceReferenceInput,
  slot: RadianceReferenceSlot,
  assetsById: ReadonlyMap<string, Asset>,
  preparedFiles?: ReadonlyMap<string, File>,
): boolean {
  if (reference.mediaKind !== slot.kind) return false;
  if (slot.kind !== "reference" || slot.family === null) return true;
  return referenceFamily(reference, assetsById, preparedFiles) === slot.family;
}

function slotForReference(
  reference: RadianceReferenceInput,
  slots: readonly RadianceReferenceSlot[],
  assetsById: ReadonlyMap<string, Asset>,
  preparedFiles?: ReadonlyMap<string, File>,
): RadianceReferenceSlot | undefined {
  return slots.find((slot) =>
    referenceBelongsToSlot(reference, slot, assetsById, preparedFiles),
  );
}

async function resolveAssetFile(asset: Asset): Promise<File> {
  if (asset.file) return asset.file;
  const response = await fetch(asset.src);
  if (!response.ok) throw new Error(`Failed to read asset ${asset.id}`);
  const blob = await response.blob();
  return new File([blob], asset.name, {
    type: blob.type || (asset.type === "video" ? "video/mp4" : "image/png"),
  });
}

function previewSource(asset: Asset | undefined): string | null {
  // Same preview source MediaAssetCard uses: thumbnail first, then the
  // asset's own src for images.
  return asset?.thumbnail ?? (asset?.type === "image" ? asset.src : null);
}

interface SlotEntry {
  reference: RadianceReferenceInput;
  index: number;
}

interface MediaSlotTileProps {
  slot: RadianceReferenceSlot;
  entry: SlotEntry;
  position: number;
  entryCount: number;
  asset: Asset | undefined;
  onMove: (entry: SlotEntry, direction: -1 | 1) => void;
  onRemove: (index: number) => void;
  onSetPosition: (index: number, position: "first" | "last") => void;
  onCaptureFrame?: (entry: SlotEntry) => void;
  onTrim?: (entry: SlotEntry) => void;
}

function MediaSlotTile({
  slot,
  entry,
  position,
  entryCount,
  asset,
  onMove,
  onRemove,
  onSetPosition,
  onCaptureFrame,
  onTrim,
}: MediaSlotTileProps) {
  const labelId = useId();
  const name = asset?.name || entry.reference.assetId;
  const preview = previewSource(asset);
  return (
    <MediaTile
      data-testid="radiance-media-tile"
      data-media-kind={slot.kind}
      data-asset-id={entry.reference.assetId}
    >
      <TilePreview>
        {preview ? (
          <img
            src={preview}
            alt={name}
            style={{ width: "100%", height: "100%", objectFit: "cover" }}
          />
        ) : asset?.type === "audio" ? (
          <MusicNoteIcon />
        ) : asset?.type === "video" ? (
          <MovieIcon />
        ) : asset?.type === "lut" ? (
          <GradientIcon />
        ) : (
          <ImageIcon />
        )}
      </TilePreview>
      <Typography variant="caption" noWrap title={entry.reference.assetId}>
        {name}
      </Typography>
      {slot.kind === "keyframe" ? (
        <FormControl size="small" sx={{ minWidth: 72 }}>
          <InputLabel id={labelId}>Position for {name}</InputLabel>
          <Select
            labelId={labelId}
            label={`Position for ${name}`}
            value={entry.reference.position ?? "first"}
            onChange={(event) =>
              onSetPosition(entry.index, event.target.value as "first" | "last")
            }
          >
            <MenuItem value="first">First</MenuItem>
            <MenuItem value="last">Last</MenuItem>
          </Select>
        </FormControl>
      ) : null}
      <Box sx={{ display: "flex", gap: 0.25 }}>
        <IconButton
          aria-label={`Move ${name} up`}
          size="small"
          disabled={position <= 0}
          onClick={() => onMove(entry, -1)}
        >
          ↑
        </IconButton>
        <IconButton
          aria-label={`Move ${name} down`}
          size="small"
          disabled={position >= entryCount - 1}
          onClick={() => onMove(entry, 1)}
        >
          ↓
        </IconButton>
        <IconButton
          aria-label={`Remove ${name}`}
          size="small"
          onClick={() => onRemove(entry.index)}
        >
          ×
        </IconButton>
      </Box>
      {asset?.type === "video" && onCaptureFrame ? (
        <Button size="small" onClick={() => onCaptureFrame(entry)}>
          Capture frame…
        </Button>
      ) : null}
      {slot.kind === "reference" && slot.family === "video" && asset?.type === "video" && onTrim ? (
        <Button size="small" onClick={() => onTrim(entry)}>
          Trim fragment…
        </Button>
      ) : null}
    </MediaTile>
  );
}

interface TrimFragmentDialogProps {
  open: boolean;
  asset: Asset;
  onClose: () => void;
  onCommit: (file: File) => void | Promise<void>;
  extractRange?: (asset: Asset, startTicks: number, endTicks: number) => Promise<File>;
  durationTicks?: number;
}

const FALLBACK_TRIM_DURATION_TICKS = 96_000;

function TrimFragmentDialog({
  open,
  asset,
  onClose,
  onCommit,
  extractRange,
  durationTicks,
}: TrimFragmentDialogProps) {
  const maxTick =
    durationTicks ??
    (typeof asset.duration === "number" && Number.isFinite(asset.duration) && asset.duration > 0
      ? mediaSecondsToTick(asset.duration)
      : FALLBACK_TRIM_DURATION_TICKS);
  const [startTicks, setStartTicks] = useState(0);
  const [endTicks, setEndTicks] = useState(maxTick);
  const [isExtracting, setIsExtracting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleCommit(): Promise<void> {
    if (endTicks <= startTicks) {
      setError("Select a non-empty range to extract.");
      return;
    }
    setIsExtracting(true);
    setError(null);
    try {
      const file = extractRange
        ? await extractRange(asset, startTicks, endTicks)
        : await extractAssetRangeFile(
            { sourceFile: await resolveAssetFile(asset), mediaType: "video" },
            startTicks,
            endTicks,
          );
      await onCommit(file);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Trim failed");
    } finally {
      setIsExtracting(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Trim fragment from {asset.name}</DialogTitle>
      <DialogContent>
        <Box sx={{ display: "flex", flexDirection: "column", gap: 1.5, pt: 1 }}>
          <Typography variant="caption" color="text.secondary">
            Start tick
          </Typography>
          <Slider
            aria-label="Trim start"
            value={startTicks}
            min={0}
            max={Math.max(1, maxTick)}
            step={1}
            onChange={(_, value) => setStartTicks(Array.isArray(value) ? value[0] : value)}
          />
          <Typography variant="caption" color="text.secondary">
            End tick
          </Typography>
          <Slider
            aria-label="Trim end"
            value={endTicks}
            min={0}
            max={Math.max(1, maxTick)}
            step={1}
            onChange={(_, value) => setEndTicks(Array.isArray(value) ? value[0] : value)}
          />
          {error ? (
            <Typography role="alert" variant="caption" color="error">
              {error}
            </Typography>
          ) : null}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={isExtracting}>
          Cancel
        </Button>
        <Button variant="contained" onClick={() => void handleCommit()} disabled={isExtracting}>
          {isExtracting ? "Extracting…" : "Extract fragment"}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

interface MediaSlotGridProps {
  slot: RadianceReferenceSlot;
  entries: SlotEntry[];
  assets: readonly Asset[];
  references: RadianceReferenceInput[];
  onChange: (references: RadianceReferenceInput[]) => void;
  onPreparedFile?: (assetId: string, file: File) => void;
  preparedFiles?: ReadonlyMap<string, File>;
  captureFrame?: (asset: Asset, tick: number) => Promise<File>;
  extractRange?: (asset: Asset, startTicks: number, endTicks: number) => Promise<File>;
}

function MediaSlotGrid({
  slot,
  entries,
  assets,
  references,
  onChange,
  onPreparedFile,
  preparedFiles,
  captureFrame,
  extractRange,
}: MediaSlotGridProps) {
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const [framePickerAsset, setFramePickerAsset] = useState<Asset | null>(null);
  const [framePickerEntryIndex, setFramePickerEntryIndex] = useState<number | null>(null);
  const [trimAsset, setTrimAsset] = useState<Asset | null>(null);
  const [trimEntryIndex, setTrimEntryIndex] = useState<number | null>(null);
  const label = slotLabel(slot);
  const atLimit = slot.limit !== null && entries.length >= slot.limit;
  const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
  const availableAssets = assets.filter(
    (asset) =>
      acceptsAssetForSlot(asset, slot) &&
      !references.some(
        (reference) =>
          referenceBelongsToSlot(reference, slot, assetsById, preparedFiles) &&
          reference.assetId === asset.id,
      ),
  );

  function commitPreparedReference(file: File, entryIndex: number | null): void {
    const preparedId = makePreparedAssetId();
    onPreparedFile?.(preparedId, file);
    if (entryIndex === null) {
      onChange([
        ...references,
        {
          assetId: preparedId,
          mediaKind: slot.kind,
          ...(slot.kind === "keyframe" ? { position: "first" as const } : {}),
        },
      ]);
      return;
    }
    onChange(
      references.map((reference, candidate) =>
        candidate === entryIndex ? { ...reference, assetId: preparedId } : reference,
      ),
    );
  }

  function addAsset(asset: Asset): void {
    if (atLimit || !acceptsAssetForSlot(asset, slot)) return;
    if (
      references.some(
        (reference) =>
          referenceBelongsToSlot(reference, slot, assetsById, preparedFiles) &&
          reference.assetId === asset.id,
      )
    ) {
      return;
    }
    // A video on an image-kind slot becomes a captured still, not a plain
    // video reference, so it lands in this (image) grid by prepared ID.
    if (asset.type === "video" && isImageSlot(slot)) {
      setFramePickerEntryIndex(null);
      setFramePickerAsset(asset);
      return;
    }
    const reference: RadianceReferenceInput = {
      assetId: asset.id,
      mediaKind: slot.kind,
      ...(slot.kind === "keyframe" ? { position: "first" as const } : {}),
    };
    onChange([...references, reference]);
  }

  function removeAt(index: number): void {
    onChange(references.filter((_, candidate) => candidate !== index));
  }

  function move(entry: SlotEntry, direction: -1 | 1): void {
    const position = entries.findIndex((candidate) => candidate.index === entry.index);
    const neighbour = entries[position + direction];
    if (!neighbour) return;
    const next = [...references];
    [next[entry.index], next[neighbour.index]] = [
      next[neighbour.index],
      next[entry.index],
    ];
    onChange(next);
  }

  function setPosition(index: number, position: "first" | "last"): void {
    onChange(
      references.map((reference, candidate) =>
        candidate === index ? { ...reference, position } : reference,
      ),
    );
  }

  const { setNodeRef, isOver } = useDroppable({
    id: slotId(slot),
    data: {
      type: "asset-slot",
      accept: [] as string[],
      acceptAsset: (asset: Asset) =>
        !atLimit && acceptsAssetForSlot(asset, slot),
      onDrop: (asset: Asset) => addAsset(asset),
    },
  });
  const { active } = useDndContext();
  const draggingAsset =
    isOver && active?.data.current?.type === "asset";

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75, mb: 1.5 }}>
      <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
        <Typography variant="subtitle2" sx={{ flex: 1 }}>
          {label}
        </Typography>
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {slot.limit !== null ? `${entries.length} / ${slot.limit}` : `${entries.length}`}
        </Typography>
        <Button
          size="small"
          aria-label={`Add ${label}`}
          disabled={atLimit}
          onClick={(event) => setAnchorEl(event.currentTarget)}
        >
          Add
        </Button>
      </Box>
      <SlotGrid
        ref={setNodeRef}
        isOver={draggingAsset}
        data-testid={slotId(slot)}
        data-media-kind={slot.kind}
        data-family={slot.family ?? "any"}
      >
        {entries.map((entry, position) => (
          <MediaSlotTile
            key={`${entry.reference.assetId}-${entry.index}`}
            slot={slot}
            entry={entry}
            position={position}
            entryCount={entries.length}
            asset={assetsById.get(entry.reference.assetId)}
            onMove={move}
            onRemove={removeAt}
            onSetPosition={setPosition}
            onCaptureFrame={(entry) => {
              const asset = assetsById.get(entry.reference.assetId);
              if (asset?.type === "video") {
                setFramePickerEntryIndex(entry.index);
                setFramePickerAsset(asset);
              }
            }}
            onTrim={(entry) => {
              const asset = assetsById.get(entry.reference.assetId);
              if (asset?.type === "video") {
                setTrimEntryIndex(entry.index);
                setTrimAsset(asset);
              }
            }}
          />
        ))}
        {entries.length === 0 ? (
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            Drop an asset here or use Add.
          </Typography>
        ) : null}
      </SlotGrid>
      <Popover
        open={anchorEl !== null}
        anchorEl={anchorEl}
        onClose={() => setAnchorEl(null)}
        anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
      >
        <Box
          sx={{ display: "flex", flexDirection: "column", gap: 0.5, p: 1, minWidth: 200 }}
          data-testid={`${slotId(slot)}-add-menu`}
        >
          {availableAssets.length === 0 ? (
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
              No assets available.
            </Typography>
          ) : (
            availableAssets.map((asset) => (
              <Button
                key={asset.id}
                size="small"
                onClick={() => {
                  addAsset(asset);
                  setAnchorEl(null);
                }}
              >
                {asset.name}
              </Button>
            ))
          )}
        </Box>
      </Popover>
      {framePickerAsset ? (
        <FramePickerDialog
          open
          asset={framePickerAsset}
          captureFrame={captureFrame}
          onClose={() => {
            setFramePickerAsset(null);
            setFramePickerEntryIndex(null);
          }}
          onCapture={(file) => {
            commitPreparedReference(file, framePickerEntryIndex);
          }}
        />
      ) : null}
      {trimAsset ? (
        <TrimFragmentDialog
          open
          asset={trimAsset}
          extractRange={extractRange}
          onClose={() => {
            setTrimAsset(null);
            setTrimEntryIndex(null);
          }}
          onCommit={(file) => {
            commitPreparedReference(file, trimEntryIndex);
          }}
        />
      ) : null}
    </Box>
  );
}

interface ExtendsSlotProps {
  manifest: RadianceCapabilityManifest;
  parameters: Record<string, unknown>;
  onSetParameter?: (name: string, value: unknown) => void;
  onClearParameter?: (name: string) => void;
}

/**
 * Single video-only slot that continues a completed Radiance generation
 * from its retained latent tail. Occupancy lives in the `continuation_id`
 * parameter, not in the reference list, so the next request submits it
 * through the ordinary parameter path.
 */
export function ExtendsSlot({
  manifest,
  parameters,
  onSetParameter,
  onClearParameter,
}: ExtendsSlotProps) {
  const assets = useAssetStore((state) => state.assets);
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const [rejected, setRejected] = useState<Asset | null>(null);
  const continuationId =
    typeof parameters.continuation_id === "string" && parameters.continuation_id.length > 0
      ? parameters.continuation_id
      : null;
  const extendedAsset = continuationId
    ? assets.find(
        (asset) => asset.type === "video" && radianceJobIdForAsset(asset) === continuationId,
      )
    : undefined;
  const videoAssets = assets.filter((asset) => asset.type === "video");

  function applyAsset(asset: Asset): void {
    if (asset.type !== "video") return;
    const source = continuationForAsset(asset);
    if (!source) {
      // A file-imported video has no retained latent tail to continue from.
      setRejected(asset);
      return;
    }
    setRejected(null);
    onSetParameter?.("continuation_id", source.continuationId);
    onSetParameter?.("overlap_chunks", CONTINUATION_DEFAULT_OVERLAP_CHUNKS);
    const nextSeed = nextContinuationSeed(asset);
    if (nextSeed !== null && hasSeedParameter(manifest)) {
      onSetParameter?.("seed", nextSeed);
    }
  }

  function clear(): void {
    setRejected(null);
    onClearParameter?.("continuation_id");
  }

  const { setNodeRef, isOver } = useDroppable({
    id: "radiance-slot-extends",
    data: {
      type: "asset-slot",
      accept: [] as string[],
      acceptAsset: (asset: Asset) => asset.type === "video",
      onDrop: (asset: Asset) => applyAsset(asset),
    },
  });
  const { active } = useDndContext();
  const draggingAsset = isOver && active?.data.current?.type === "asset";
  const preview = previewSource(extendedAsset);

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 0.75, mb: 1.5 }}>
      <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
        <Typography variant="subtitle2" sx={{ flex: 1 }}>
          Extends
        </Typography>
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          {continuationId ? "1 / 1" : "0 / 1"}
        </Typography>
        <Button
          size="small"
          aria-label="Add Extends"
          onClick={(event) => setAnchorEl(event.currentTarget)}
        >
          Add
        </Button>
      </Box>
      <SlotGrid
        ref={setNodeRef}
        isOver={draggingAsset}
        data-testid="radiance-slot-extends"
        data-media-kind="extends"
      >
        {extendedAsset ? (
          <MediaTile
            data-testid="radiance-extends-tile"
            data-asset-id={extendedAsset.id}
          >
            <TilePreview>
              {preview ? (
                <img
                  src={preview}
                  alt={extendedAsset.name}
                  style={{ width: "100%", height: "100%", objectFit: "cover" }}
                />
              ) : (
                <MovieIcon />
              )}
            </TilePreview>
            <Typography variant="caption" noWrap title={extendedAsset.id}>
              {extendedAsset.name}
            </Typography>
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
              {continuationId}
            </Typography>
            <Box sx={{ display: "flex", gap: 0.25 }}>
              <IconButton aria-label="Clear extends" size="small" onClick={clear}>
                ×
              </IconButton>
            </Box>
          </MediaTile>
        ) : continuationId ? (
          <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
            <Typography variant="caption">Continuation: {continuationId}</Typography>
            <Button size="small" onClick={clear}>
              Clear
            </Button>
          </Box>
        ) : (
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            Drop a generated video here to continue it.
          </Typography>
        )}
      </SlotGrid>
      {rejected ? (
        <Typography role="alert" variant="caption" color="error">
          No latent retained for {rejected.name}. Only videos generated by
          Radiance can be extended.
        </Typography>
      ) : null}
      <Popover
        open={anchorEl !== null}
        anchorEl={anchorEl}
        onClose={() => setAnchorEl(null)}
        anchorOrigin={{ vertical: "bottom", horizontal: "left" }}
      >
        <Box
          sx={{ display: "flex", flexDirection: "column", gap: 0.5, p: 1, minWidth: 200 }}
          data-testid="radiance-slot-extends-add-menu"
        >
          {videoAssets.length === 0 ? (
            <Typography variant="caption" sx={{ color: "text.secondary" }}>
              No videos available.
            </Typography>
          ) : (
            videoAssets.map((asset) => (
              <Button
                key={asset.id}
                size="small"
                onClick={() => {
                  applyAsset(asset);
                  setAnchorEl(null);
                }}
              >
                {asset.name}
              </Button>
            ))
          )}
        </Box>
      </Popover>
    </Box>
  );
}

export function RadianceMediaSlots({
  manifest,
  operation,
  references,
  onChange,
  onPreparedFile,
  preparedFiles,
  captureFrame,
  extractRange,
  parameters,
  onSetParameter,
  onClearParameter,
}: RadianceMediaSlotsProps) {
  const assets = useAssetStore((state) => state.assets);
  const slots = referenceSlotsForOperation(manifest, operation);
  const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
  return (
    <Box>
      {slots.map((slot) => {
        const entries: SlotEntry[] = references
          .map((reference, index) => ({ reference, index }))
          .filter(
            (entry) =>
              slotForReference(entry.reference, slots, assetsById, preparedFiles) === slot,
          );
        return (
          <MediaSlotGrid
            key={slotId(slot)}
            slot={slot}
            entries={entries}
            assets={assets}
            references={references}
            onChange={onChange}
            onPreparedFile={onPreparedFile}
            preparedFiles={preparedFiles}
            captureFrame={captureFrame}
            extractRange={extractRange}
          />
        );
      })}
      {supportsContinuation(manifest, operation) ? (
        <ExtendsSlot
          manifest={manifest}
          parameters={parameters ?? {}}
          onSetParameter={onSetParameter}
          onClearParameter={onClearParameter}
        />
      ) : null}
    </Box>
  );
}