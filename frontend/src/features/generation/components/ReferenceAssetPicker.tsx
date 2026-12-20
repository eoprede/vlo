import { useId } from "react";
import {
  Box,
  FormControl,
  IconButton,
  InputLabel,
  MenuItem,
  Select,
  Typography,
} from "@mui/material";
import { styled } from "@mui/material/styles";
import type { Asset } from "../../../types/Asset";
import type {
  RadianceMediaKind,
  RadianceReferenceInput,
} from "../radiance/types";

export interface ReferenceAssetPickerProps {
  assets: readonly Asset[];
  value: readonly RadianceReferenceInput[];
  onChange: (references: RadianceReferenceInput[]) => void;
  label: string;
  mediaKind?: RadianceMediaKind;
}

const ReferenceRow = styled(Box)(({ theme }) => ({
  display: "flex",
  alignItems: "center",
  gap: theme.spacing(0.5),
  padding: theme.spacing(0.5, 0),
  borderBottom: `1px solid ${theme.palette.divider}`,
}));

function acceptsAsset(asset: Asset, mediaKind: RadianceMediaKind): boolean {
  if (mediaKind === "song_guide") return asset.type === "audio";
  if (mediaKind === "reference") return asset.type !== "lut";
  return asset.type === "image";
}

function assetLabel(asset: Asset | undefined, assetId: string): string {
  return asset?.name || assetId;
}

export function ReferenceAssetPicker({
  assets,
  value,
  onChange,
  label,
  mediaKind = "reference",
}: ReferenceAssetPickerProps) {
  const labelId = useId();
  const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
  const selected = value
    .map((reference, index) => ({ reference, index }))
    .filter((entry) => entry.reference.mediaKind === mediaKind);
  const availableAssets = assets.filter(
    (asset) =>
      acceptsAsset(asset, mediaKind) &&
      !selected.some((entry) => entry.reference.assetId === asset.id),
  );

  function addAsset(assetId: string): void {
    if (!assetId) return;
    const reference: RadianceReferenceInput = {
      assetId,
      mediaKind,
      ...(mediaKind === "keyframe" ? { position: "first" as const } : {}),
    };
    onChange([...value, reference]);
  }

  function removeAt(index: number): void {
    onChange(value.filter((_, candidateIndex) => candidateIndex !== index));
  }

  function move(fromIndex: number, toIndex: number): void {
    const next = [...value];
    [next[fromIndex], next[toIndex]] = [next[toIndex], next[fromIndex]];
    onChange(next);
  }

  function setPosition(index: number, position: "first" | "last"): void {
    const next = value.map((reference, candidateIndex) =>
      candidateIndex === index ? { ...reference, position } : reference,
    );
    onChange(next);
  }

  return (
    <Box
      data-testid="reference-asset-picker"
      data-media-kind={mediaKind}
      sx={{ display: "flex", flexDirection: "column", gap: 0.75, mb: 1.5 }}
    >
      <Typography variant="subtitle2">{label}</Typography>
      <FormControl fullWidth size="small">
        <InputLabel id={labelId}>{`Add ${label}`}</InputLabel>
        <Select
          labelId={labelId}
          label={`Add ${label}`}
          value=""
          onChange={(event) => addAsset(event.target.value)}
        >
          <MenuItem value="" disabled>
            Select an asset
          </MenuItem>
          {availableAssets.map((asset) => (
            <MenuItem key={asset.id} value={asset.id}>
              {asset.name} ({asset.id})
            </MenuItem>
          ))}
        </Select>
      </FormControl>
      {selected.length === 0 ? (
        <Typography variant="caption" sx={{ color: "text.secondary" }}>
          No assets selected.
        </Typography>
      ) : (
        selected.map(({ reference, index }) => {
          const asset = assetsById.get(reference.assetId);
          const name = assetLabel(asset, reference.assetId);
          return (
            <ReferenceRow key={`${reference.assetId}-${index}`}>
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Typography variant="body2" noWrap title={reference.assetId}>
                  {name}
                </Typography>
                <Typography variant="caption" sx={{ color: "text.secondary" }}>
                  {reference.assetId}
                </Typography>
              </Box>
              {mediaKind === "keyframe" ? (
                <FormControl size="small" sx={{ minWidth: 72 }}>
                  <Select
                    aria-label={`Position for ${name}`}
                    value={reference.position ?? "first"}
                    onChange={(event) =>
                      setPosition(index, event.target.value as "first" | "last")
                    }
                  >
                    <MenuItem value="first">First</MenuItem>
                    <MenuItem value="last">Last</MenuItem>
                  </Select>
                </FormControl>
              ) : null}
              <IconButton
                aria-label={`Move ${name} up`}
                size="small"
                disabled={index === selected[0]?.index}
                onClick={() => move(index, selected[selected.findIndex((entry) => entry.index === index) - 1].index)}
              >
                ↑
              </IconButton>
              <IconButton
                aria-label={`Move ${name} down`}
                size="small"
                disabled={index === selected.at(-1)?.index}
                onClick={() => {
                  const position = selected.findIndex((entry) => entry.index === index);
                  move(index, selected[position + 1].index);
                }}
              >
                ↓
              </IconButton>
              <IconButton
                aria-label={`Remove ${name}`}
                size="small"
                onClick={() => removeAt(index)}
              >
                ×
              </IconButton>
            </ReferenceRow>
          );
        })
      )}
    </Box>
  );
}
