import { useState } from "react";
import { Box, Button, TextField, Typography } from "@mui/material";
import { styled } from "@mui/material/styles";

export const SIZE_RATIOS = [
  "1:1",
  "4:3",
  "3:4",
  "16:9",
  "9:16",
  "3:2",
  "2:3",
] as const;

export const SIZE_BASE_EDGES = [512, 768, 1024, 1280, 1536] as const;

export interface SizePreset {
  ratio: string;
  base: number;
  width: number;
  height: number;
  size: string;
}

function roundToMultipleOf16(value: number): number {
  return Math.max(16, Math.round(value / 16) * 16);
}

/**
 * Resolves a ratio and base edge to `WxH`. The base edge is the longest
 * edge, so 16:9 at 1024 is `1024x576` and 9:16 at 1024 is `576x1024`;
 * the derived edge is rounded to a multiple of 16.
 */
export function resolveSizePreset(ratio: string, base: number): SizePreset {
  const [rawWidth, rawHeight] = ratio.split(":").map(Number);
  if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight) || rawWidth <= 0 || rawHeight <= 0) {
    throw new Error(`Invalid size ratio: ${ratio}`);
  }
  const width =
    rawWidth >= rawHeight
      ? roundToMultipleOf16(base)
      : roundToMultipleOf16((base * rawWidth) / rawHeight);
  const height =
    rawWidth >= rawHeight
      ? roundToMultipleOf16((base * rawHeight) / rawWidth)
      : roundToMultipleOf16(base);
  return { ratio, base, width, height, size: `${width}x${height}` };
}

export const SIZE_PRESETS: readonly SizePreset[] = SIZE_RATIOS.flatMap((ratio) =>
  SIZE_BASE_EDGES.map((base) => resolveSizePreset(ratio, base)),
);

function presetForSize(size: string | undefined): SizePreset | undefined {
  if (!size) return undefined;
  return SIZE_PRESETS.find((preset) => preset.size === size);
}

const PresetChip = styled(Button, {
  shouldForwardProp: (prop) => prop !== "selected",
})<{ selected?: boolean }>(({ theme, selected }) => ({
  borderRadius: 999,
  paddingInline: theme.spacing(1.25),
  textTransform: "none",
  fontVariantNumeric: "tabular-nums",
  ...(selected
    ? {
        backgroundColor: theme.palette.primary.main,
        color: theme.palette.primary.contrastText,
        border: `1px solid ${theme.palette.primary.main}`,
      }
    : {
        border: `1px solid ${theme.palette.divider}`,
        color: theme.palette.text.primary,
      }),
}));

interface SizePresetPickerProps {
  value: string | undefined;
  onChange(size: string | null): void;
  choices?: readonly unknown[];
  default?: unknown;
}

