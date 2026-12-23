import { useId, useState } from "react";
import {
  Box,
  Button,
  FormControl,
  IconButton,
  InputLabel,
  MenuItem,
  Popover,
  Select,
  Typography,
} from "@mui/material";
import { styled } from "@mui/material/styles";
import { useDndContext, useDroppable } from "@dnd-kit/core";
import GradientIcon from "@mui/icons-material/Gradient";
import ImageIcon from "@mui/icons-material/Image";
import MovieIcon from "@mui/icons-material/Movie";
import MusicNoteIcon from "@mui/icons-material/MusicNote";
import { useAssetStore } from "../../userAssets";
import { referenceSlotsForOperation } from "../radiance/capabilities";
import type { RadianceReferenceSlot } from "../radiance/capabilities";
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
    // The image slot also takes videos for now: Task 9 turns a dropped
    // video into a frame picker instead of storing it as a plain reference.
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

function slotForReference(
  reference: RadianceReferenceInput,
  slots: readonly RadianceReferenceSlot[],
  assetsById: ReadonlyMap<string, Asset>,
): RadianceReferenceSlot | undefined {
  if (reference.mediaKind !== "reference") {
    return slots.find((slot) => slot.kind === reference.mediaKind);
  }
  const family = assetFamily(assetsById.get(reference.assetId));
  return (
    slots.find((slot) => slot.kind === "reference" && slot.family === family) ??
    slots.find((slot) => slot.kind === "reference")
  );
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
    </MediaTile>
  );
}

interface MediaSlotGridProps {
  slot: RadianceReferenceSlot;
  entries: SlotEntry[];
  assets: readonly Asset[];
  references: RadianceReferenceInput[];
  onChange: (references: RadianceReferenceInput[]) => void;
}

function MediaSlotGrid({ slot, entries, assets, references, onChange }: MediaSlotGridProps) {
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const label = slotLabel(slot);
  const atLimit = slot.limit !== null && entries.length >= slot.limit;
  const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
  const availableAssets = assets.filter(
    (asset) =>
      acceptsAssetForSlot(asset, slot) &&
      !references.some(
        (reference) =>
          reference.mediaKind === slot.kind && reference.assetId === asset.id,
      ),
  );

  function addAsset(asset: Asset): void {
    if (atLimit || !acceptsAssetForSlot(asset, slot)) return;
    if (
      references.some(
        (reference) =>
          reference.mediaKind === slot.kind && reference.assetId === asset.id,
      )
    ) {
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
    </Box>
  );
}

export function RadianceMediaSlots({
  manifest,
  operation,
  references,
  onChange,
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
            (entry) => slotForReference(entry.reference, slots, assetsById) === slot,
          );
        return (
          <MediaSlotGrid
            key={slotId(slot)}
            slot={slot}
            entries={entries}
            assets={assets}
            references={references}
            onChange={onChange}
          />
        );
      })}
    </Box>
  );
}