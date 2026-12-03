"""Admin API endpoints for platform-independent VM image import and storage cleanup."""

import asyncio
import os
import re
import secrets
from pathlib import Path
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field

from slice_manager.app.api.dependencies import get_pool
from slice_manager.app.config import Settings, get_settings
from slice_manager.app.domain.errors import WorkflowStartError
from slice_manager.app.internal_api.images import STAGING_DIR

router = APIRouter(tags=["Imágenes"])

PlatformTarget = Literal["linux", "openstack", "both"]
DiskFormat = Literal["qcow2", "raw"]
_SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$")


def _require_admin(request: Request) -> None:
    if getattr(request.state, "user_role", None) != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Solo el rol ADMIN puede gestionar imágenes",
        )


def _workflow_client(request: Request):
    wc = getattr(request.app.state, "temporal_workflow_client", None)
    if wc is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Temporal client is unavailable",
        )
    return wc


def _safe_ref(value: str) -> str:
    clean = Path(value.strip()).name
    if not clean or "/" in value or "\\" in value or not _SAFE_NAME_RE.match(clean):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Referencia de archivo inválida (usa solo letras, números, ., _, -)",
        )
    return clean


def _parse_server_ids(raw: str | None) -> list[int] | None:
    if not raw or not raw.strip():
        return None
    out: list[int] = []
    for part in raw.split(","):
        p = part.strip()
        if not p:
            continue
        if not p.isdecimal():
            raise HTTPException(status_code=422, detail="server_ids inválidos")
        out.append(int(p))
    return out or None


async def _linux_hosts(
    pool: asyncpg.Pool, selected_ids: list[int] | None = None
) -> list[dict[str, Any]]:
    rows = await pool.fetch(
        """
        SELECT srv.id, host(srv.ip_serv)::text AS ip, srv.ssh_port,
               srv.zona_id, zd.nombre AS zona_nombre, srv.total_disk_mb
        FROM slices.servidor AS srv
        JOIN slices.zona_disponibilidad AS zd ON zd.id = srv.zona_id
        JOIN slices.cluster AS cl ON cl.id = zd.cluster_id
        WHERE cl.nombre = 'linux' AND srv.estado = 'ACTIVE'
        ORDER BY srv.id
        """
    )
    hosts = [dict(r) for r in rows]
    if selected_ids:
        chosen = set(selected_ids)
        hosts = [h for h in hosts if h["id"] in chosen]
        if len(hosts) != len(chosen):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Uno o más servidores Linux seleccionados no existen o no están ACTIVE",
            )
    return hosts


