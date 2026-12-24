import { useEffect, useId, useState } from "react";
import type { ReactNode } from "react";
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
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
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import { styled } from "@mui/material/styles";
import { useAssetStore } from "../../userAssets";
import { useRadianceGeneration } from "../hooks/useRadianceGeneration";
import {
  isCoreParameter,
  isMediaParameter,
  referenceMediaFields,
} from "../radiance/capabilities";
import type {
  RadianceCapabilityManifest,
  RadianceGenerationController,
  RadianceGenerationJob,
  RadianceOperation,
  RadianceParameterDefinition,
} from "../radiance/types";
import { RadianceMediaSlots } from "./RadianceMediaSlots";
import { GenerationExtensionHosts } from "./GenerationExtensionHosts";
import { SizePresetPicker } from "./SizePresetPicker";
import { SliderWithCustomOverride } from "./SliderWithCustomOverride";
import { getRadianceGenerationReadiness } from "../radiance/readiness";
import { requestOpenRuntimeSettings } from "../radiance/settingsEvents";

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

const PanelSectionRoot = styled(Box)(({ theme }) => ({
  display: "flex",
  flexDirection: "column",
  gap: theme.spacing(1.5),
  padding: theme.spacing(1.5),
  border: `1px solid ${theme.palette.divider}`,
  borderRadius: theme.shape.borderRadius,
  backgroundColor: theme.palette.background.paper,
}));

const PanelSectionHeader = styled(Typography)(({ theme }) => ({
  ...theme.typography.subtitle2,
  fontWeight: 600,
  color: theme.palette.text.primary,
}));

interface PanelSectionProps {
  title: string;
  children: ReactNode;
}

/** Styled section shell shared by the Radiance panel's ordered sections. */
function PanelSection({ title, children }: PanelSectionProps) {
  return (
    <PanelSectionRoot>
      <PanelSectionHeader>{title}</PanelSectionHeader>
      <Box sx={{ display: "flex", flexDirection: "column", gap: 1.5 }}>
        {children}
      </Box>
    </PanelSectionRoot>
  );
}

const TERMINAL_JOB_STATUSES = new Set<string>([
  "succeeded",
  "failed",
  "cancelled",
  "expired",
  "output_unavailable",
  "interrupted",
]);

const OPERATION_LABELS: Record<RadianceOperation, string> = {
  image: "Image generation",
  edit: "Image editing",
  video: "Video generation",
};

function parameterLabel(name: string): string {
  const label = name.replaceAll("_", " ");
  return label.length > 0 ? `${label[0].toUpperCase()}${label.slice(1)}` : label;
}

