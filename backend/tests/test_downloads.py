import asyncio

from routers import downloads
from services import download_service
from services.download_service import DownloadFileSpec, DownloadJob


def test_start_download_route_runs_inside_event_loop(monkeypatch, tmp_path):
    spec = DownloadFileSpec(
        url="https://example.com/sam2.1_hiera_small.pt",
        dest_path=str(tmp_path / "sam2.1_hiera_small.pt"),
        filename="sam2.1_hiera_small.pt",
    )

    monkeypatch.setattr(download_service, "_active_jobs", {})
    monkeypatch.setattr(download_service, "_active_destinations", {})
    monkeypatch.setattr(download_service, "_job_destinations", {})
    monkeypatch.setattr("routers.downloads.get_sam2_download_specs", lambda _model_key: [spec])
    monkeypatch.setattr(
        "routers.downloads.get_available_sam2_models",
        lambda: [{"key": "sam2.1_hiera_small", "label": "SAM2.1 Small"}],
    )
    monkeypatch.setattr(
        "routers.downloads.get_available_sam_audio_models",
        lambda: [],
    )

    def fake_start_download(
        label: str,
        files: list[DownloadFileSpec],
        auth_token: str | None = None,
    ) -> DownloadJob:
        asyncio.get_running_loop()
        return DownloadJob(job_id="job-1", label=label, files=files, auth_token=auth_token)

    monkeypatch.setattr("routers.downloads.download_service.start_download", fake_start_download)

    response = asyncio.run(
        downloads.start_download(
            downloads.StartDownloadRequest(
                modelType="sam2",
                modelKey="sam2.1_hiera_small",
            )
        )
    )

    assert response == {
        "jobId": "job-1",
        "label": "SAM2.1 Small",
        "status": "queued",
    }


def test_start_download_reuses_active_job_for_same_destinations(monkeypatch, tmp_path):
    monkeypatch.setattr(download_service, "_active_jobs", {})
    monkeypatch.setattr(download_service, "_active_destinations", {})
    monkeypatch.setattr(download_service, "_job_destinations", {})

    spec = DownloadFileSpec(
        url="https://example.com/sam2.1_hiera_small.pt",
        dest_path=str(tmp_path / "sam2.1_hiera_small.pt"),
        filename="sam2.1_hiera_small.pt",
    )

    class _FakeLoop:
        def create_task(self, coro):
            coro.close()
            return object()

    monkeypatch.setattr(download_service.asyncio, "get_running_loop", lambda: _FakeLoop())

    first_job = download_service.start_download("SAM2.1 Small", [spec])
    duplicate_job = download_service.start_download("SAM2.1 Small", [spec])

    assert duplicate_job is first_job
    assert duplicate_job.job_id == first_job.job_id


def test_find_active_jobs_for_paths_returns_only_in_flight_jobs(monkeypatch, tmp_path):
    monkeypatch.setattr(download_service, "_active_jobs", {})
    monkeypatch.setattr(download_service, "_active_destinations", {})
    monkeypatch.setattr(download_service, "_job_destinations", {})

    in_flight_path = tmp_path / "in_flight.bin"
    completed_path = tmp_path / "done.bin"
    untracked_path = tmp_path / "untracked.bin"

    in_flight = DownloadJob(
        job_id="job-in-flight",
        label="in-flight",
        files=[DownloadFileSpec(url="http://x", dest_path=str(in_flight_path), filename="in_flight.bin")],
        status="downloading",
    )
    completed = DownloadJob(
        job_id="job-done",
        label="done",
        files=[DownloadFileSpec(url="http://x", dest_path=str(completed_path), filename="done.bin")],
        status="complete",
    )
    download_service._active_jobs[in_flight.job_id] = in_flight
    download_service._active_jobs[completed.job_id] = completed
    download_service._active_destinations[str(in_flight_path.resolve())] = in_flight.job_id
    download_service._active_destinations[str(completed_path.resolve())] = completed.job_id

    result = download_service.find_active_jobs_for_paths(
        {str(in_flight_path), str(completed_path), str(untracked_path)}
    )

    assert result == {str(in_flight_path.resolve()): "job-in-flight"}


