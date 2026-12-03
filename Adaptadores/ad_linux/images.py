"""Temporal workflow and activities for Linux base-image management."""

import asyncio
from datetime import timedelta
from pathlib import Path
from typing import Any

from temporalio import activity, workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ApplicationError

_CHUNK_BYTES = 1024 * 1024


def _safe_filename(filename: str) -> str:
    clean = Path(filename).name.strip()
    if not clean or clean in {".", ".."} or "/" in filename or "\\" in filename:
        raise ValueError("Invalid image filename")
    return clean


def _download_to_temp(source_url: str, internal_token: str | None) -> tuple[Path, int]:
    import os
    import tempfile
    import urllib.request

    headers = {"User-Agent": "cloud-orchestrator/1.0"}
    if internal_token:
        headers["X-Internal-Token"] = internal_token
    req = urllib.request.Request(source_url, headers=headers)
    fd, raw_path = tempfile.mkstemp(prefix="img-linux-", suffix=".img")
    tmp_path = Path(raw_path)
    total = 0
    try:
        with os.fdopen(fd, "wb") as out, urllib.request.urlopen(req, timeout=600) as resp:
            while True:
                chunk = resp.read(_CHUNK_BYTES)
                if not chunk:
                    break
                out.write(chunk)
                total += len(chunk)
        return tmp_path, total
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise


