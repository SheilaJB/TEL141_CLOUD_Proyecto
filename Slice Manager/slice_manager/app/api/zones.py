from typing import Annotated, Literal

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field, model_validator

from slice_manager.app.api.dependencies import get_pool

router = APIRouter(tags=["Zonas de Disponibilidad"])

ZoneStatus = Literal["ACTIVE", "MAINTENANCE", "DOWN"]


class _RatioMixin(BaseModel):
    cpu_allocation_ratio_default: float = Field(default=1.0, ge=1.0, le=20.0)
    cpu_allocation_ratio_limit: float = Field(default=1.5, ge=1.0, le=20.0)
    ram_allocation_ratio_default: float = Field(default=1.0, ge=1.0, le=20.0)
    ram_allocation_ratio_limit: float = Field(default=1.5, ge=1.0, le=20.0)
    disk_allocation_ratio_default: float = Field(default=1.0, ge=1.0, le=20.0)
    disk_allocation_ratio_limit: float = Field(default=1.5, ge=1.0, le=20.0)

    @model_validator(mode="after")
    def _check_limits(self) -> "_RatioMixin":
        for res in ("cpu", "ram", "disk"):
            d_val = getattr(self, f"{res}_allocation_ratio_default")
            l_val = getattr(self, f"{res}_allocation_ratio_limit")
            if l_val < d_val:
                raise ValueError(f"{res}_allocation_ratio_limit must be >= default")
        return self


class ZoneCreateRequest(_RatioMixin):
    nombre: str = Field(min_length=2, max_length=60)
    cluster_id: int = Field(ge=1)
    estado: ZoneStatus = "ACTIVE"
    nivel_ids: list[int] = Field(default_factory=lambda: [2])
    server_ids: list[int] = Field(default_factory=list)


class ZoneUpdateRequest(BaseModel):
    nombre: str | None = Field(default=None, min_length=2, max_length=60)
    estado: ZoneStatus | None = None
    cpu_allocation_ratio_default: float | None = Field(default=None, ge=1.0, le=20.0)
    cpu_allocation_ratio_limit: float | None = Field(default=None, ge=1.0, le=20.0)
    ram_allocation_ratio_default: float | None = Field(default=None, ge=1.0, le=20.0)
    ram_allocation_ratio_limit: float | None = Field(default=None, ge=1.0, le=20.0)
    disk_allocation_ratio_default: float | None = Field(default=None, ge=1.0, le=20.0)
    disk_allocation_ratio_limit: float | None = Field(default=None, ge=1.0, le=20.0)
    nivel_ids: list[int] | None = None
    server_ids: list[int] | None = None


def require_admin(request: Request) -> None:
    if getattr(request.state, "user_role", None) != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Solo el rol administrador puede definir o modificar zonas.",
        )


async def _validate_levels(conn: asyncpg.Connection, nivel_ids: list[int]) -> list[int]:
    clean = sorted(set(int(x) for x in nivel_ids))
    if not clean:
        return []
    found = await conn.fetch(
        "SELECT id FROM auth.nivel WHERE id = ANY($1::int[])",
        clean,
    )
    existing = {r["id"] for r in found}
    missing = [nid for nid in clean if nid not in existing]
    if missing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Niveles de servicio inexistentes: {missing}",
        )
    return clean