function hasOwn(record: object, key: string): boolean {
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

interface DependencyContext {
  manifest: RadianceCapabilityManifest;
  parameters: Record<string, unknown>;
  prompt: string;
  mediaFields: readonly string[];
}

function dependencySupplied(
  dependency: RadianceParameterDefinition,
  context: DependencyContext,
): boolean {
  // The dedicated prompt is always a core request field, including an empty
  // string, just as it is in the backend request builder.
  if (
    (dependency.name === "prompt" || dependency.api_field === "prompt") &&
    typeof context.prompt === "string"
  ) {
    return true;
  }
  if (hasOwn(context.parameters, dependency.name)) return true;
  // An explicit default is also sufficient for backend dependency validation.
  if (hasOwn(dependency, "default")) return true;
  const apiField = dependency.api_field ?? dependency.name;
  return context.mediaFields.some((field) =>
    field === apiField ||
    (field.startsWith(`${apiField}_`) && /^\d+$/.test(field.slice(apiField.length + 1))),
  );
}

function dependenciesSatisfied(
  definition: RadianceParameterDefinition,
  context: DependencyContext,
): boolean {
  return (definition.depends_on ?? []).every((dependencyName) => {
    const dependency = context.manifest.parameters.find((item) => item.name === dependencyName);
    return dependency ? dependencySupplied(dependency, context) : false;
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
  const dataType = definition.data_type ?? definition.type ?? "";
  const nullAction = definition.nullable ? (
    <Button size="small" onClick={() => onChange(definition.name, null)}>
      Null {label}
    </Button>
  ) : null;

  // Size always goes through the preset picker, never the plain text path,
  // even when the manifest also supplies choices for it.
  if (dataType === "size") {
    return (
      <Box sx={{ mb: 1.5 }}>
        <Typography
          variant="caption"
          sx={{ color: "text.secondary", display: "block", mb: 0.5 }}
        >
          {label}
        </Typography>
        <SizePresetPicker
          value={
            value === undefined || value === null ? undefined : String(value)
          }
          onChange={(size) =>
            size === null
              ? onClear(definition.name)
              : onChange(definition.name, size)
          }
          choices={definition.choices}
          default={definition.default}
        />
        {nullAction}
      </Box>
    );
  }

  if (dataType === "boolean") {
    return (
      <Box sx={{ mb: 1.5 }}>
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
        <Button size="small" onClick={() => onClear(definition.name)}>
          Clear {label}
        </Button>
        {nullAction}
      </Box>
    );
  }

  if (definition.choices && definition.choices.length > 0) {
    const selectedIndex = definition.choices.findIndex((choice) => Object.is(choice, value));
    return (
      <>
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
        {nullAction}
      </>
    );
  }

  if (
    (dataType === "integer" || dataType === "number") &&
    typeof definition.minimum === "number" &&
    Number.isFinite(definition.minimum) &&
    typeof definition.maximum === "number" &&
    Number.isFinite(definition.maximum)
  ) {
    const min = definition.minimum;
    const max = definition.maximum;
    const numericValue =
      typeof value === "number" && Number.isFinite(value)
        ? value
        : typeof definition.default === "number" &&
            Number.isFinite(definition.default)
          ? definition.default
          : min;
    const parseCustom = (rawValue: string): number | null => {
      if (!rawValue.trim()) return null;
      const parsed = Number(rawValue);
      if (!Number.isFinite(parsed)) return null;
      if (dataType === "integer" && !Number.isInteger(parsed)) return null;
      return parsed;
    };
    return (
      <Box sx={{ mb: 1.5 }}>
        <SliderWithCustomOverride
          label={label}
          value={numericValue}
          min={min}
          max={max}
          step={
            dataType === "integer" ? 1 : max - min <= 1 ? 0.01 : 0.1
          }
          isCustom={numericValue < min || numericValue > max}
          readout={String(numericValue)}
          customValue={String(numericValue)}
          customAriaLabel={`Custom ${label}`}
          customInputProps={{ step: dataType === "integer" ? 1 : "any" }}
          parseCustom={parseCustom}
          onChange={(nextValue) => onChange(definition.name, nextValue)}
        />
        <Box sx={{ display: "flex", gap: 1, mt: 0.5 }}>
          {value !== undefined && value !== null ? (
            <Button size="small" onClick={() => onClear(definition.name)}>
              Clear {label}
            </Button>
          ) : null}
          {nullAction}
        </Box>
      </Box>
    );
  }

  if (dataType === "integer" || dataType === "number") {
    return (
      <>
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
        {nullAction}
      </>
    );
  }

  if (dataType === "array" || dataType === "object") {
    return (
      <>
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
        {nullAction}
      </>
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
      {nullAction}
      <Button size="small" onClick={() => onClear(definition.name)}>
        Clear {label}
      </Button>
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
  const readiness = getRadianceGenerationReadiness(controller);
  const activeManifest = readiness.manifest;
  const assets = useAssetStore((state) => state.assets);
  const operations = readiness.operations;
  const mediaFields = referenceMediaFields(controller.references, controller.operation, assets);
  const changeOperation = controller.setOperation;
  const currentOperation = controller.operation;

  useEffect(() => {
    if (operations.length === 0 || operations.includes(currentOperation)) return;
    // Keep the submitted operation valid when a new manifest removes it.
    changeOperation(operations[0]);
  }, [changeOperation, currentOperation, operations]);

  useEffect(() => {
    // A model change must not leave the previous model's advanced section open.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAdvancedOpen(false);
  }, [controller.selectedModel]);

  const visibleParameters = activeManifest?.parameters.filter(
    (definition) =>
      !isCoreParameter(definition) &&
      !isMediaParameter(definition) &&
      dependenciesSatisfied(definition, {
        manifest: activeManifest,
        parameters: controller.parameters,
        prompt: controller.prompt,
        mediaFields,
      }),
  ) ?? [];
  const basicParameters = visibleParameters.filter((definition) => !definition.advanced);
  const advancedParameters = visibleParameters.filter((definition) => definition.advanced);
  const canGenerate = readiness.canSubmit;

  return (
    <Box
      data-testid="radiance-generation-panel"
      sx={{ display: "flex", flexDirection: "column", gap: 1.5, p: 2, height: "100%", overflowY: "auto" }}
    >
      <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <Typography variant="subtitle1">Radiance generation</Typography>
        {onExit ? <Button size="small" onClick={onExit}>Back</Button> : null}
      </Box>
      <PanelSection title="Model and operation">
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
          {operations.map((operation) => (
            <MenuItem key={operation} value={operation}>
              {OPERATION_LABELS[operation]}
            </MenuItem>
          ))}
        </Select>
      </FormControl>
      {controller.isLoading && !activeManifest ? (
        <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
          <CircularProgress size={16} />
          <Typography variant="caption">Loading capabilities…</Typography>
        </Box>
      ) : null}
      {controller.error ? <Typography role="alert" color="error" variant="caption">{controller.error}</Typography> : null}
      </PanelSection>
      {!activeManifest ? (
        <Box sx={{ p: 1.5, border: "1px solid", borderColor: "divider", borderRadius: 1 }}>
          {controller.connectionError ? (
            <>
              <Typography variant="body2">
                Cannot reach the Radiance server
                {controller.radianceBaseUrl ? ` at ${controller.radianceBaseUrl}` : ""}
              </Typography>
              <Typography variant="caption" color="error" sx={{ display: "block", mt: 0.5 }}>
                {controller.connectionError}
              </Typography>
              <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mt: 0.5 }}>
                Check the endpoint in Runtime settings.
              </Typography>
              <Box sx={{ display: "flex", gap: 1, mt: 1, flexWrap: "wrap" }}>
                <Button size="small" variant="contained" onClick={requestOpenRuntimeSettings}>
                  Open settings
                </Button>
              </Box>
            </>
          ) : (
            <>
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
            </>
          )}
        </Box>
      ) : (
        <>
          <PanelSection title="Prompt">
            <TextField
              fullWidth
              multiline
              minRows={3}
              label="Prompt"
              value={controller.prompt}
              onChange={(event) => controller.setPrompt(event.target.value)}
            />
          </PanelSection>
          <PanelSection title="Media slots">
            <RadianceMediaSlots
              manifest={activeManifest}
              operation={controller.operation}
              references={controller.references}
              onChange={controller.setReferences}
              onPreparedFile={controller.setPreparedFile}
              preparedFiles={controller.preparedFiles}
              parameters={controller.parameters}
              onSetParameter={controller.setParameter}
              onClearParameter={controller.clearParameter}
            />
          </PanelSection>
          {basicParameters.length > 0 ? (
            <PanelSection title="Parameters">
              {basicParameters.map((definition) => (
                <CapabilityParameterControl
                  key={`${activeManifest.model}:${definition.name}`}
                  definition={definition}
                  parameters={controller.parameters}
                  onChange={controller.setParameter}
                  onClear={controller.clearParameter}
                />
              ))}
            </PanelSection>
          ) : null}
          <Accordion
            expanded={advancedOpen}
            onChange={(_, expanded) => setAdvancedOpen(expanded)}
            disableGutters
            sx={{
              border: "1px solid",
              borderColor: "divider",
              borderRadius: 1,
              "&:before": { display: "none" },
            }}
          >
            <AccordionSummary
              expandIcon={<ExpandMoreIcon />}
              aria-controls="radiance-advanced-controls"
              id="radiance-advanced-controls-header"
            >
              <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
                Advanced
              </Typography>
            </AccordionSummary>
            <AccordionDetails data-testid="radiance-advanced-controls">
              {advancedOpen ? (
                <>
                  <FormControl fullWidth size="small" sx={{ mb: 1.5 }}>
                    <InputLabel id="radiance-reference-resolution-label">
                      Reference resolution
                    </InputLabel>
                    <Select
                      labelId="radiance-reference-resolution-label"
                      label="Reference resolution"
                      value={controller.referenceResolution}
                      onChange={(event) =>
                        controller.setReferenceResolution(
                          event.target.value as "keep" | "fit",
                        )
                      }
                    >
                      <MenuItem value="keep">Keep original</MenuItem>
                      <MenuItem value="fit">Fit to output size</MenuItem>
                    </Select>
                  </FormControl>
                  {advancedParameters.map((definition) => (
                    <CapabilityParameterControl
                      key={`${activeManifest.model}:${definition.name}`}
                      definition={definition}
                      parameters={controller.parameters}
                      onChange={controller.setParameter}
                      onClear={controller.clearParameter}
                    />
                  ))}
                </>
              ) : null}
            </AccordionDetails>
          </Accordion>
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
      <PanelSection title="Queue and jobs">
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
      </PanelSection>
      <GenerationExtensionHosts controller={controller} />
    </Box>
  );
}

function ConnectedRadianceGenerationPanel({
  onExit,
}: Omit<RadianceGenerationPanelProps, "controller">) {
  const controller = useRadianceGeneration();
  return <RadianceGenerationPanelView controller={controller} onExit={onExit} />;
}

export function RadianceGenerationPanel({
  controller,
  onExit,
}: RadianceGenerationPanelProps) {
  if (controller) {
    return (
      <RadianceGenerationPanelView controller={controller} onExit={onExit} />
    );
  }
  return <ConnectedRadianceGenerationPanel onExit={onExit} />;
}
