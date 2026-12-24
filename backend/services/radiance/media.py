"""Resolve VLO asset references into validated Radiance multipart inputs."""

from __future__ import annotations

import json
import mimetypes
import os
import re
import uuid
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

from config import PROJECTS_ROOT, RUNTIME_ROOT

from .requests import RadianceAssetReference, ResolvedRadianceMedia

ASSET_UPLOAD_ROOT = RUNTIME_ROOT / "radiance_assets"

_SUPPORTED_ASSET_TYPES = frozenset({"image", "video", "audio", "mask", "reference"})
_IMAGE_KINDS = frozenset({"keyframe", "edit_image", "mask"})


def _read_json(path: Path) -> object:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None


def _project_directories() -> list[Path]:
    """Find both legacy project.json layouts and current .vloproject layouts."""

    root = Path(PROJECTS_ROOT)
    if not root.is_dir():
        return []
    candidates: list[Path] = []
    if any(
        (root / relative).is_file()
        for relative in (
            "project.json",
            ".vloproject/project.json",
            ".vloproject/assets.json",
        )
    ):
        candidates.append(root)
    for child in sorted(root.iterdir(), key=lambda path: path.name.lower()):
        if not child.is_dir():
            continue
        if any(
            (child / relative).is_file()
            for relative in (
                "project.json",
                ".vloproject/project.json",
                ".vloproject/assets.json",
            )
        ):
            candidates.append(child)

    registry = _read_json(root / "projects_registry.json")
    if isinstance(registry, Mapping):
        projects = registry.get("projects")
        if isinstance(projects, Mapping):
            for folder_name in projects.values():
                if not isinstance(folder_name, str):
                    continue
                candidate = root / folder_name
                if candidate.is_dir() and candidate not in candidates:
                    candidates.append(candidate)
    return candidates


def _asset_entries(project_dir: Path) -> list[tuple[str, Mapping[str, Any]]]:
    entries: list[tuple[str, Mapping[str, Any]]] = []
    seen_paths: set[Path] = set()
    # Current browser-persisted indexes take precedence over legacy metadata.
    for relative in (
        ".vloproject/assets.json",
        ".vloproject/project.json",
        "project.json",
        "assets.json",
    ):
        path = project_dir / relative
        if path in seen_paths or not path.is_file():
            continue
        seen_paths.add(path)
        payload = _read_json(path)
        if not isinstance(payload, Mapping):
            continue
        raw_assets = payload.get("assets")
        if isinstance(raw_assets, Mapping):
            iterable = raw_assets.items()
        elif isinstance(raw_assets, list):
            iterable = ((str(index), item) for index, item in enumerate(raw_assets))
        else:
            continue
        for key, value in iterable:
            if not isinstance(value, Mapping):
                continue
            asset_id = value.get("id", key)
            if not isinstance(asset_id, str) or not asset_id.strip():
                continue
            entries.append((asset_id, value))
    return entries


def _project_identity(project_dir: Path) -> set[str]:
    identities = {project_dir.name}
    for relative in ("project.json", ".vloproject/project.json"):
        payload = _read_json(project_dir / relative)
        if isinstance(payload, Mapping) and isinstance(payload.get("id"), str):
            identities.add(payload["id"])
    return identities


def _matching_assets(
    asset_id: str, project_id: str | None
) -> list[tuple[Path, Mapping[str, Any]]]:
    # A project-scoped upload is authoritative for its project/asset pair.
    # Without a project scope, retain uploaded matches and also scan disk
    # projects so duplicate IDs across the two stores remain ambiguous.
    uploaded = _matching_uploaded_assets(asset_id, project_id)
    if uploaded and project_id is not None:
        return uploaded

    matches: list[tuple[Path, Mapping[str, Any]]] = list(uploaded)
    for project_dir in _project_directories():
        identities = _project_identity(project_dir)
        if project_id is not None and project_id not in identities:
            continue
        project_matches = [
            (project_dir, entry)
            for registered_id, entry in _asset_entries(project_dir)
            if registered_id == asset_id or entry.get("id") == asset_id
        ]
        if project_matches:
            # _asset_entries is current-first; never let a legacy duplicate win.
            matches.append(project_matches[0])
    return matches


def _source_value(entry: Mapping[str, Any]) -> str | None:
    for key in ("sourcePath", "source_path", "src", "path", "file"):
        value = entry.get(key)
        if isinstance(value, str) and value.strip() and not value.startswith("blob:"):
            return value.strip()
    return None


def _is_within(root: Path, candidate: Path) -> bool:
    return candidate == root or root in candidate.parents