async def _validate_movable_servers(
    conn: asyncpg.Connection,
    server_ids: list[int],
    target_cluster_id: int,
    target_zone_id: int | None = None,
) -> list[int]:
    clean = sorted(set(int(x) for x in server_ids))
    if not clean:
        return []
    rows = await conn.fetch(
        """
        SELECT srv.id, srv.ip_serv::text AS ip, srv.zona_id, zd.cluster_id,
               (srv.vcpu_reserved > 0 OR srv.vram_mb_reserved > 0 OR srv.vdisk_mb_reserved > 0) AS has_res,
               EXISTS (
                   SELECT 1 FROM slices.slice_nodo sn
                   WHERE sn.server_id = srv.id AND sn.estado_nodo <> 'DELETED'
               ) AS has_nodes
        FROM slices.servidor srv
        LEFT JOIN slices.zona_disponibilidad zd ON zd.id = srv.zona_id
        WHERE srv.id = ANY($1::int[])
        FOR UPDATE OF srv
        """,
        clean,
    )
    by_id = {r["id"]: r for r in rows}
    missing = [sid for sid in clean if sid not in by_id]
    if missing:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Servidores no encontrados: {missing}",
        )
    for sid in clean:
        srv = by_id[sid]
        if target_zone_id is not None and srv["zona_id"] == target_zone_id:
            continue
        if srv["cluster_id"] is not None and srv["cluster_id"] != target_cluster_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"El servidor {sid} ({srv['ip']}) pertenece a otro cluster.",
            )
        if srv["has_res"] or srv["has_nodes"]:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"El servidor {sid} ({srv['ip']}) tiene VMs o reservas activas y no puede reasignarse.",
            )
    return clean


@router.post("/zones", status_code=status.HTTP_201_CREATED)
async def create_zone(
    body: ZoneCreateRequest,
    _: Annotated[None, Depends(require_admin)],
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
) -> dict:
    """Crea una zona de disponibilidad, permisos por nivel y asigna servidores libres del cluster."""
    nombre = body.nombre.strip()
    if not nombre:
        raise HTTPException(status_code=400, detail="El nombre de la zona es obligatorio.")

    async with pool.acquire() as conn:
        async with conn.transaction():
            cluster = await conn.fetchrow(
                "SELECT id FROM slices.cluster WHERE id = $1",
                body.cluster_id,
            )
            if not cluster:
                raise HTTPException(status_code=400, detail=f"Cluster {body.cluster_id} no existe.")

            dup = await conn.fetchrow(
                "SELECT id FROM slices.zona_disponibilidad WHERE LOWER(nombre) = LOWER($1)",
                nombre,
            )
            if dup:
                raise HTTPException(status_code=409, detail=f"Ya existe una zona llamada '{nombre}'.")

            levels = await _validate_levels(conn, body.nivel_ids)
            servers = await _validate_movable_servers(conn, body.server_ids, body.cluster_id)

            row = await conn.fetchrow(
                """
                INSERT INTO slices.zona_disponibilidad (
                    nombre, cluster_id, estado,
                    cpu_allocation_ratio_default, cpu_allocation_ratio_limit,
                    ram_allocation_ratio_default, ram_allocation_ratio_limit,
                    disk_allocation_ratio_default, disk_allocation_ratio_limit
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                RETURNING id, nombre, cluster_id, estado
                """,
                nombre,
                body.cluster_id,
                body.estado,
                round(body.cpu_allocation_ratio_default, 1),
                round(body.cpu_allocation_ratio_limit, 1),
                round(body.ram_allocation_ratio_default, 1),
                round(body.ram_allocation_ratio_limit, 1),
                round(body.disk_allocation_ratio_default, 1),
                round(body.disk_allocation_ratio_limit, 1),
            )
            zone_id = row["id"]

            for nid in levels:
                await conn.execute(
                    "INSERT INTO auth.nivel_accede_zona (nivel_id, zona_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
                    nid,
                    zone_id,
                )
            if servers:
                await conn.execute(
                    "UPDATE slices.servidor SET zona_id = $1 WHERE id = ANY($2::int[])",
                    zone_id,
                    servers,
                )

    return {**dict(row), "nivel_ids": levels, "server_ids": servers}


