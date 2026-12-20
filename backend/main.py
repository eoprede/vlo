import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import List

from fastapi import FastAPI, HTTPException
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from config import (
    PROJECTS_ROOT,
    CORS_ALLOW_ORIGINS,
    CORS_ALLOW_ORIGIN_REGEX,
)
from models import ProjectCreateRequest, ProjectResponse, AssetResponse, ProjectUpdateRequest
from routers.app_lifecycle import router as app_lifecycle_router
from routers.app_settings import (
    build_public_settings_payload,
    router as app_settings_router,
)
from routers.downloads import router as downloads_router
from routers.extensions import (
    get_extension_services,
    router as extensions_router,
)
from routers.generation_delivery import router as generation_delivery_router
from routers.radiance import router as radiance_router
from routers.runtime_capabilities import router as runtime_capabilities_router
from routers.workflows import router as workflows_router
from routers.sam2 import router as sam2_router
from routers.sam_audio import router as sam_audio_router
from routers.beats import router as beats_router
from services.ai_models.capabilities.install_jobs import (
    shutdown_runtime_capability_install_jobs,
)
from services.ai_models.capabilities.load_probes import (
    shutdown_runtime_capability_probe_jobs,
)
from services.ai_models.health import app_status_providers
from services.gen_pipeline.prepared_media import sweep_prepared_media
from services.hardware import detect_local_vram
from services.legacy_core import project_service
from services.legacy_core.project_service import get_project_path_by_id
from services.model_work import get_model_work_coordinator
from services.radiance.provider import close_radiance_provider, get_radiance_provider
from services.sam_audio import sam_audio_service
from web_media_types import guess_web_media_type


@asynccontextmanager
async def application_lifespan(application: FastAPI):
    runtime = get_extension_services().backend_runtime
    try:
        # Prepared-media groups are a submission-time accelerator, not state
        # anything depends on. A backend that stopped mid-batch leaves its bytes
        # behind with nothing scheduled to collect them, so retire them here.
        try:
            sweep_prepared_media()
        except Exception:
            logging.getLogger(__name__).warning(
                "Failed to sweep retained prepared media", exc_info=True
            )

        # Radiance requests are interrupted rather than recovered. Native
        # model-work admission can open as soon as the process has started;
        # there is no legacy provider occupancy to reconstruct.
        get_model_work_coordinator().mark_ready()
        await runtime.start(application)
        get_radiance_provider().generation_queue.interrupt_unfinished()
        yield
    finally:
        try:
            await shutdown_runtime_capability_probe_jobs()
        finally:
            try:
                await shutdown_runtime_capability_install_jobs()
            finally:
                try:
                    await sam_audio_service.shutdown_jobs()
                finally:
                    try:
                        await runtime.stop()
                    finally:
                        await close_radiance_provider()


app = FastAPI(lifespan=application_lifespan)

app.include_router(sam2_router)
app.include_router(sam_audio_router)
app.include_router(beats_router)
app.include_router(downloads_router)
app.include_router(generation_delivery_router)
app.include_router(radiance_router)
app.include_router(extensions_router)
app.include_router(app_settings_router)
app.include_router(runtime_capabilities_router)
app.include_router(workflows_router)
app.include_router(app_lifecycle_router)


BASE_DIR = Path(__file__).resolve().parent.parent
PROJECTS_DIR = PROJECTS_ROOT
FRONTEND_DIST_DIR = BASE_DIR / "frontend" / "dist"
FRONTEND_INDEX_FILE = FRONTEND_DIST_DIR / "index.html"

app.mount("/static", StaticFiles(directory=str(PROJECTS_DIR)), name="static")

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ALLOW_ORIGINS,
    allow_origin_regex=CORS_ALLOW_ORIGIN_REGEX,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# Serve the projects folder statically so the frontend can play videos
# URL will be: http://localhost:6332/static/<project_id>/<filename>
@app.get("/projects/{project_id}/assets/{filename}")
async def get_asset(project_id: str, filename: str):
    try:
        project_path = get_project_path_by_id(project_id)
        asset_file = project_path / "assets" / filename

        if not asset_file.exists():
            raise HTTPException(status_code=404, detail="Asset not found")

        return FileResponse(asset_file)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Project not found")


@app.post("/projects", response_model=ProjectResponse)
def create_project(request: ProjectCreateRequest):
    try:
        result = project_service.create_project_structure(
            request.id, request.title, request.created_at
        )
        return {
            "id": request.id,
            "title": request.title,
            "root_path": result["path"],
        }
    except FileExistsError as e:
        raise HTTPException(status_code=409, detail=str(e))


@app.patch("/projects/{project_id}")
def update_project(project_id: str, request: ProjectUpdateRequest):
    try:
        result = project_service.update_project_title(project_id, request.title)
        return result
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Project not found")
    except OSError as e:
        raise HTTPException(status_code=409, detail=str(e))


@app.get("/projects/{project_id}")
def get_project_details(project_id: str):
    try:
        # Reuses what already exists: project_service resolves the project path.
        project_path = project_service.get_project_path_by_id(project_id)
        return {"id": project_id, "exists": True}
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Project not found")


@app.get("/projects/{project_id}/assets", response_model=List[AssetResponse])
def get_project_assets(project_id: str):
    """
    Returns the asset catalog.
    """
    try:
        return project_service.get_project_assets(project_id)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Project not found")


@app.get("/app/status")
async def get_app_status():
    frontend_build_present = FRONTEND_INDEX_FILE.exists()
    app_mode = "production" if frontend_build_present else "development"
    vram_info = await run_in_threadpool(detect_local_vram)

    # Legacy status fields are derived from the runtime-capability registry.
    ai_statuses = {
        provider.response_key: provider.to_app_status()
        for provider in app_status_providers()
    }
    settings_payload = build_public_settings_payload(vram_info)

    return {
        "backend": {
            "status": "ok",
            "mode": app_mode,
            "frontendBuildPresent": frontend_build_present,
        },
        "settings": settings_payload["settings"],
        "hardware": settings_payload["hardware"],
        "recommendations": settings_payload["recommendations"],
        **ai_statuses,
    }


def _resolve_frontend_file(full_path: str) -> Path | None:
    if not FRONTEND_INDEX_FILE.exists():
        return None

    normalized = full_path.lstrip("/")
    if not normalized:
        return FRONTEND_INDEX_FILE

    candidate = (FRONTEND_DIST_DIR / normalized).resolve()
    dist_root = FRONTEND_DIST_DIR.resolve()
    if dist_root not in candidate.parents:
        return None
    if candidate.is_file():
        return candidate
    return FRONTEND_INDEX_FILE


def _frontend_file_response(file_path: Path) -> FileResponse:
    # The type must not come from the host's mimetypes table: a Windows
    # registry mapping .js to text/plain stops the module bundles executing.
    return FileResponse(file_path, media_type=guess_web_media_type(file_path))


if FRONTEND_INDEX_FILE.exists():
    @app.get("/", include_in_schema=False)
    async def serve_frontend_index():
        return _frontend_file_response(FRONTEND_INDEX_FILE)

    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_frontend_app(full_path: str):
        file_path = _resolve_frontend_file(full_path)
        if file_path is None:
            raise HTTPException(status_code=404, detail="Not found")
        return _frontend_file_response(file_path)
