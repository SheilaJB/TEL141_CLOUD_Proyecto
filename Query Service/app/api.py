import asyncio
from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, status

from app.db import get_db_pool
from app.dependencies import get_user_identity
from app.monitoring import (
    describe_workflow_summary,
    fetch_prometheus_snapshot,
    get_temporal_queues,
    get_workflow_timeline,
)
from app.repository import QueryRepository
from app.schemas import (
    ClusterCapacityMonitor,
    ClusterMetrics,
    DeploymentMonitorDetail,
    DeploymentMonitorItem,
    DeploymentStateCount,
    FlavorResponse,
    ImageResponse,
    MonitoringOverview,
    RequestSummary,
    ServerDetail,
    SliceSummary,
    SliceTopology,
    UserAdminView,
    UserIdentity,
    UserQuotaSummary,
    ZoneResponse,
)

router = APIRouter(tags=["Consultas de Estado y Catálogo"])


async def get_repo() -> QueryRepository:
    pool = await get_db_pool()
    return QueryRepository(pool)


# -----------------------------------------------------------------------------
# Catálogo común (Flavors, Imágenes, Zonas)
# -----------------------------------------------------------------------------

@router.get("/flavors", response_model=List[FlavorResponse])
async def list_flavors(
    active_only: bool = Query(True, description="Filtrar solo flavors activos"),
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    return await repo.list_flavors(active_only=active_only)


@router.get("/images", response_model=List[ImageResponse])
async def list_images(
    active_only: bool = Query(True, description="Filtrar solo imágenes activas"),
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    return await repo.list_images(active_only=active_only)


@router.get("/zones", response_model=List[ZoneResponse])
async def list_zones(
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    is_admin = identity.role in {"admin", "operador"}
    return await repo.list_zones(
        service_level=identity.service_level,
        is_admin=is_admin,
    )


# -----------------------------------------------------------------------------
# Cuotas de usuario
# -----------------------------------------------------------------------------

@router.get("/quota/me", response_model=UserQuotaSummary)
async def get_my_quota(
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    return await repo.get_user_quota(user_id=identity.user_id)


@router.get("/quota/{user_id}", response_model=UserQuotaSummary)
async def get_user_quota_by_id(
    user_id: int,
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    if identity.role not in {"admin", "operador"} and identity.user_id != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="No autorizado para consultar la cuota de otro usuario.",
        )
    return await repo.get_user_quota(user_id=user_id)


# -----------------------------------------------------------------------------
# Consultas de Slices y Topología
# -----------------------------------------------------------------------------

@router.get("/slices", response_model=List[SliceSummary])
async def list_slices(
    estado: Optional[str] = Query(None, description="Filtrar por estado del slice"),
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    user_filter = identity.user_id if identity.role == "consumidor" else None
    return await repo.list_slices(user_id=user_filter, estado=estado)


@router.get("/slices/{slice_id}", response_model=SliceSummary)
async def get_slice(
    slice_id: int,
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    user_filter = identity.user_id if identity.role == "consumidor" else None
    slice_item = await repo.get_slice_detail(slice_id=slice_id, user_id=user_filter)
    if not slice_item:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Slice con ID {slice_id} no encontrado o no accesible.",
        )
    return slice_item


@router.get("/slices/{slice_id}/topology", response_model=SliceTopology)
async def get_slice_topology(
    slice_id: int,
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    user_filter = identity.user_id if identity.role == "consumidor" else None
    topology = await repo.get_slice_topology(slice_id=slice_id, user_id=user_filter)
    if not topology:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Topología del Slice {slice_id} no encontrada o no accesible.",
        )
    return topology


# -----------------------------------------------------------------------------
# Consultas de Solicitudes de Despliegue y Aprobaciones
# -----------------------------------------------------------------------------

@router.get("/requests", response_model=List[RequestSummary])
async def list_requests(
    estado: Optional[str] = Query(None, description="Filtrar por estado (PENDING, APPROVED, etc.)"),
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    user_filter = identity.user_id if identity.role == "consumidor" else None
    return await repo.list_requests(user_id=user_filter, estado=estado)


# -----------------------------------------------------------------------------
# Vistas exclusivas de Operador y Administrador
# -----------------------------------------------------------------------------

@router.get("/servers", response_model=List[ServerDetail])
async def list_servers(
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    if identity.role not in {"admin", "operador"}:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Acceso restringido a operadores o administradores.",
        )
    return await repo.list_servers()


@router.get("/users", response_model=List[UserAdminView])
async def list_users(
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    if identity.role not in {"admin", "operador"}:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Acceso restringido a operadores o administradores.",
        )
    return await repo.list_users()


@router.get("/metrics/overview", response_model=ClusterMetrics)
async def get_cluster_metrics(
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    if identity.role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Acceso exclusivo para rol administrador.",
        )
    return await repo.get_cluster_metrics()


def _require_admin(identity: UserIdentity) -> None:
    if identity.role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Acceso exclusivo para rol administrador.",
        )


@router.get("/monitoring/overview", response_model=MonitoringOverview)
async def get_monitoring_overview(
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    _require_admin(identity)
    db_data, (temporal_ok, queues), prom = await asyncio.gather(
        repo.get_zone_capacity_and_deployments(),
        get_temporal_queues(),
        fetch_prometheus_snapshot(),
    )
    dep_counts = [DeploymentStateCount(**item) for item in db_data["deployments_by_state"]]
    completed = sum(x.total for x in dep_counts if x.estado == "COMPLETED")
    finished = sum(x.total for x in dep_counts if x.estado not in {"PENDING", "IN_PROGRESS"})
    success_rate = round((completed / finished) * 100.0, 1) if finished > 0 else 0.0

    hosts = prom.get("hosts", [])
    zones_out: List[ClusterCapacityMonitor] = []
    for z in db_data["zones"]:
        z_hosts = [h for h in hosts if h.zona == z["zona"]]
        up_hosts = [h for h in z_hosts if h.up]
        real_cpu = round(sum(h.cpu_pct for h in up_hosts) / len(up_hosts), 1) if up_hosts else None
        real_ram = round(sum(h.ram_pct for h in up_hosts) / len(up_hosts), 1) if up_hosts else None
        real_disk = round(sum(h.disk_pct for h in up_hosts) / len(up_hosts), 1) if up_hosts else None
        vms_real = sum(h.vms_running for h in up_hosts) if up_hosts else None

        def pct(res: float, cap: float) -> float:
            return round((res / cap) * 100.0, 1) if cap > 0 else 0.0

        zones_out.append(
            ClusterCapacityMonitor(
                zona=z["zona"],
                cluster=z["cluster"],
                servers_total=z["servers_total"],
                servers_up=len(up_hosts),
                reserved_cpu_pct=pct(z["cpu_res"], z["cpu_cap"]),
                reserved_ram_pct=pct(z["ram_res"], z["ram_cap"]),
                reserved_disk_pct=pct(z["disk_res"], z["disk_cap"]),
                real_cpu_pct=real_cpu,
                real_ram_pct=real_ram,
                real_disk_pct=real_disk,
                vms_running_real=vms_real,
            )
        )

    return MonitoringOverview(
        prometheus_connected=bool(prom.get("connected")),
        temporal_connected=temporal_ok,
        targets=prom.get("targets", []),
        queues=queues,
        deployments_by_state=dep_counts,
        success_rate_pct=success_rate,
        public_ips_used=db_data["public_ips_used"],
        app_host=prom.get("app_host"),
        zones=zones_out,
        hosts=hosts,
        containers=prom.get("containers", []),
        openstack_apis=prom.get("openstack_apis", {}),
        alerts=prom.get("alerts", []),
    )


@router.get("/monitoring/deployments", response_model=List[DeploymentMonitorItem])
async def list_monitoring_deployments(
    estado: Optional[str] = Query(None, description="Filtrar por estado de despliegue"),
    limit: int = Query(30, ge=1, le=100),
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    _require_admin(identity)
    items = await repo.list_deployments_monitor(estado=estado, limit=limit)
    active = [item for item in items if item.workflow_id and item.estado in {"PENDING", "IN_PROGRESS"}]
    if active:
        live_list = await asyncio.gather(*(describe_workflow_summary(it.workflow_id or "") for it in active[:6]))
        for it, live in zip(active[:6], live_list):
            if live.get("connected"):
                it.run_id = live.get("run_id")
                it.temporal_status = live.get("status")
                it.current_activity = live.get("current_activity")
    return items


@router.get("/monitoring/deployments/{deployment_id}", response_model=DeploymentMonitorDetail)
async def get_monitoring_deployment_detail(
    deployment_id: int,
    repo: QueryRepository = Depends(get_repo),
    identity: UserIdentity = Depends(get_user_identity),
):
    _require_admin(identity)
    item = await repo.get_deployment_monitor(deployment_id)
    if item is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Deployment {deployment_id} no encontrado.",
        )
    live = await get_workflow_timeline(item.workflow_id) if item.workflow_id else {}
    data = item.model_dump()
    data.update(
        run_id=live.get("run_id"),
        temporal_status=live.get("status"),
        current_activity=live.get("current_activity"),
        temporal_connected=bool(live.get("connected")),
        pending_activities=live.get("pending", []),
        steps=live.get("steps", []),
    )
    return DeploymentMonitorDetail(**data)