def test_list_available_models_includes_active_job_for_in_flight_destination(monkeypatch, tmp_path):
    sam2_dest = tmp_path / "sam2.1_hiera_small.pt"

    monkeypatch.setattr(
        "routers.downloads.get_available_sam2_models",
        lambda: [{"key": "sam2.1_hiera_small", "label": "SAM2.1 Small"}],
    )
    monkeypatch.setattr(
        "routers.downloads.get_available_sam_audio_models",
        lambda: [],
    )
    monkeypatch.setattr(
        "routers.downloads.get_sam2_download_specs",
        lambda _model_key: [
            DownloadFileSpec(
                url="https://example.com/sam2.1_hiera_small.pt",
                dest_path=str(sam2_dest),
                filename="sam2.1_hiera_small.pt",
            )
        ],
    )
    monkeypatch.setattr(
        download_service,
        "find_active_jobs_for_paths",
        lambda paths: {str(sam2_dest.resolve()): "job-active"},
    )

    response = downloads.list_available_models(None)

    assert response["sam2"] == [
        {
            "key": "sam2.1_hiera_small",
            "label": "SAM2.1 Small",
            "activeJobId": "job-active",
        }
    ]
    assert response["samAudio"] == []


def test_start_gated_sam_audio_download_requires_hf_token(monkeypatch, tmp_path):
    spec = DownloadFileSpec(
        url="https://huggingface.co/facebook/sam-audio-large-tv/resolve/main/checkpoint.pt",
        dest_path=str(tmp_path / "checkpoint.pt"),
        filename="checkpoint.pt",
    )

    monkeypatch.setattr(
        "routers.downloads.get_sam_audio_download_specs",
        lambda _model_key: [spec],
    )
    monkeypatch.setattr(
        "routers.downloads.get_available_sam_audio_models",
        lambda: [{"key": "sam-audio-large-tv", "label": "SAM-Audio Large TV"}],
    )
    monkeypatch.setattr(
        "routers.downloads.is_sam_audio_model_gated",
        lambda _model_key: True,
    )

    import pytest
    from fastapi import HTTPException

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(
            downloads.start_download(
                downloads.StartDownloadRequest(
                    modelType="sam-audio",
                    modelKey="sam-audio-large-tv",
                )
            )
        )

    assert exc_info.value.status_code == 400
    assert "gated" in exc_info.value.detail.lower()


def test_start_gated_sam_audio_download_forwards_token(monkeypatch, tmp_path):
    spec = DownloadFileSpec(
        url="https://huggingface.co/facebook/sam-audio-large-tv/resolve/main/checkpoint.pt",
        dest_path=str(tmp_path / "checkpoint.pt"),
        filename="checkpoint.pt",
    )
    seen: dict[str, str | None] = {}

    monkeypatch.setattr(
        "routers.downloads.get_sam_audio_download_specs",
        lambda _model_key: [spec],
    )
    monkeypatch.setattr(
        "routers.downloads.get_available_sam_audio_models",
        lambda: [{"key": "sam-audio-large-tv", "label": "SAM-Audio Large TV"}],
    )
    monkeypatch.setattr(
        "routers.downloads.is_sam_audio_model_gated",
        lambda _model_key: True,
    )

    def fake_start_download(
        label: str,
        files: list[DownloadFileSpec],
        auth_token: str | None = None,
    ) -> DownloadJob:
        del files
        seen["label"] = label
        seen["auth_token"] = auth_token
        return DownloadJob(job_id="job-sam-audio", label=label, files=[spec])

    monkeypatch.setattr("routers.downloads.download_service.start_download", fake_start_download)

    response = asyncio.run(
        downloads.start_download(
            downloads.StartDownloadRequest(
                modelType="sam-audio",
                modelKey="sam-audio-large-tv",
                hfToken="hf_token",
            )
        )
    )

    assert response["jobId"] == "job-sam-audio"
    assert seen == {
        "label": "SAM-Audio Large TV",
        "auth_token": "hf_token",
    }


