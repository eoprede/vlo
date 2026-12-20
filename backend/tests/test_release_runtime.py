import asyncio
from types import SimpleNamespace

import main


def test_backend_extension_runtime_follows_application_lifespan(monkeypatch):
    events: list[str] = []

    class Runtime:
        async def start(self, app):
            assert app is main.app
            events.append("extensions-start")

        async def stop(self):
            events.append("extensions-stop")

    class Services:
        backend_runtime = Runtime()

    async def no_op():
        return None

    async def close_radiance():
        events.append("radiance-close")

    async def shutdown_sam_audio():
        events.append("sam-audio-stop")

    monkeypatch.setattr(main, "get_extension_services", lambda: Services())
    monkeypatch.setattr(main, "close_radiance_provider", close_radiance)
    monkeypatch.setattr(main, "shutdown_runtime_capability_probe_jobs", no_op)
    monkeypatch.setattr(main, "shutdown_runtime_capability_install_jobs", no_op)
    monkeypatch.setattr(main.sam_audio_service, "shutdown_jobs", shutdown_sam_audio)
    monkeypatch.setattr(
        main,
        "get_radiance_provider",
        lambda: SimpleNamespace(
            generation_queue=SimpleNamespace(interrupt_unfinished=lambda: None)
        ),
    )

    async def run_lifespan():
        async with main.application_lifespan(main.app):
            events.append("application-running")

    asyncio.run(run_lifespan())

    assert events == [
        "extensions-start",
        "application-running",
        "sam-audio-stop",
        "extensions-stop",
        "radiance-close",
    ]