export function SizePresetPicker({
  value,
  onChange,
  choices,
  default: defaultValue,
}: SizePresetPickerProps) {
  const choiceStrings =
    choices && choices.length > 0 ? choices.map((choice) => String(choice)) : null;
  const effectiveValue =
    value ?? (typeof defaultValue === "string" ? defaultValue : undefined);
  const matchedPreset = choiceStrings ? undefined : presetForSize(effectiveValue);
  const isChoiceValue =
    choiceStrings !== null && effectiveValue !== undefined && choiceStrings.includes(effectiveValue);
  const isCustomValue =
    effectiveValue !== undefined && !matchedPreset && !isChoiceValue;

  const [customMode, setCustomMode] = useState(false);
  const [customDraft, setCustomDraft] = useState<string>(
    typeof value === "string" ? value : "",
  );
  const [pending, setPending] = useState<{ ratio: string; base: number }>(() => {
    const fromDefault =
      typeof defaultValue === "string" ? presetForSize(defaultValue) : undefined;
    const fromValue = typeof value === "string" ? presetForSize(value) : undefined;
    const initial = fromValue ?? fromDefault;
    return initial
      ? { ratio: initial.ratio, base: initial.base }
      : { ratio: "1:1", base: 1024 };
  });

  // The pending pair supplies the other axis when only one chip is clicked
  // (so 16:9 then 1024 commits 1024x576), but only a committed value is
  // marked pressed — the pending default is guidance, not a selection.
  const currentSelection = matchedPreset ?? pending;
  const showCustom = customMode || isCustomValue;

  function commitCustom(rawValue: string): void {
    setCustomDraft(rawValue);
    // Commit verbatim: no trimming or WxH validation, matching the
    // slider-with-override custom field's accept-what-is-typed behaviour.
    onChange(rawValue === "" ? null : rawValue);
  }

  function chooseRatio(ratio: string): void {
    const next = { ratio, base: currentSelection.base };
    setPending(next);
    setCustomMode(false);
    onChange(resolveSizePreset(next.ratio, next.base).size);
  }

  function chooseBase(base: number): void {
    const next = { ratio: currentSelection.ratio, base };
    setPending(next);
    setCustomMode(false);
    onChange(resolveSizePreset(next.ratio, next.base).size);
  }

  return (
    <Box data-testid="size-preset-picker" sx={{ display: "flex", flexDirection: "column", gap: 1 }}>
      {choiceStrings ? (
        <>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            Preset sizes
          </Typography>
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5 }}>
            {choiceStrings.map((choice) => (
              <PresetChip
                key={choice}
                size="small"
                selected={effectiveValue === choice}
                aria-pressed={effectiveValue === choice}
                onClick={() => {
                  setCustomMode(false);
                  onChange(choice);
                }}
              >
                {choice}
              </PresetChip>
            ))}
            <PresetChip
              size="small"
              selected={showCustom}
              aria-pressed={showCustom}
              onClick={() => {
                setCustomMode(true);
                setCustomDraft(isCustomValue ? (effectiveValue ?? "") : "");
              }}
            >
              Custom…
            </PresetChip>
            {effectiveValue !== undefined ? (
              <Button
                size="small"
                variant="text"
                onClick={() => {
                  setCustomMode(false);
                  onChange(null);
                }}
              >
                Clear
              </Button>
            ) : null}
          </Box>
        </>
      ) : (
        <>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            Aspect ratio
          </Typography>
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5 }}>
            {SIZE_RATIOS.map((ratio) => (
              <PresetChip
                key={ratio}
                size="small"
                selected={matchedPreset?.ratio === ratio}
                aria-pressed={matchedPreset?.ratio === ratio}
                aria-label={`${ratio} aspect ratio`}
                onClick={() => chooseRatio(ratio)}
              >
                {ratio}
              </PresetChip>
            ))}
          </Box>
          <Typography variant="caption" sx={{ color: "text.secondary" }}>
            Base edge
          </Typography>
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5 }}>
            {SIZE_BASE_EDGES.map((base) => (
              <PresetChip
                key={base}
                size="small"
                selected={matchedPreset?.base === base}
                aria-pressed={matchedPreset?.base === base}
                aria-label={`${base} base edge`}
                onClick={() => chooseBase(base)}
              >
                {base}
              </PresetChip>
            ))}
          </Box>
          <Typography
            variant="caption"
            data-testid="size-preset-readout"
            sx={{ color: "text.secondary", fontVariantNumeric: "tabular-nums" }}
          >
            {matchedPreset
              ? matchedPreset.size
              : resolveSizePreset(currentSelection.ratio, currentSelection.base).size}
          </Typography>
          <Box sx={{ display: "flex", flexWrap: "wrap", gap: 0.5 }}>
            <PresetChip
              size="small"
              selected={showCustom}
              aria-pressed={showCustom}
              onClick={() => {
                setCustomMode(true);
                setCustomDraft(isCustomValue ? (effectiveValue ?? "") : "");
              }}
            >
              Custom…
            </PresetChip>
            {effectiveValue !== undefined ? (
              <Button
                size="small"
                variant="text"
                onClick={() => {
                  setCustomMode(false);
                  onChange(null);
                }}
              >
                Clear
              </Button>
            ) : null}
          </Box>
        </>
      )}
      {showCustom ? (
        <TextField
          fullWidth
          size="small"
          label="Custom size"
          placeholder="WxH"
          value={customDraft}
          onChange={(event) => commitCustom(event.target.value)}
          onBlur={() => {
            if (customDraft !== "") onChange(customDraft);
            else onChange(null);
          }}
        />
      ) : null}
    </Box>
  );
}