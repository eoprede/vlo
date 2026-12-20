import {
  Box,
  FormControl,
  InputLabel,
  MenuItem,
  Select,
  Typography,
} from "@mui/material";
import { useWorkflowRules } from "./hooks/useWorkflowRules";
import { RadianceGenerationPanel } from "./components/RadianceGenerationPanel";
import type { WorkflowRules } from "./services/workflowRules";

export interface GenerationPanelProps {
  workflowId?: string | null;
  workflowRules?: WorkflowRules | null;
}

/** The generation surface is provider-native; legacy workflow replay is not mounted. */
export function GenerationPanel({
  workflowId: providedWorkflowId,
  workflowRules: providedWorkflowRules,
}: GenerationPanelProps = {}) {
  const {
    workflows,
    selectedWorkflowId: loadedWorkflowId,
    workflowRules: loadedWorkflowRules,
    isLoading,
    error,
    selectWorkflow,
  } = useWorkflowRules();
  const selectedWorkflowId =
    providedWorkflowId === undefined ? loadedWorkflowId : providedWorkflowId;
  const workflowRules =
    providedWorkflowRules === undefined ? loadedWorkflowRules : providedWorkflowRules;

  return (
    <Box sx={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <Box sx={{ p: 2, pb: 0 }}>
        <FormControl fullWidth size="small">
          <InputLabel id="generation-workflow-label">Workflow</InputLabel>
          <Select
            labelId="generation-workflow-label"
            label="Workflow"
            value={selectedWorkflowId ?? ""}
            disabled={isLoading && workflows.length === 0}
            onChange={(event) => selectWorkflow(event.target.value || null)}
          >
            <MenuItem value="">No workflow</MenuItem>
            {workflows.map((workflow) => (
              <MenuItem key={workflow.id} value={workflow.id}>
                {workflow.name}
              </MenuItem>
            ))}
          </Select>
        </FormControl>
        {error ? (
          <Typography role="alert" color="error" variant="caption" sx={{ display: "block", mt: 0.5 }}>
            {error}
          </Typography>
        ) : null}
      </Box>
      <Box sx={{ flex: 1, minHeight: 0 }}>
        <RadianceGenerationPanel
          workflowId={selectedWorkflowId}
          workflowRules={workflowRules}
        />
      </Box>
    </Box>
  );
}
