"""Standalone, opt-in validation against a deployed Radiance server."""

from __future__ import annotations

import argparse
import asyncio
import json
import mimetypes
import os
import sys
from pathlib import Path

# Allow ``python backend/scripts/validate_radiance.py`` without installation.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx

from services.radiance.client import RadianceClient
from services.radiance.requests import (
    RadianceAssetReference,
    RadianceGenerationRequest,
    ResolvedRadianceMedia,
)

_TERMINAL_JOB_STATES = frozenset(
    {"completed", "succeeded", "failed", "cancelled", "canceled", "expired", "output_unavailable"}
)


def _json_default(value: object) -> object:
    if hasattr(value, "__dataclass_fields__"):
        return {
            key: getattr(value, key)
            for key in value.__dataclass_fields__
        }
    if isinstance(value, Path):
        return str(value)
    if hasattr(value, "items"):
        return dict(value)
    raise TypeError(f"value of type {type(value).__name__} is not JSON serializable")


def _print_json(value: object) -> None:
    print(json.dumps(value, default=_json_default, sort_keys=True))


def _reference(value: str) -> tuple[RadianceAssetReference, ResolvedRadianceMedia]:
    kind, separator, raw_path = value.partition(":")
    if not separator or not kind or not raw_path:
        raise ValueError("references must use KIND:PATH syntax")
    path = Path(raw_path)
    media_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    reference = RadianceAssetReference(path.stem or "asset", kind)
    resolved = ResolvedRadianceMedia(
        reference.asset_id, reference.kind, path, media_type
    )
    return reference, resolved


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default=os.environ.get("RADIANCE_URL", "http://192.168.1.110:8000"))
    parser.add_argument("--api-key", default=os.environ.get("RADIANCE_API_KEY"))
    parser.add_argument("--list-models", action="store_true")
    parser.add_argument("--model")
    parser.add_argument("--prompt", default="")
    parser.add_argument("--generate", action="store_true")
    parser.add_argument("--video", action="store_true")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--reference", action="append", default=[], metavar="KIND:PATH")
    parser.add_argument("--poll-interval", type=float, default=2.0)
    parser.add_argument("--max-polls", type=int, default=120)
    return parser


async def _run(args: argparse.Namespace) -> int:
    async with RadianceClient(args.url, api_key=args.api_key) as client:
        if args.list_models:
            _print_json(await client.list_models())
            if not args.model:
                return 0
        if not args.model:
            raise ValueError("--model is required unless only --list-models is used")

        manifest = await client.get_capabilities(args.model)
        _print_json(
            {
                "model": manifest.model,
                "schema_version": manifest.schema_version,
                "capabilities": manifest.capabilities,
                "parameters": manifest.parameters,
            }
        )
        if not args.generate:
            return 0

        references_and_media = [_reference(value) for value in args.reference]
        request = RadianceGenerationRequest(
            model=args.model,
            prompt=args.prompt,
            operation="video" if args.video else "image",
            references=tuple(item[0] for item in references_and_media),
            resolved_media=tuple(item[1] for item in references_and_media),
        )
        _print_json(
            {
                "request": {
                    "model": request.model,
                    "prompt": request.prompt,
                    "operation": request.operation,
                    "references": request.references,
                    "media": [
                        {"asset_id": item.asset_id, "path": str(item.path)}
                        for item in request.resolved_media
                    ],
                }
            }
        )

        if not args.video:
            events = [event async for event in client.generate_image(request)]
            for event in events:
                _print_json({"image_event": event})
            if args.output:
                args.output.parent.mkdir(parents=True, exist_ok=True)
                args.output.write_text(
                    json.dumps(events, default=_json_default, indent=2), encoding="utf-8"
                )
            return 0

        job = await client.create_video(request)
        _print_json({"video_job": job})
        for _ in range(args.max_polls):
            if job.status in _TERMINAL_JOB_STATES:
                break
            await asyncio.sleep(args.poll_interval)
            job = await client.get_video(job.id)
            _print_json({"video_job": job})
            if job.status in _TERMINAL_JOB_STATES:
                break
        else:
            if job.status not in _TERMINAL_JOB_STATES:
                raise TimeoutError(f"video job {job.id} did not finish within {args.max_polls} polls")
        if job.status not in {"completed", "succeeded"}:
            raise RuntimeError(f"video job {job.id} ended with status {job.status!r}")
        if args.output is None:
            raise ValueError("--output is required for a completed video download")
        destination = await client.download_video(job.id, args.output)
        _print_json({"downloaded": destination})
        return 0


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    try:
        return asyncio.run(_run(args))
    except (httpx.HTTPError, OSError, RuntimeError, TimeoutError, ValueError) as exc:
        print(f"Radiance validation failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
