import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkflowRules } from "../services/workflowRules";
import {
  getWorkflowRules,
  listWorkflows,
  type WorkflowRuleOption,
} from "../services/workflowRulesApi";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Workflow request failed";
}

/** Load the workflow definition shared by native controls and extensions. */
export function useWorkflowRules() {
  const [workflows, setWorkflows] = useState<WorkflowRuleOption[]>([]);
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | null>(
    null,
  );
  const [workflowRules, setWorkflowRules] = useState<WorkflowRules | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const selectionAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const abortController = new AbortController();
    const requestId = ++requestIdRef.current;
    const isCurrent = () =>
      mountedRef.current && requestIdRef.current === requestId;
    void listWorkflows({ signal: abortController.signal })
      .then((items) => {
        if (isCurrent()) setWorkflows(items);
      })
      .catch((reason: unknown) => {
        if (isCurrent()) setError(errorMessage(reason));
      })
      .finally(() => {
        if (isCurrent()) setIsLoading(false);
      });
    return () => {
      mountedRef.current = false;
      requestIdRef.current += 1;
      abortController.abort();
      selectionAbortRef.current?.abort();
    };
  }, []);

  const selectWorkflow = useCallback((workflowId: string | null) => {
    const requestId = ++requestIdRef.current;
    selectionAbortRef.current?.abort();
    selectionAbortRef.current = null;
    setSelectedWorkflowId(workflowId);
    setWorkflowRules(null);
    setError(null);
    if (!workflowId) {
      setIsLoading(false);
      return;
    }

    const abortController = new AbortController();
    selectionAbortRef.current = abortController;
    setIsLoading(true);
    const isCurrent = () =>
      mountedRef.current && requestIdRef.current === requestId;
    void getWorkflowRules(workflowId, { signal: abortController.signal })
      .then((rules) => {
        if (isCurrent()) setWorkflowRules(rules);
      })
      .catch((reason: unknown) => {
        if (isCurrent()) setError(errorMessage(reason));
      })
      .finally(() => {
        if (isCurrent()) setIsLoading(false);
      });
  }, []);

  return {
    workflows,
    selectedWorkflowId,
    workflowRules,
    isLoading,
    error,
    selectWorkflow,
  };
}
