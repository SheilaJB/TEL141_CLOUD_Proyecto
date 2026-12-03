from typing import Annotated, Any

import asyncpg
from fastapi import APIRouter, Body, Depends, HTTPException, Request, Response, status

from contracts.slices import (
    CreateSliceRequest,
    CreateVersionRequest,
    PlanPreview,
    SliceCreated,
    ValidationPreview,
    VersionCreated,
)
from slice_manager.app.api.dependencies import (
    get_current_user_id,
    get_pool,
    get_slice_lifecycle_service,
)
from slice_manager.app.domain.errors import WorkflowStartError
from slice_manager.app.domain.slice_lifecycle import SliceLifecycleService

router = APIRouter()


@router.post(
    "/slices",
    status_code=status.HTTP_201_CREATED,
    response_model=SliceCreated,
)
async def create_slice(
    body: CreateSliceRequest,
    user_id: Annotated[int, Depends(get_current_user_id)],
    service: Annotated[
        SliceLifecycleService, Depends(get_slice_lifecycle_service)
    ],
) -> SliceCreated:
    return await service.create_slice(user_id=user_id, request=body)


@router.post(
    "/slices/{slice_id}/versions",
    status_code=status.HTTP_201_CREATED,
    response_model=VersionCreated,
)
async def create_version(
    slice_id: int,
    user_id: Annotated[int, Depends(get_current_user_id)],
    service: Annotated[
        SliceLifecycleService, Depends(get_slice_lifecycle_service)
    ],
    body: CreateVersionRequest | None = Body(default=None),
) -> VersionCreated:
    return await service.create_version(
        slice_id=slice_id,
        user_id=user_id,
        request=body or CreateVersionRequest(),
    )


@router.put(
    "/slices/{slice_id}/versions/{version_number}",
    response_model=VersionCreated,
)
async def replace_version_spec(
    slice_id: int,
    version_number: int,
    spec: dict[str, Any],
    user_id: Annotated[int, Depends(get_current_user_id)],
    service: Annotated[
        SliceLifecycleService, Depends(get_slice_lifecycle_service)
    ],
) -> VersionCreated:
    return await service.replace_version_spec(
        slice_id=slice_id,
        version_number=version_number,
        user_id=user_id,
        spec=spec,
    )


@router.delete(
    "/slices/{slice_id}/versions/{version_number}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
)
async def delete_version(
    slice_id: int,
    version_number: int,
    user_id: Annotated[int, Depends(get_current_user_id)],
    service: Annotated[
        SliceLifecycleService, Depends(get_slice_lifecycle_service)
    ],
) -> Response:
    await service.delete_version(
        slice_id=slice_id,
        version_number=version_number,
        user_id=user_id,
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/slices/{slice_id}/versions/{version_number}/validate",
    response_model=ValidationPreview,
)
async def validate_version(
    slice_id: int,
    version_number: int,
    user_id: Annotated[int, Depends(get_current_user_id)],
    service: Annotated[
        SliceLifecycleService, Depends(get_slice_lifecycle_service)
    ],
) -> ValidationPreview:
    return await service.validate_version(
        slice_id=slice_id,
        version_number=version_number,
        user_id=user_id,
    )


@router.post(
    "/slices/{slice_id}/versions/{version_number}/plan",
    response_model=PlanPreview,
)
async def preview_version_plan(
    slice_id: int,
    version_number: int,
    user_id: Annotated[int, Depends(get_current_user_id)],
    service: Annotated[
        SliceLifecycleService, Depends(get_slice_lifecycle_service)
    ],
) -> PlanPreview:
    return await service.plan_version(
        slice_id=slice_id,
        version_number=version_number,
        user_id=user_id,
    )


@router.get("/slices/{slice_id}/nodes/{node_id}/console")
async def get_node_console(
    slice_id: int,
    node_id: str,
    request: Request,
    user_id: Annotated[int, Depends(get_current_user_id)],
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
) -> dict[str, Any]:
    row = await pool.fetchrow(
        """
        SELECT sl.id AS slice_id, sl.usuario_id, cl.nombre AS cluster_nombre,
               sn.id::text AS node_id, sn.name AS node_name, sn.estado_nodo
        FROM slices.slice_nodo AS sn
        JOIN slices.slice AS sl ON sl.id = sn.slice_id
        LEFT JOIN slices.zona_disponibilidad AS zd ON zd.id = sl.zona_id
        LEFT JOIN slices.cluster AS cl ON cl.id = zd.cluster_id
        WHERE sl.id = $1 AND sn.id::text = $2
        """,
        slice_id,
        node_id,
    )
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="VM no encontrada en este slice",
        )
    role = getattr(request.state, "user_role", "")
    if role not in {"admin", "operador"} and row["usuario_id"] != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="No autorizado para acceder a la consola de este slice",
        )
    if row["estado_nodo"] != "RUNNING":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="La VM debe estar en estado RUNNING para abrir su consola",
        )
    if (row["cluster_nombre"] or "").lower() != "openstack":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="La obtención dinámica de consola noVNC solo aplica a OpenStack",
        )

    workflow_client = getattr(request.app.state, "temporal_workflow_client", None)
    if workflow_client is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Temporal client is unavailable",
        )
    try:
        data = await workflow_client.get_openstack_console(
            slice_id=slice_id,
            node_id=node_id,
        )
    except WorkflowStartError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=str(exc),
        ) from exc

    return {
        "slice_id": slice_id,
        "node_id": row["node_id"],
        "node_name": row["node_name"],
        "cluster": row["cluster_nombre"],
        **data,
    }