def _static_url_candidate(source: str, project_dir: Path) -> Path | None:
    """Map VLO's own static URLs back into its confined project stores."""

    parsed = urlparse(source)
    if parsed.scheme not in {"http", "https"} and not source.startswith("/"):
        return None
    parts = [part for part in unquote(parsed.path).split("/") if part]
    if not parts or any(part in {".", ".."} for part in parts):
        return None

    if parts[0] == "static":
        root = Path(PROJECTS_ROOT).resolve()
        candidate = root.joinpath(*parts[1:]).resolve()
        return candidate if _is_within(root, candidate) else None

    if parts[0] == "projects" and len(parts) >= 4 and parts[2] == "assets":
        project_id = parts[1]
        for candidate_project in _project_directories():
            if project_id not in _project_identity(candidate_project):
                continue
            root = candidate_project.resolve()
            candidate = root.joinpath("assets", *parts[3:]).resolve()
            if _is_within(root, candidate):
                return candidate
        return None

    if parts[0] == "assets":
        root = project_dir.resolve()
        candidate = root.joinpath(*parts).resolve()
        return candidate if _is_within(root, candidate) else None
    return None


def _resolve_file(project_dir: Path, entry: Mapping[str, Any], asset_id: str) -> Path:
    source = _source_value(entry)
    if source is None:
        raise FileNotFoundError(f"Asset {asset_id!r} has no local source file")
    if source.startswith("file://"):
        source = unquote(urlparse(source).path)

    static_candidate = _static_url_candidate(source, project_dir)
    if static_candidate is not None:
        if static_candidate.is_file():
            return static_candidate
        raise FileNotFoundError(f"Asset {asset_id!r} source file does not exist: {source}")

    raw_path = Path(source).expanduser()
    candidates = [raw_path] if raw_path.is_absolute() else [project_dir / raw_path]
    # Older VLO indexes sometimes store only a filename even though the file
    # lives in the project's assets directory.
    if not raw_path.is_absolute() and raw_path.parent == Path("."):
        candidates.append(project_dir / "assets" / raw_path)

    project_root = project_dir.resolve()
    for candidate in candidates:
        resolved = candidate.resolve()
        if not raw_path.is_absolute() and not _is_within(project_root, resolved):
            continue
        if resolved.is_file():
            return resolved
    raise FileNotFoundError(f"Asset {asset_id!r} source file does not exist: {source}")


def _safe_segment(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9._ -]+", "_", value).strip(" .") or "project"


def _upload_index_path() -> Path:
    return Path(ASSET_UPLOAD_ROOT) / "index.json"


def _read_upload_index() -> dict[str, object]:
    payload = _read_json(_upload_index_path())
    if not isinstance(payload, Mapping) or not isinstance(payload.get("projects"), Mapping):
        return {"projects": {}}
    return {"projects": dict(payload["projects"])}  # type: ignore[index]


def _matching_uploaded_assets(
    asset_id: str, project_id: str | None
) -> list[tuple[Path, Mapping[str, Any]]]:
    root = Path(ASSET_UPLOAD_ROOT)
    projects = _read_upload_index()["projects"]
    if not isinstance(projects, Mapping):
        return []
    matches: list[tuple[Path, Mapping[str, Any]]] = []
    for registered_project, assets in projects.items():
        if not isinstance(registered_project, str):
            continue
        if project_id is not None and registered_project != project_id:
            continue
        if not isinstance(assets, Mapping):
            continue
        entry = assets.get(asset_id)
        if isinstance(entry, Mapping):
            matches.append((root / _safe_segment(registered_project), entry))
    return matches


def store_asset_upload(
    project_id: str,
    asset_id: str,
    content: bytes,
    filename: str,
    media_type: str | None = None,
    asset_type: str | None = None,
) -> Path:
    """Persist a browser upload and index it for backend-only media resolution."""

    if not isinstance(project_id, str) or not project_id.strip():
        raise ValueError("project ID must be a non-empty string")
    if not isinstance(asset_id, str) or not asset_id.strip():
        raise ValueError("asset ID must be a non-empty string")
    if not isinstance(content, bytes):
        raise TypeError("uploaded asset content must be bytes")

    root = Path(ASSET_UPLOAD_ROOT)
    project_dir = root / _safe_segment(project_id)
    project_dir.mkdir(parents=True, exist_ok=True)
    safe_filename = re.sub(r"[^A-Za-z0-9._ -]+", "_", Path(filename).name).strip(" .") or "asset"
    destination = project_dir / f"{uuid.uuid4().hex}_{safe_filename}"
    destination.write_bytes(content)
    resolved_type = (
        media_type or mimetypes.guess_type(destination.name)[0] or "application/octet-stream"
    ).split(";", 1)[0].strip().lower()
    entry = {
        "id": asset_id,
        "type": asset_type or _family(resolved_type) or "reference",
        "src": destination.name,
        "media_type": resolved_type,
    }

    index = _read_upload_index()
    projects = dict(index["projects"])  # type: ignore[arg-type]
    existing = projects.get(project_id, {})
    project_entries = dict(existing) if isinstance(existing, Mapping) else {}
    project_entries[asset_id] = entry
    projects[project_id] = project_entries
    index_path = _upload_index_path()
    index_path.parent.mkdir(parents=True, exist_ok=True)
    temporary = index_path.with_suffix(".tmp")
    temporary.write_text(json.dumps({"projects": projects}), encoding="utf-8")
    os.replace(temporary, index_path)
    return destination