@router.patch("/zones/{zone_id}")
async def update_zone(
    zone_id: int,
    body: ZoneUpdateRequest,
    _: Annotated[None, Depends(require_admin)],
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
) -> dict:
    """Actualiza estado, ratios, permisos de nivel y servidores agregados a una zona existente."""
    async with pool.acquire() as conn:
        async with conn.transaction():
            current = await conn.fetchrow(
                "SELECT * FROM slices.zona_disponibilidad WHERE id = $1 FOR UPDATE",
                zone_id,
            )
            if not current:
                raise HTTPException(status_code=404, detail="Zona no encontrada.")

            new_name = body.nombre.strip() if body.nombre is not None else current["nombre"]
            if not new_name:
                raise HTTPException(status_code=400, detail="El nombre no puede quedar vacío.")
            if new_name.lower() != current["nombre"].lower():
                dup = await conn.fetchrow(
                    "SELECT id FROM slices.zona_disponibilidad WHERE LOWER(nombre) = LOWER($1) AND id <> $2",
                    new_name,
                    zone_id,
                )
                if dup:
                    raise HTTPException(status_code=409, detail=f"Ya existe otra zona llamada '{new_name}'.")

            cpu_d = body.cpu_allocation_ratio_default if body.cpu_allocation_ratio_default is not None else float(current["cpu_allocation_ratio_default"])
            cpu_l = body.cpu_allocation_ratio_limit if body.cpu_allocation_ratio_limit is not None else float(current["cpu_allocation_ratio_limit"])
            ram_d = body.ram_allocation_ratio_default if body.ram_allocation_ratio_default is not None else float(current["ram_allocation_ratio_default"])
            ram_l = body.ram_allocation_ratio_limit if body.ram_allocation_ratio_limit is not None else float(current["ram_allocation_ratio_limit"])
            dsk_d = body.disk_allocation_ratio_default if body.disk_allocation_ratio_default is not None else float(current["disk_allocation_ratio_default"])
            dsk_l = body.disk_allocation_ratio_limit if body.disk_allocation_ratio_limit is not None else float(current["disk_allocation_ratio_limit"])
            if cpu_l < cpu_d or ram_l < ram_d or dsk_l < dsk_d:
                raise HTTPException(status_code=400, detail="El ratio límite no puede ser menor que el valor por defecto.")

            updated = await conn.fetchrow(
                """
                UPDATE slices.zona_disponibilidad
                   SET nombre = $2,
                       estado = $3,
                       cpu_allocation_ratio_default = $4,
                       cpu_allocation_ratio_limit = $5,
                       ram_allocation_ratio_default = $6,
                       ram_allocation_ratio_limit = $7,
                       disk_allocation_ratio_default = $8,
                       disk_allocation_ratio_limit = $9
                 WHERE id = $1
                RETURNING id, nombre, cluster_id, estado
                """,
                zone_id,
                new_name,
                body.estado or current["estado"],
                round(cpu_d, 1),
                round(cpu_l, 1),
                round(ram_d, 1),
                round(ram_l, 1),
                round(dsk_d, 1),
                round(dsk_l, 1),
            )

            if body.nivel_ids is not None:
                levels = await _validate_levels(conn, body.nivel_ids)
                await conn.execute("DELETE FROM auth.nivel_accede_zona WHERE zona_id = $1", zone_id)
                for nid in levels:
                    await conn.execute(
                        "INSERT INTO auth.nivel_accede_zona (nivel_id, zona_id) VALUES ($1, $2)",
                        nid,
                        zone_id,
                    )

            if body.server_ids is not None:
                servers = await _validate_movable_servers(
                    conn,
                    body.server_ids,
                    current["cluster_id"],
                    target_zone_id=zone_id,
                )
                await conn.execute(
                    """
                    UPDATE slices.servidor
                       SET zona_id = NULL
                     WHERE zona_id = $1
                       AND NOT (id = ANY($2::int[]))
                       AND vcpu_reserved = 0
                       AND vram_mb_reserved = 0
                       AND vdisk_mb_reserved = 0
                       AND NOT EXISTS (
                           SELECT 1 FROM slices.slice_nodo sn
                           WHERE sn.server_id = slices.servidor.id
                             AND sn.estado_nodo <> 'DELETED'
                       )
                    """,
                    zone_id,
                    servers,
                )
                if servers:
                    await conn.execute(
                        "UPDATE slices.servidor SET zona_id = $1 WHERE id = ANY($2::int[])",
                        zone_id,
                        servers,
                    )

    return dict(updated)