async def _import_across_platforms(
    *,
    pool: asyncpg.Pool,
    wc: Any,
    settings: Settings,
    nombre: str,
    ruta_referencia: str,
    platform: PlatformTarget,
    cloud_init: bool,
    diskmb_size: int | None,
    disk_format: DiskFormat,
    source_url: str,
    internal_token: str | None,
    selected_server_ids: list[int] | None,
    fallback_mb: int = 2048,
) -> dict[str, Any]:
    nombre = nombre.strip()
    if len(nombre) < 2 or len(nombre) > 80:
        raise HTTPException(status_code=422, detail="El nombre debe tener entre 2 y 80 caracteres")
    ref = _safe_ref(ruta_referencia)

    existing = await pool.fetchrow(
        "SELECT id, estado FROM slices.image WHERE nombre = $1", nombre
    )
    if existing and existing["estado"] != "DELETED":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Ya existe una imagen '{nombre}' en el catálogo",
        )

    use_linux = platform in {"linux", "both"}
    use_os = platform in {"openstack", "both"}
    cluster_compatible = None if platform == "both" else (1 if use_linux else 2)

    linux_hosts: list[dict[str, Any]] = []
    if use_linux:
        linux_hosts = await _linux_hosts(pool, selected_server_ids)
        if not linux_hosts:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="No hay servidores Linux en estado ACTIVE para recibir la imagen",
            )

    tasks: dict[str, Any] = {}
    if use_linux:
        tasks["linux"] = wc.run_linux_image_op(
            "import",
            {
                "hosts": linux_hosts,
                "filename": ref,
                "source_url": source_url,
                "internal_token": internal_token,
            },
        )
    if use_os:
        tasks["openstack"] = wc.run_openstack_image_op(
            "import",
            {
                "glance_name": ref,
                "source_url": source_url,
                "disk_format": disk_format,
                "internal_token": internal_token,
            },
        )

    keys = list(tasks.keys())
    raw_results = await asyncio.gather(*tasks.values(), return_exceptions=True)
    outcomes = dict(zip(keys, raw_results))

    failed = {k: v for k, v in outcomes.items() if isinstance(v, BaseException)}
    if failed:
        # Roll back the platform that succeeded when importing for both.
        if "linux" in outcomes and not isinstance(outcomes["linux"], BaseException):
            try:
                await wc.run_linux_image_op("delete", {"hosts": linux_hosts, "filename": ref})
            except Exception:
                pass
        if "openstack" in outcomes and not isinstance(outcomes["openstack"], BaseException):
            try:
                await wc.run_openstack_image_op("delete", {"glance_name": ref})
            except Exception:
                pass
        detail = "; ".join(f"{k}: {err}" for k, err in failed.items())
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=detail)

    reported_mb = [
        int(res.get("file_mb", 0))
        for res in outcomes.values()
        if isinstance(res, dict) and res.get("file_mb")
    ]
    final_disk_mb = int(diskmb_size or (max(reported_mb) if reported_mb else fallback_mb))

    async with pool.acquire() as conn:
        async with conn.transaction():
            if existing:
                row = await conn.fetchrow(
                    """
                    UPDATE slices.image
                    SET cluster_compatible = $2,
                        ruta_referencia = $3,
                        diskmb_size = $4,
                        cloud_init = $5,
                        contador_refs = 0,
                        estado = 'ACTIVE'
                    WHERE id = $1
                    RETURNING id, nombre, cluster_compatible, ruta_referencia,
                              diskmb_size, cloud_init, contador_refs, estado
                    """,
                    existing["id"],
                    cluster_compatible,
                    ref,
                    final_disk_mb,
                    cloud_init,
                )
            else:
                row = await conn.fetchrow(
                    """
                    INSERT INTO slices.image
                        (nombre, cluster_compatible, ruta_referencia, diskmb_size, cloud_init, estado)
                    VALUES ($1, $2, $3, $4, $5, 'ACTIVE')
                    RETURNING id, nombre, cluster_compatible, ruta_referencia,
                              diskmb_size, cloud_init, contador_refs, estado
                    """,
                    nombre,
                    cluster_compatible,
                    ref,
                    final_disk_mb,
                    cloud_init,
                )
    return {"image": dict(row), "results": outcomes}


class ImageUrlImportRequest(BaseModel):
    nombre: str = Field(min_length=2, max_length=80)
    source_url: str = Field(min_length=8, max_length=1000)
    ruta_referencia: str = Field(min_length=2, max_length=120)
    platform: PlatformTarget = "both"
    cloud_init: bool = True
    diskmb_size: int | None = Field(default=None, ge=64, le=512000)
    disk_format: DiskFormat = "qcow2"
    server_ids: list[int] | None = None


@router.get("/slices/images")
async def list_images_admin(
    request: Request,
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
) -> dict[str, Any]:
    _require_admin(request)
    rows = await pool.fetch(
        """
        SELECT i.id, i.nombre, i.cluster_compatible, i.ruta_referencia,
               i.diskmb_size, i.cloud_init, i.contador_refs, i.estado,
               COUNT(sn.id) FILTER (WHERE sn.estado_nodo <> 'DELETED')::int AS active_nodes
        FROM slices.image AS i
        LEFT JOIN slices.slice_nodo AS sn ON sn.imagen_id = i.id
        GROUP BY i.id
        ORDER BY i.id ASC
        """
    )
    hosts = await _linux_hosts(pool)
    return {"images": [dict(r) for r in rows], "linux_servers": hosts}


