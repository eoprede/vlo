import { useEffect, useId, useState } from "react";
import {
  Box,
  Button,
  CircularProgress,
  FormControl,
  FormControlLabel,
  InputLabel,
  LinearProgress,
  MenuItem,
  Select,
  Switch,
  TextField,
  Typography,
} from "@mui/material";
import { styled } from "@mui/material/styles";
import { useAssetStore } from "../../userAssets";
import { useRadianceGeneration } from "../hooks/useRadianceGeneration";
import type {
  RadianceCapabilityManifest,
  RadianceGenerationController,
  RadianceGenerationJob,
  RadianceOperation,
  RadianceParameterDefinition,
} from "../radiance/types";
import { ReferenceAssetPicker } from "./ReferenceAssetPicker";

export interface RadianceGenerationPanelProps {
  controller?: RadianceGenerationController;
  onExit?: () => void;
}

const GenerationJobRow = styled(Box)(({ theme }) => ({
  display: "flex",
  alignItems: "center",
  gap: theme.spacing(1),
  padding: theme.spacing(0.75, 0),
  borderBottom: `1px solid ${theme.palette.divider}`,
}));

const TERMINAL_JOB_STATUSES = new Set<string>([
  "succeeded",
  "failed",
  "cancelled",
  "expired",
  "output_unavailable",
  "interrupted",
]);

