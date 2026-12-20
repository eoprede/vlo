import { API_BASE_URL } from "../../../config";
import {
  createDefaultWorkflowRules,
  type WorkflowRules,
} from "./workflowRules";

export interface WorkflowRuleOption {
  id: string;
  name: string;
}

export interface WorkflowRulesRequestOptions {
  signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function requestJson(
  operation: string,
  path: string,
  options: WorkflowRulesRequestOptions,
): Promise<unknown> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    signal: options.signal,
  });
  if (!response.ok) {
    const body = await response.text();
    let message = body.trim();
    if (message) {
      try {
        const payload = JSON.parse(message) as unknown;
        if (isRecord(payload) && typeof payload.detail === "string") {
          message = payload.detail;
        }
      } catch {
        // Keep the response text when the server did not return JSON.
      }
    }
    throw new Error(
      message.length > 0
        ? `${operation} failed: ${message}`
        : `${operation} failed (${response.status})`,
    );
  }
  return (await response.json()) as unknown;
}

export async function listWorkflows(
  options: WorkflowRulesRequestOptions = {},
): Promise<WorkflowRuleOption[]> {
  const payload = await requestJson("Workflow list", "/workflows", options);
  if (!Array.isArray(payload)) {
    throw new Error("Workflow list response is invalid");
  }
  return payload.flatMap((item): WorkflowRuleOption[] => {
    if (!isRecord(item) || typeof item.id !== "string") return [];
    const name = typeof item.name === "string" ? item.name : item.id;
    return [{ id: item.id, name }];
  });
}

export async function getWorkflowRules(
  workflowId: string,
  options: WorkflowRulesRequestOptions = {},
): Promise<WorkflowRules> {
  const payload = await requestJson(
    "Workflow rules fetch",
    `/workflows/${encodeURIComponent(workflowId)}/rules`,
    options,
  );
  if (!isRecord(payload) || !isRecord(payload.rules)) {
    throw new Error("Workflow rules response is invalid");
  }
  return createDefaultWorkflowRules(payload.rules as WorkflowRules);
}