@router.get("/slices/images/storage")
async def inspect_linux_storage(
    request: Request,
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
) -> dict[str, Any]:
    _require_admin(request)
    hosts = await _linux_hosts(pool)
    if not hosts:
        return {"servers": []}
    wc = _workflow_client(request)
    try:
        storage = await wc.run_linux_image_op("storage", {"hosts": hosts})
    except WorkflowStartError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return {"servers": storage}


@router.post("/slices/images/import-file", status_code=status.HTTP_201_CREATED)
async def import_image_file(
    request: Request,
    nombre: Annotated[str, Query(min_length=2, max_length=80)],
    ruta_referencia: Annotated[str, Query(min_length=2, max_length=120)],
    platform: Annotated[PlatformTarget, Query()] = "both",
    cloud_init: Annotated[bool, Query()] = True,
    diskmb_size: Annotated[int | None, Query(ge=64, le=512000)] = None,
    disk_format: Annotated[DiskFormat, Query()] = "qcow2",
    server_ids: Annotated[str | None, Query()] = None,
    pool: Annotated[asyncpg.Pool, Depends(get_pool)] = None,
    settings: Annotated[Settings, Depends(get_settings)] = None,
) -> dict[str, Any]:
    _require_admin(request)
    ref = _safe_ref(ruta_referencia)
    selected_ids = _parse_server_ids(server_ids)
    STAGING_DIR.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(24)
    staging_path = STAGING_DIR / f"{token}.img"
    total_bytes = 0
    try:
        with open(staging_path, "wb") as out:
            async for chunk in request.stream():
                if chunk:
                    out.write(chunk)
                    total_bytes += len(chunk)
        if total_bytes == 0:
            raise HTTPException(status_code=400, detail="El archivo de imagen está vacío")

        self_url = os.getenv("SLICE_MANAGER_SELF_URL", "http://slice-manager:8000").rstrip("/")
        source_url = f"{self_url}/internal/images/staging/{token}"
        wc = _workflow_client(request)
        return await _import_across_platforms(
            pool=pool,
            wc=wc,
            settings=settings,
            nombre=nombre,
            ruta_referencia=ref,
            platform=platform,
            cloud_init=cloud_init,
            diskmb_size=diskmb_size,
            disk_format=disk_format,
            source_url=source_url,
            internal_token=settings.internal_service_token,
            selected_server_ids=selected_ids,
        )
    finally:
        staging_path.unlink(missing_ok=True)


