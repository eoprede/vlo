"""Provider-neutral workflow catalog and rules endpoints."""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, HTTPException

from services.workflow_bundles import (
    find_sidecar,
    find_workflow,
    iter_root_workflows,
)
from services.workflow_modes import WORKFLOWS_DIR, get_packaged_workflows_dir
from services.workflow_rules import load_rules_for_workflow

router = APIRouter(prefix="/workflows", tags=["workflows"])


def _workflow_roots() -> list[Path]:
    return [WORKFLOWS_DIR, get_packaged_workflows_dir()]


def _is_safe_workflow_filename(filename: str) -> bool:
    return not (
        ".." in filename
        or "/" in filename
        or "\\" in filename
        or filename.strip() == ""
        or not filename.lower().endswith(".json")
        or filename.lower().endswith(".rules.json")
    )


def _workflow_name(root: Path, workflow_id: str) -> str:
    rules, _ = load_rules_for_workflow(root, workflow_id)
    name = rules.get("name")
    return name if isinstance(name, str) and name.strip() else Path(workflow_id).stem


@router.get("")
def list_workflows() -> list[dict[str, str]]:
    """List workflows with user files taking precedence over packaged files."""
    workflows: dict[str, dict[str, str]] = {}
    for root in _workflow_roots():
        for path in iter_root_workflows(root):
            if path.name in workflows:
                continue
            workflows[path.name] = {
                "id": path.name,
                "name": _workflow_name(root, path.name),
            }
    return sorted(
        workflows.values(), key=lambda item: (item["name"].casefold(), item["id"])
    )


@router.get("/{filename}/rules")
def get_workflow_rules(filename: str) -> dict[str, object]:
    """Return the normalized rules that select extension sections and controls."""
    if not _is_safe_workflow_filename(filename):
        raise HTTPException(status_code=400, detail="Invalid workflow filename")
    if find_workflow(_workflow_roots(), filename) is None:
        raise HTTPException(status_code=404, detail="Workflow not found")

    packaged_dir = get_packaged_workflows_dir()
    rules, warnings = load_rules_for_workflow(
        WORKFLOWS_DIR,
        filename,
        fallback_dirs=[packaged_dir],
    )
    return {
        "workflow_id": filename,
        "has_sidecar": find_sidecar(_workflow_roots(), filename) is not None,
        "rules": rules,
        "warnings": warnings,
    }