def _media_type(entry: Mapping[str, Any], path: Path) -> str:
    declared = next(
        (
            value
            for key in ("media_type", "mime_type", "content_type")
            if isinstance((value := entry.get(key)), str) and value.strip()
        ),
        None,
    )
    guessed = mimetypes.guess_type(path.name)[0]
    media_type = (declared or guessed or "application/octet-stream").split(";", 1)[0].strip().lower()
    if media_type == "image/jpg":
        media_type = "image/jpeg"
    if media_type == "audio/x-wav":
        media_type = "audio/wav"
    return media_type


def _family(media_type: str) -> str | None:
    if media_type.startswith("image/"):
        return "image"
    if media_type.startswith("video/"):
        return "video"
    if media_type.startswith("audio/"):
        return "audio"
    return None


def _validate_media_kind(
    reference: RadianceAssetReference,
    entry: Mapping[str, Any],
    media_type: str,
) -> None:
    asset_type = entry.get("type", entry.get("media_type", entry.get("kind")))
    if isinstance(asset_type, str) and asset_type.strip().lower() not in _SUPPORTED_ASSET_TYPES:
        raise ValueError(f"unsupported VLO asset media type: {asset_type!r}")
    family = _family(media_type)
    if family is None:
        raise ValueError(f"unsupported Radiance media type: {media_type!r}")
    if isinstance(asset_type, str):
        normalized_type = asset_type.strip().lower()
        if normalized_type == "mask" and family != "image":
            raise ValueError(f"unsupported mask media type: {media_type!r}")
        if normalized_type in {"image", "video", "audio"} and normalized_type != family:
            raise ValueError(
                f"Asset {reference.asset_id!r} has media type {media_type!r}, expected {normalized_type!r}"
            )

    kind = reference.kind
    if kind == "song_guide" and family != "audio":
        raise ValueError(f"Media kind 'song_guide' requires audio, got {media_type!r}")
    if kind in _IMAGE_KINDS and family != "image":
        raise ValueError(f"Media kind {kind!r} requires an image, got {media_type!r}")
    if kind == "reference" and family not in {"image", "video", "audio"}:
        raise ValueError(f"Media kind 'reference' does not support {media_type!r}")


def resolve_media_inputs(
    references: Iterable[RadianceAssetReference], *, project_id: str | None = None
) -> list[ResolvedRadianceMedia]:
    """Resolve asset IDs without changing their order or requested media kind.

    VLO asset indexes are project-local, while Radiance receives only files.
    The resolver therefore looks up each ID in the configured project roots and
    rejects missing, unsupported, or incorrectly mapped inputs before any
    multipart request is constructed.
    """

    resolved: list[ResolvedRadianceMedia] = []
    for reference in references:
        if not isinstance(reference, RadianceAssetReference):
            raise TypeError("references must contain RadianceAssetReference values")
        matches = _matching_assets(reference.asset_id, project_id)
        if not matches:
            raise ValueError(f"VLO asset ID {reference.asset_id!r} was not found")
        if len(matches) > 1 and project_id is None:
            raise ValueError(f"VLO asset ID {reference.asset_id!r} is ambiguous")
        project_dir, entry = matches[0]
        path = _resolve_file(project_dir, entry, reference.asset_id)
        media_type = _media_type(entry, path)
        _validate_media_kind(reference, entry, media_type)
        resolved.append(
            ResolvedRadianceMedia(
                asset_id=reference.asset_id,
                kind=reference.kind,
                path=path,
                media_type=media_type,
                filename=path.name,
                position=reference.position,
                options=reference.options,
            )
        )
    return resolved


__all__ = ["resolve_media_inputs", "store_asset_upload"]