@router.post("/slices/images/import-url", status_code=status.HTTP_201_CREATED)
async def import_image_url(
    body: ImageUrlImportRequest,
    request: Request,
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> dict[str, Any]:
    _require_admin(request)
    parsed = urlsplit(body.source_url.strip())
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise HTTPException(status_code=422, detail="URL inválida (solo http:// o https://)")
    wc = _workflow_client(request)
    return await _import_across_platforms(
        pool=pool,
        wc=wc,
        settings=settings,
        nombre=body.nombre,
        ruta_referencia=body.ruta_referencia,
        platform=body.platform,
        cloud_init=body.cloud_init,
        diskmb_size=body.diskmb_size,
        disk_format=body.disk_format,
        source_url=body.source_url.strip(),
        internal_token=None,
        selected_server_ids=body.server_ids,
    )


@router.delete("/slices/images/{image_id}")
async def delete_image(
    image_id: int,
    request: Request,
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
) -> dict[str, Any]:
    _require_admin(request)
    img = await pool.fetchrow(
        "SELECT id, nombre, cluster_compatible, ruta_referencia, estado FROM slices.image WHERE id = $1",
        image_id,
    )
    if img is None:
        raise HTTPException(status_code=404, detail="Imagen no encontrada")

    active_count = await pool.fetchval(
        """
        SELECT COUNT(*) FROM slices.slice_nodo
        WHERE imagen_id = $1 AND estado_nodo <> 'DELETED'
        """,
        image_id,
    )
    if active_count and active_count > 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"No se puede eliminar: hay {active_count} VM(s) usando esta imagen",
        )

    wc = _workflow_client(request)
    cc = img["cluster_compatible"]
    ref = img["ruta_referencia"]
    cleanup: dict[str, Any] = {}

    if cc in (None, 1):
        shared_linux = await pool.fetchval(
            """
            SELECT EXISTS (
                SELECT 1 FROM slices.image
                WHERE id <> $1 AND ruta_referencia = $2
                  AND estado = 'ACTIVE' AND (cluster_compatible IS NULL OR cluster_compatible = 1)
            )
            """,
            image_id,
            ref,
        )
        if shared_linux:
            cleanup["linux"] = {"skipped": "shared_reference_with_active_image"}
        else:
            hosts = await _linux_hosts(pool)
            if hosts:
                try:
                    cleanup["linux"] = await wc.run_linux_image_op(
                        "delete", {"hosts": hosts, "filename": ref}
                    )
                except WorkflowStartError as exc:
                    raise HTTPException(status_code=502, detail=str(exc)) from exc

    if cc in (None, 2):
        shared_os = await pool.fetchval(
            """
            SELECT EXISTS (
                SELECT 1 FROM slices.image
                WHERE id <> $1 AND ruta_referencia = $2
                  AND estado = 'ACTIVE' AND (cluster_compatible IS NULL OR cluster_compatible = 2)
            )
            """,
            image_id,
            ref,
        )
        if shared_os:
            cleanup["openstack"] = {"skipped": "shared_reference_with_active_image"}
        else:
            try:
                cleanup["openstack"] = await wc.run_openstack_image_op(
                    "delete", {"glance_name": ref}
                )
            except WorkflowStartError as exc:
                raise HTTPException(status_code=502, detail=str(exc)) from exc

    await pool.execute("UPDATE slices.image SET estado = 'DELETED' WHERE id = $1", image_id)
    return {"deleted_id": image_id, "nombre": img["nombre"], "cleanup": cleanup}


@router.post("/slices/images/purge-unused")
async def purge_unused_images(
    request: Request,
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
) -> dict[str, Any]:
    _require_admin(request)
    keep_rows = await pool.fetch(
        """
        SELECT DISTINCT i.ruta_referencia
        FROM slices.image AS i
        WHERE (i.cluster_compatible IS NULL OR i.cluster_compatible = 1)
          AND (
              i.estado = 'ACTIVE'
              OR EXISTS (
                  SELECT 1 FROM slices.slice_nodo AS sn
                  WHERE sn.imagen_id = i.id AND sn.estado_nodo <> 'DELETED'
              )
          )
        """
    )
    keep_files = [r["ruta_referencia"] for r in keep_rows]
    hosts = await _linux_hosts(pool)
    wc = _workflow_client(request)
    linux_res: dict[str, Any] = {"removed": [], "errors": []}
    if hosts:
        try:
            linux_res = await wc.run_linux_image_op(
                "purge", {"hosts": hosts, "keep_filenames": keep_files}
            )
        except WorkflowStartError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

    # Also clean Glance images belonging to DELETED catalog entries not shared with active images/VMs.
    os_purge_rows = await pool.fetch(
        """
        SELECT DISTINCT i.ruta_referencia
        FROM slices.image AS i
        WHERE i.estado = 'DELETED'
          AND (i.cluster_compatible IS NULL OR i.cluster_compatible = 2)
          AND NOT EXISTS (
              SELECT 1 FROM slices.image AS a
              WHERE a.ruta_referencia = i.ruta_referencia
                AND (a.cluster_compatible IS NULL OR a.cluster_compatible = 2)
                AND (
                    a.estado = 'ACTIVE'
                    OR EXISTS (
                        SELECT 1 FROM slices.slice_nodo AS sn
                        WHERE sn.imagen_id = a.id AND sn.estado_nodo <> 'DELETED'
                    )
                )
          )
        """
    )
    glance_removed: list[dict[str, Any]] = []
    for row in os_purge_rows:
        try:
            res = await wc.run_openstack_image_op("delete", {"glance_name": row["ruta_referencia"]})
            if res.get("deleted_ids"):
                glance_removed.append(res)
        except Exception:
            pass

    return {"linux": linux_res, "openstack_removed": glance_removed}
