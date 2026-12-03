"""Temporal workflow and activities for OpenStack Glance image management."""

import asyncio
from datetime import timedelta
from pathlib import Path
from typing import Any

from temporalio import activity, workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ApplicationError

_CHUNK_BYTES = 1024 * 1024


def _download_to_temp(source_url: str, internal_token: str | None) -> tuple[Path, int]:
    import os
    import tempfile
    import requests

    headers = {"User-Agent": "cloud-orchestrator/1.0"}
    if internal_token:
        headers["X-Internal-Token"] = internal_token
    fd, raw_path = tempfile.mkstemp(prefix="img-os-", suffix=".img")
    tmp_path = Path(raw_path)
    total = 0
    try:
        with os.fdopen(fd, "wb") as out, requests.get(
            source_url, headers=headers, stream=True, timeout=(30, 600)
        ) as resp:
            resp.raise_for_status()
            for chunk in resp.iter_content(chunk_size=_CHUNK_BYTES):
                if chunk:
                    out.write(chunk)
                    total += len(chunk)
        return tmp_path, total
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def _import_glance_sync(payload: dict[str, Any]) -> dict[str, Any]:
    from . import client
    from .errors import NonRetryableError

    glance_name = str(payload["glance_name"]).strip()
    source_url = str(payload["source_url"])
    disk_format = str(payload.get("disk_format") or "qcow2")
    internal_token = payload.get("internal_token")
    if not glance_name:
        raise NonRetryableError("GLANCE_NAME_MISSING")

    existing = [
        img for img in client.get("image", "/images", params={"name": glance_name}).get("images", [])
        if img.get("name") == glance_name and img.get("status") != "deleted"
    ]
    if existing:
        raise NonRetryableError("GLANCE_IMAGE_EXISTS", f"Ya existe '{glance_name}' en Glance")

    tmp_path, total_bytes = _download_to_temp(source_url, internal_token)
    file_mb = max(1, (total_bytes + 1024 * 1024 - 1) // (1024 * 1024))
    image_id: str | None = None
    try:
        created = client.post(
            "image",
            "/images",
            {
                "name": glance_name,
                "disk_format": disk_format,
                "container_format": "bare",
                "visibility": "public",
            },
            expected=(201,),
        ).json()
        image_id = str(created["id"])
        client.forget_token()
        with open(tmp_path, "rb") as stream:
            client.request(
                "image",
                "PUT",
                f"/images/{image_id}/file",
                headers={"Content-Type": "application/octet-stream"},
                data=stream,
                expected=(204,),
                timeout=(30, 600),
            )
        return {"glance_id": image_id, "name": glance_name, "file_mb": file_mb}
    except Exception:
        if image_id:
            try:
                client.delete("image", f"/images/{image_id}")
            except Exception:
                pass
        raise
    finally:
        tmp_path.unlink(missing_ok=True)


def _delete_glance_sync(payload: dict[str, Any]) -> dict[str, Any]:
    from . import client

    glance_name = str(payload["glance_name"]).strip()
    matches = [
        img for img in client.get("image", "/images", params={"name": glance_name}).get("images", [])
        if img.get("name") == glance_name
    ]
    deleted_ids: list[str] = []
    for img in matches:
        img_id = str(img["id"])
        if client.delete("image", f"/images/{img_id}"):
            deleted_ids.append(img_id)
    return {"name": glance_name, "deleted_ids": deleted_ids}


def _list_glance_sync() -> dict[str, Any]:
    from . import client

    images = client.get("image", "/images").get("images", [])
    return {
        "images": [
            {"id": img.get("id"), "name": img.get("name"), "status": img.get("status"), "size": img.get("size")}
            for img in images
        ]
    }


@activity.defn(name="openstack_image_op")
async def openstack_image_op(op: str, payload: dict[str, Any]) -> Any:
    from .errors import NonRetryableError, RetryableError

    try:
        if op == "import":
            return await asyncio.to_thread(_import_glance_sync, payload)
        if op == "delete":
            return await asyncio.to_thread(_delete_glance_sync, payload)
        if op == "list":
            return await asyncio.to_thread(_list_glance_sync)
        raise NonRetryableError("INVALID_OP", f"Unsupported op: {op}")
    except RetryableError as exc:
        raise ApplicationError(str(exc), type=exc.code, non_retryable=False) from exc
    except NonRetryableError as exc:
        raise ApplicationError(str(exc), type=exc.code, non_retryable=True) from exc


@workflow.defn(name="OpenStackImageWorkflow")
class OpenStackImageWorkflow:
    @workflow.run
    async def run(self, op: str, payload: dict[str, Any]) -> Any:
        timeout_s = 900 if op == "import" else 60
        return await workflow.execute_activity(
            "openstack_image_op",
            args=[op, payload],
            start_to_close_timeout=timedelta(seconds=timeout_s),
            retry_policy=RetryPolicy(
                maximum_attempts=2 if op != "import" else 1,
                initial_interval=timedelta(seconds=1),
                maximum_interval=timedelta(seconds=5),
            ),
        )