def test_start_batch_enqueues_per_key_and_surfaces_errors(monkeypatch, tmp_path):
    monkeypatch.setattr(download_service, "_active_jobs", {})
    monkeypatch.setattr(download_service, "_active_destinations", {})
    monkeypatch.setattr(download_service, "_job_destinations", {})
    monkeypatch.setattr(download_service, "_pending_job_ids", [])

    monkeypatch.setattr(
        "routers.downloads.is_sam_audio_model_gated",
        lambda model_key: model_key == "gated-model",
    )

    def fake_specs(model_key):
        return [
            DownloadFileSpec(
                url=f"https://example.com/{model_key}",
                dest_path=str(tmp_path / model_key),
                filename=model_key,
            )
        ]

    monkeypatch.setattr("routers.downloads.get_sam_audio_download_specs", fake_specs)
    monkeypatch.setattr(
        "routers.downloads.get_available_sam_audio_models",
        lambda: [
            {"key": "model-a", "label": "Model A"},
            {"key": "model-b", "label": "Model B"},
            {"key": "gated-model", "label": "Gated Model"},
        ],
    )

    counter = {"n": 0}

    def fake_start_download(label, files, auth_token=None):
        asyncio.get_running_loop()
        counter["n"] += 1
        return DownloadJob(
            job_id=f"job-{counter['n']}",
            label=label,
            files=files,
            auth_token=auth_token,
            status="queued",
        )

    monkeypatch.setattr(
        "routers.downloads.download_service.start_download", fake_start_download
    )

    response = asyncio.run(
        downloads.start_batch_download(
            downloads.StartBatchRequest(
                modelType="sam-audio",
                modelKeys=["model-a", "model-b", "gated-model"],
                hfToken=None,
            )
        )
    )

    assert [job["modelKey"] for job in response["jobs"]] == ["model-a", "model-b"]
    assert all(job["status"] == "queued" for job in response["jobs"])
    assert response["errors"] == [
        {
            "modelKey": "gated-model",
            "message": (
                "This SAM-Audio model is gated on Hugging Face. Accept "
                "the license on the model repository and provide a "
                "Hugging Face access token to download it."
            ),
        }
    ]


def test_queue_runs_one_job_at_a_time_in_fifo_order(monkeypatch, tmp_path):
    """The worker should release the in-flight slot before the next job's
    semaphore acquire returns. Two jobs started back-to-back should run
    strictly serially."""
    monkeypatch.setattr(download_service, "_active_jobs", {})
    monkeypatch.setattr(download_service, "_active_destinations", {})
    monkeypatch.setattr(download_service, "_job_destinations", {})
    monkeypatch.setattr(download_service, "_pending_job_ids", [])
    monkeypatch.setattr(download_service, "_download_semaphore", None)

    started_order: list[str] = []
    completed_order: list[str] = []

    gate_a = asyncio.Event()
    gate_b = asyncio.Event()

    async def fake_execute(job):
        started_order.append(job.label)
        if job.label == "a":
            await gate_a.wait()
        else:
            await gate_b.wait()
        job.status = "complete"
        completed_order.append(job.label)

    monkeypatch.setattr(download_service, "_execute_download_job", fake_execute)

    async def scenario():
        spec_a = DownloadFileSpec(url="x", dest_path=str(tmp_path / "a"), filename="a")
        spec_b = DownloadFileSpec(url="x", dest_path=str(tmp_path / "b"), filename="b")
        job_a = download_service.start_download("a", [spec_a])
        job_b = download_service.start_download("b", [spec_b])
        await asyncio.sleep(0.05)
        assert started_order == ["a"], "second job ran before first finished"
        assert job_b.status == "queued"
        # queue_position is recomputed after each pending removal; b should be
        # ahead of an empty queue once a starts.
        gate_a.set()
        await asyncio.sleep(0.05)
        assert started_order == ["a", "b"]
        assert completed_order == ["a"]
        gate_b.set()
        await asyncio.sleep(0.05)
        assert completed_order == ["a", "b"]
        assert job_a.status == "complete"
        assert job_b.status == "complete"

    asyncio.run(scenario())