function parameterLabel(name: string): string {
  const label = name.replaceAll("_", " ");
  return label.length > 0 ? `${label[0].toUpperCase()}${label.slice(1)}` : label;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function parameterValue(
  definition: RadianceParameterDefinition,
  parameters: Record<string, unknown>,
): unknown {
  if (hasOwn(parameters, definition.name)) return parameters[definition.name];
  if (Object.prototype.hasOwnProperty.call(definition, "default")) return definition.default;
  return undefined;
}

function dependenciesSatisfied(
  definition: RadianceParameterDefinition,
  manifest: RadianceCapabilityManifest,
  parameters: Record<string, unknown>,
): boolean {
  return (definition.depends_on ?? []).every((dependencyName) => {
    const dependency = manifest.parameters.find((item) => item.name === dependencyName);
    if (!dependency) return false;
    const value = parameterValue(dependency, parameters);
    if (value === undefined || value === null || value === false || value === "") return false;
    return !Array.isArray(value) || value.length > 0;
  });
}

interface CapabilityParameterControlProps {
  definition: RadianceParameterDefinition;
  parameters: Record<string, unknown>;
  onChange: (name: string, value: unknown) => void;
  onClear: (name: string) => void;
}

function CapabilityParameterControl({
  definition,
  parameters,
  onChange,
  onClear,
}: CapabilityParameterControlProps) {
  const id = useId();
  const label = parameterLabel(definition.name);
  const value = parameterValue(definition, parameters);
  const dataType = definition.data_type;

  if (dataType === "boolean") {
    return (
      <FormControlLabel
        label={label}
        control={
          <Switch
            checked={value === true}
            onChange={(event) => onChange(definition.name, event.target.checked)}
            inputProps={{ "aria-label": label }}
          />
        }
      />
    );
  }

  if (definition.choices && definition.choices.length > 0) {
    const selectedIndex = definition.choices.findIndex((choice) => Object.is(choice, value));
    return (
      <FormControl fullWidth size="small" sx={{ mb: 1.5 }}>
        <InputLabel id={id}>{label}</InputLabel>
        <Select
          labelId={id}
          label={label}
          value={selectedIndex >= 0 ? String(selectedIndex) : "unset"}
          onChange={(event) => {
            if (event.target.value === "unset") {
              onClear(definition.name);
              return;
            }
            const choice = definition.choices?.[Number(event.target.value)];
            onChange(definition.name, choice);
          }}
        >
          <MenuItem value="unset">Unset</MenuItem>
          {definition.choices.map((choice, index) => (
            <MenuItem key={index} value={String(index)}>
              {String(choice)}
            </MenuItem>
          ))}
        </Select>
      </FormControl>
    );
  }

  if (dataType === "integer" || dataType === "number") {
    return (
      <TextField
        fullWidth
        size="small"
        type="number"
        label={label}
        value={value === undefined || value === null ? "" : String(value)}
        inputProps={{
          min: definition.minimum ?? undefined,
          max: definition.maximum ?? undefined,
          step: dataType === "integer" ? 1 : "any",
        }}
        onChange={(event) => {
          const raw = event.target.value;
          if (raw.trim() === "") {
            onClear(definition.name);
            return;
          }
          const parsed = Number(raw);
          if (Number.isFinite(parsed)) onChange(definition.name, parsed);
        }}
        sx={{ mb: 1.5 }}
      />
    );
  }

  if (dataType === "array" || dataType === "object") {
    return (
      <TextField
        fullWidth
        size="small"
        label={label}
        defaultValue={value === undefined ? "" : JSON.stringify(value)}
        placeholder="JSON value"
        onChange={(event) => {
          const raw = event.target.value;
          if (raw.trim() === "") {
            onClear(definition.name);
            return;
          }
          try {
            onChange(definition.name, JSON.parse(raw) as unknown);
          } catch {
            // Keep the last valid value until the JSON text is complete.
          }
        }}
        sx={{ mb: 1.5 }}
      />
    );
  }

  return (
    <Box sx={{ mb: 1.5 }}>
      <TextField
        fullWidth
        size="small"
        label={label}
        value={value === undefined || value === null ? "" : String(value)}
        onChange={(event) => onChange(definition.name, event.target.value)}
      />
      <Button size="small" onClick={() => onClear(definition.name)}>
        Clear {label}
      </Button>
    </Box>
  );
}

function ReferenceFields({
  controller,
  operation,
}: {
  controller: RadianceGenerationController;
  operation: RadianceOperation;
}) {
  const assets = useAssetStore((state) => state.assets);
  const kinds = operation === "video"
    ? (["reference", "keyframe", "song_guide", "edit_image"] as const)
    : operation === "edit"
      ? (["edit_image", "mask"] as const)
      : (["reference"] as const);
  const labels = {
    reference: "Reference images",
    keyframe: "Keyframes",
    song_guide: "Song guide",
    edit_image: "Edit images",
    mask: "Masks",
  } as const;
  return (
    <Box>
      {kinds.map((kind) => (
        <ReferenceAssetPicker
          key={kind}
          assets={assets}
          value={controller.references}
          onChange={controller.setReferences}
          label={labels[kind]}
          mediaKind={kind}
        />
      ))}
    </Box>
  );
}

function GenerationJobList({
  jobs,
  onCancel,
}: {
  jobs: RadianceGenerationJob[];
  onCancel: (generationId: string) => void;
}) {
  if (jobs.length === 0) return null;
  return (
    <Box sx={{ mt: 2 }}>
      <Typography variant="subtitle2">Generations</Typography>
      {jobs.map((job) => (
        <GenerationJobRow key={job.generationId} data-testid={`radiance-job-${job.generationId}`}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="body2" noWrap>
              {job.generationId} — {job.status}
            </Typography>
            {job.error ? (
              <Typography variant="caption" color="error">
                {job.error}
              </Typography>
            ) : null}
          </Box>
          {!TERMINAL_JOB_STATUSES.has(job.status) ? (
            <Button
              size="small"
              color="warning"
              aria-label={`Cancel ${job.generationId}`}
              onClick={() => onCancel(job.generationId)}
            >
              Cancel
            </Button>
          ) : null}
        </GenerationJobRow>
      ))}
    </Box>
  );
}

function RadianceGenerationPanelView({
  controller,
  onExit,
}: {
  controller: RadianceGenerationController;
  onExit?: () => void;
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const modelManifest = controller.manifest?.model === controller.selectedModel
    ? controller.manifest
    : null;
  const modelLoadStatus = modelManifest?.model_load?.status;
  // A cached manifest is usable only when the backend does not report that
  // the selected model is unavailable, unauthorized, or still loading.
  const activeManifest = modelManifest &&
    (typeof modelLoadStatus !== "string" || modelLoadStatus === "loaded")
    ? modelManifest
    : null;

  useEffect(() => {
    // A model change must not leave the previous model's advanced section open.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAdvancedOpen(false);
  }, [controller.selectedModel]);

  const visibleParameters = activeManifest?.parameters.filter(
    (definition) => dependenciesSatisfied(definition, activeManifest, controller.parameters),
  ) ?? [];
  const basicParameters = visibleParameters.filter((definition) => !definition.advanced);
  const advancedParameters = visibleParameters.filter((definition) => definition.advanced);
  const canGenerate = Boolean(
    activeManifest && controller.selectedModel && !controller.isGenerating && !controller.isRefreshing,
  );

  return (
    <Box
      data-testid="radiance-generation-panel"
      sx={{ display: "flex", flexDirection: "column", gap: 1.5, p: 2, height: "100%", overflowY: "auto" }}
    >
      <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <Typography variant="subtitle1">Radiance generation</Typography>
        {onExit ? <Button size="small" onClick={onExit}>Back to ComfyUI</Button> : null}
      </Box>
      <FormControl fullWidth size="small">
        <InputLabel id="radiance-model-label">Model</InputLabel>
        <Select
          labelId="radiance-model-label"
          label="Model"
          value={controller.selectedModel}
          onChange={(event) => controller.selectModel(event.target.value)}
        >
          {controller.models.map((model) => (
            <MenuItem key={model.id} value={model.id}>
              {model.name ?? model.id}
            </MenuItem>
          ))}
        </Select>
      </FormControl>
      <FormControl fullWidth size="small">
        <InputLabel id="radiance-operation-label">Operation</InputLabel>
        <Select
          labelId="radiance-operation-label"
          label="Operation"
          value={controller.operation}
          onChange={(event) => controller.setOperation(event.target.value as RadianceOperation)}
        >
          <MenuItem value="image">Image generation</MenuItem>
          <MenuItem value="edit">Image editing</MenuItem>
          <MenuItem value="video">Video generation</MenuItem>
        </Select>
      </FormControl>
      {controller.isLoading && !activeManifest ? (
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          <CircularProgress size={16} />
          <Typography variant="caption">Loading capabilities…</Typography>
        </Box>
      ) : null}
      {controller.error ? <Typography role="alert" color="error" variant="caption">{controller.error}</Typography> : null}
      {!activeManifest ? (
        <Box sx={{ p: 1.5, border: "1px solid", borderColor: "divider", borderRadius: 1 }}>
          <Typography variant="body2">
            Capabilities unavailable for {controller.selectedModel || "selected model"}
          </Typography>
          {typeof modelLoadStatus === "string" ? (
            <Typography variant="caption" color="warning.main" sx={{ display: "block", mt: 0.5 }}>
              Model status: {modelLoadStatus}
            </Typography>
          ) : null}
          <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mt: 0.5 }}>
            Refresh the manifest or explicitly initialize the model before generating.
          </Typography>
          <Box sx={{ display: "flex", gap: 1, mt: 1, flexWrap: "wrap" }}>
            <Button size="small" variant="outlined" disabled={controller.isRefreshing} onClick={() => void controller.refreshCapabilities()}>
              Refresh capabilities
            </Button>
            <Button size="small" variant="contained" disabled={controller.isRefreshing} onClick={() => void controller.refreshCapabilities({ loadModel: true })}>
              Load model / Refresh capabilities
            </Button>
          </Box>
        </Box>
      ) : (
        <>
          <TextField
            fullWidth
            multiline
            minRows={3}
            label="Prompt"
            value={controller.prompt}
            onChange={(event) => controller.setPrompt(event.target.value)}
          />
          <Box>
            {basicParameters.map((definition) => (
              <CapabilityParameterControl
                key={`${activeManifest.model}:${definition.name}`}
                definition={definition}
                parameters={controller.parameters}
                onChange={controller.setParameter}
                onClear={controller.clearParameter}
              />
            ))}
          </Box>
          <Button
            size="small"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((current) => !current)}
            sx={{ alignSelf: "flex-start", textTransform: "none" }}
          >
            Advanced
          </Button>
          {advancedOpen ? (
            <Box data-testid="radiance-advanced-controls">
              {advancedParameters.map((definition) => (
                <CapabilityParameterControl
                  key={`${activeManifest.model}:${definition.name}`}
                  definition={definition}
                  parameters={controller.parameters}
                  onChange={controller.setParameter}
                  onClear={controller.clearParameter}
                />
              ))}
            </Box>
          ) : null}
          <ReferenceFields controller={controller} operation={controller.operation} />
        </>
      )}
      <Button
        fullWidth
        variant="contained"
        disabled={!canGenerate}
        onClick={() => void controller.generate()}
      >
        {controller.isGenerating ? "Submitting…" : "Generate"}
      </Button>
      <Box data-testid="radiance-queue-status">
        <Typography variant="caption">
          Queue: {controller.queue.activeCount} active / {controller.queue.pendingCount} pending
          (limits {controller.queue.maxActive} active, {controller.queue.maxPending} pending)
        </Typography>
        <Button size="small" onClick={() => void controller.refreshQueue()}>Refresh queue</Button>
      </Box>
      {controller.activeJob ? (
        <Box>
          <LinearProgress
            variant={controller.activeJob.progress > 0 ? "determinate" : "indeterminate"}
            value={controller.activeJob.progress}
          />
          <Typography variant="caption">
            {controller.activeJob.generationId}: {controller.activeJob.status} ({controller.activeJob.progress}%)
          </Typography>
        </Box>
      ) : null}
      <GenerationJobList jobs={controller.jobs} onCancel={(generationId) => void controller.cancel(generationId)} />
    </Box>
  );
}

function ConnectedRadianceGenerationPanel({ onExit }: { onExit?: () => void }) {
  const controller = useRadianceGeneration();
  return <RadianceGenerationPanelView controller={controller} onExit={onExit} />;
}

export function RadianceGenerationPanel({
  controller,
  onExit,
}: RadianceGenerationPanelProps) {
  if (controller) {
    return <RadianceGenerationPanelView controller={controller} onExit={onExit} />;
  }
  return <ConnectedRadianceGenerationPanel onExit={onExit} />;
}