def _check_storage_sync(hosts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    from . import config, host

    base_dir = str(config.STORAGE_ROOT / "base")
    results: list[dict[str, Any]] = []
    for item in hosts:
        sid = int(item["id"])
        ip_addr = str(item["ip"])
        port = int(item["ssh_port"])
        try:
            addr = host.Endpoint(ip_addr, port)
            host.run(addr, ["mkdir", "-p", base_dir])
            df_out = host.run(addr, ["df", "-Pm", str(config.STORAGE_ROOT)])
            lines = [ln for ln in df_out.splitlines() if ln.strip()]
            total_mb, used_mb, free_mb = 0, 0, 0
            if len(lines) >= 2:
                parts = lines[-1].split()
                if len(parts) >= 4 and parts[1].isdigit() and parts[3].isdigit():
                    total_mb = int(parts[1])
                    used_mb = int(parts[2])
                    free_mb = int(parts[3])
            ls_out = host.run(addr, ["ls", "-1", base_dir])
            files = [ln.strip() for ln in ls_out.splitlines() if ln.strip()]
            results.append({
                "server_id": sid,
                "ip": ip_addr,
                "total_mb": total_mb,
                "used_mb": used_mb,
                "free_mb": free_mb,
                "files": files,
                "error": None,
            })
        except Exception as exc:
            results.append({
                "server_id": sid,
                "ip": ip_addr,
                "total_mb": 0,
                "used_mb": 0,
                "free_mb": 0,
                "files": [],
                "error": str(exc),
            })
    return results


def _import_image_sync(payload: dict[str, Any]) -> dict[str, Any]:
    from . import config, host

    hosts: list[dict[str, Any]] = payload["hosts"]
    if not hosts:
        raise ApplicationError("NO_TARGET_HOSTS", type="NO_TARGET_HOSTS", non_retryable=True)
    filename = _safe_filename(str(payload["filename"]))
    source_url = str(payload["source_url"])
    internal_token = payload.get("internal_token")

    tmp_path, total_bytes = _download_to_temp(source_url, internal_token)
    file_mb = max(1, (total_bytes + 1024 * 1024 - 1) // (1024 * 1024))
    base_dir = config.STORAGE_ROOT / "base"
    target_path = str(base_dir / filename)
    remote_tmp = f"/tmp/.upload-{filename}"
    uploaded: list[int] = []
    try:
        storage_info = {item["server_id"]: item for item in _check_storage_sync(hosts)}
        for item in hosts:
            sid = int(item["id"])
            info = storage_info.get(sid) or {}
            if info.get("error"):
                raise ApplicationError(
                    f"Host #{sid} unreachable: {info['error']}",
                    type="HOST_UNREACHABLE",
                    non_retryable=False,
                )
            if info.get("free_mb", 0) and info["free_mb"] < file_mb + 256:
                raise ApplicationError(
                    f"Espacio insuficiente en servidor #{sid} ({info['free_mb']} MB libres, requiere {file_mb} MB + margen)",
                    type="INSUFFICIENT_DISK",
                    non_retryable=True,
                )

        for item in hosts:
            sid = int(item["id"])
            addr = host.Endpoint(str(item["ip"]), int(item["ssh_port"]))
            host.upload(addr, tmp_path, remote_tmp)
            host.run(addr, ["mkdir", "-p", str(base_dir)])
            host.run(addr, ["mv", "-f", remote_tmp, target_path])
            host.run(addr, ["chmod", "0644", target_path])
            uploaded.append(sid)
        return {
            "filename": filename,
            "file_mb": file_mb,
            "uploaded_hosts": uploaded,
        }
    finally:
        tmp_path.unlink(missing_ok=True)


def _delete_image_sync(payload: dict[str, Any]) -> dict[str, Any]:
    from . import config, host

    hosts: list[dict[str, Any]] = payload["hosts"]
    filename = _safe_filename(str(payload["filename"]))
    target_path = str(config.STORAGE_ROOT / "base" / filename)
    deleted_hosts: list[int] = []
    errors: list[str] = []
    for item in hosts:
        sid = int(item["id"])
        try:
            addr = host.Endpoint(str(item["ip"]), int(item["ssh_port"]))
            host.run(addr, ["rm", "-f", target_path])
            deleted_hosts.append(sid)
        except Exception as exc:
            errors.append(f"#{sid}: {exc}")
    return {"filename": filename, "deleted_hosts": deleted_hosts, "errors": errors}


def _purge_unused_sync(payload: dict[str, Any]) -> dict[str, Any]:
    from . import config, host

    hosts: list[dict[str, Any]] = payload["hosts"]
    keep = {_safe_filename(str(name)) for name in payload.get("keep_filenames", [])}
    base_dir = config.STORAGE_ROOT / "base"
    removed: list[dict[str, Any]] = []
    errors: list[str] = []
    for item in hosts:
        sid = int(item["id"])
        try:
            addr = host.Endpoint(str(item["ip"]), int(item["ssh_port"]))
            ls_out = host.run(addr, ["ls", "-1", str(base_dir)])
            for fname in [ln.strip() for ln in ls_out.splitlines() if ln.strip()]:
                if fname not in keep:
                    host.run(addr, ["rm", "-f", str(base_dir / fname)])
                    removed.append({"server_id": sid, "filename": fname})
        except Exception as exc:
            errors.append(f"#{sid}: {exc}")
    return {"removed": removed, "errors": errors}


@activity.defn(name="linux_image_op")
async def linux_image_op(op: str, payload: dict[str, Any]) -> Any:
    if op == "storage":
        return await asyncio.to_thread(_check_storage_sync, payload["hosts"])
    if op == "import":
        return await asyncio.to_thread(_import_image_sync, payload)
    if op == "delete":
        return await asyncio.to_thread(_delete_image_sync, payload)
    if op == "purge":
        return await asyncio.to_thread(_purge_unused_sync, payload)
    raise ApplicationError(f"Unsupported linux image op: {op}", type="INVALID_OP", non_retryable=True)


@workflow.defn(name="LinuxImageWorkflow")
class LinuxImageWorkflow:
    @workflow.run
    async def run(self, op: str, payload: dict[str, Any]) -> Any:
        timeout_s = 900 if op == "import" else 60
        return await workflow.execute_activity(
            "linux_image_op",
            args=[op, payload],
            start_to_close_timeout=timedelta(seconds=timeout_s),
            retry_policy=RetryPolicy(
                maximum_attempts=2 if op != "import" else 1,
                initial_interval=timedelta(seconds=1),
                maximum_interval=timedelta(seconds=5),
            ),
        )