def test_cancelling_a_queued_job_settles_it_without_waiting_for_the_slot(
    monkeypatch, tmp_path
):
    """A queued job waits on the worker semaphore behind the in-flight job.
    Cancelling it must report "cancelled" and free its destination at once,
    not when the in-flight download eventually finishes."""
    monkeypatch.setattr(download_service, "_active_jobs", {})
    monkeypatch.setattr(download_service, "_active_destinations", {})
    monkeypatch.setattr(download_service, "_job_destinations", {})
    monkeypatch.setattr(download_service, "_pending_job_ids", [])
    monkeypatch.setattr(download_service, "_download_semaphore", None)

    started: list[str] = []
    gate_a = asyncio.Event()

    async def fake_execute(job):
        started.append(job.label)
        if job.label == "a":
            await gate_a.wait()
        job.status = "complete"

    monkeypatch.setattr(download_service, "_execute_download_job", fake_execute)

    async def scenario():
        spec_a = DownloadFileSpec(url="x", dest_path=str(tmp_path / "a"), filename="a")
        spec_b = DownloadFileSpec(url="x", dest_path=str(tmp_path / "b"), filename="b")
        job_a = download_service.start_download("a", [spec_a])
        job_b = download_service.start_download("b", [spec_b])
        await asyncio.sleep(0.05)
        assert job_b.status == "queued"

        assert download_service.cancel_job(job_b.job_id) is True
        assert job_b.status == "cancelled"
        assert download_service._pending_job_ids == []
        assert download_service.find_active_jobs_for_paths({str(tmp_path / "b")}) == {}

        # The same model can be queued again while "a" is still running.
        job_b_again = download_service.start_download("b", [spec_b])
        assert job_b_again is not job_b
        assert job_b_again.status == "queued"

        gate_a.set()
        await asyncio.sleep(0.05)
        assert job_a.status == "complete"
        assert job_b.status == "cancelled"
        assert job_b_again.status == "complete"
        assert started == ["a", "b"]

    asyncio.run(scenario())


def test_cancel_from_a_route_thread_notifies_on_the_loop_and_releases_destination(
    monkeypatch, tmp_path
):
    """The cancel route is synchronous, so cancel_job runs on a worker thread.
    Waking other jobs' progress streams (their queue positions shift) must be
    scheduled on the event loop — asyncio debug mode rejects a cross-thread
    Event.set() — and the cancelled job's destination must be released."""
    import threading

    monkeypatch.setattr(download_service, "_active_jobs", {})
    monkeypatch.setattr(download_service, "_active_destinations", {})
    monkeypatch.setattr(download_service, "_job_destinations", {})
    monkeypatch.setattr(download_service, "_pending_job_ids", [])
    monkeypatch.setattr(download_service, "_download_semaphore", None)

    gate_a = asyncio.Event()

    async def fake_execute(job):
        if job.label == "a":
            await gate_a.wait()
        job.status = "complete"

    monkeypatch.setattr(download_service, "_execute_download_job", fake_execute)

    async def scenario():
        specs = {
            label: DownloadFileSpec(
                url="x", dest_path=str(tmp_path / label), filename=label
            )
            for label in ("a", "b", "c")
        }
        download_service.start_download("a", [specs["a"]])
        job_b = download_service.start_download("b", [specs["b"]])
        job_c = download_service.start_download("c", [specs["c"]])
        await asyncio.sleep(0.05)
        assert job_c.queue_position == 1

        # An open progress stream for "c" is waiting on its event.
        job_c.progress_event.clear()
        waiter = asyncio.ensure_future(job_c.progress_event.wait())
        await asyncio.sleep(0)

        errors: list[BaseException] = []

        def cancel_from_route_thread():
            try:
                assert download_service.cancel_job(job_b.job_id) is True
            except BaseException as exc:  # noqa: BLE001 — surfaced below
                errors.append(exc)

        thread = threading.Thread(target=cancel_from_route_thread)
        thread.start()
        thread.join()

        assert errors == []
        assert job_b.status == "cancelled"
        assert download_service.find_active_jobs_for_paths({specs["b"].dest_path}) == {}
        assert job_c.queue_position == 0
        await asyncio.wait_for(waiter, timeout=1)

        gate_a.set()
        await asyncio.sleep(0.05)

    # Not asyncio.run(): on failure the waiter's wakeup is lost, and
    # asyncio.run's task cancellation at shutdown would then hang forever.
    loop = asyncio.new_event_loop()
    loop.set_debug(True)
    try:
        loop.run_until_complete(asyncio.wait_for(scenario(), timeout=5))
    finally:
        loop.close()
