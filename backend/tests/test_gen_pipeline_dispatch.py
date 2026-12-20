import inspect

from services.gen_pipeline.context import BackendPipelineContext
from services.gen_pipeline.processors import build_backend_dispatch_processors


def test_legacy_dispatch_is_retired() -> None:
    assert build_backend_dispatch_processors(prompt_id_factory=lambda: "prompt") == []
    assert "comfyui_response" not in inspect.signature(BackendPipelineContext).parameters
