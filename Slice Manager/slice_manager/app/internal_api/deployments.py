from typing import Annotated, Any
from uuid import UUID

import asyncpg
from fastapi import APIRouter, Depends, HTTPException, Query

from contracts.registry import (
    ApprovalState,
    CommitDestroy,
    CommitUpdate,
    DeploymentContext,
    FinishDeployment,
    RoundFacts,
    RoundFactsResult,
    SliceRuntime,
    StartDeployment,
)
from contracts.servers import ServerHost
from slice_manager.app.api.dependencies import get_pool, get_slice_service, require_internal_service
from slice_manager.app.api.security import list_active_security_rules
from slice_manager.app.domain.slice_service import SliceService

router = APIRouter(dependencies=[Depends(require_internal_service)])


@router.get("/deployments/{deployment_id}/plan", response_model=DeploymentContext)
async def get_plan(
    deployment_id: int,
    service: Annotated[SliceService, Depends(get_slice_service)],
) -> DeploymentContext:
    return await service.get_plan(deployment_id)


@router.get("/slices/{slice_id}/server-directory")
async def get_server_directory(
    slice_id: int,
    service: Annotated[SliceService, Depends(get_slice_service)],
) -> list[ServerHost]:
    return await service.get_server_directory(slice_id)


@router.get("/slices/{slice_id}/runtime", response_model=SliceRuntime)
async def get_slice_runtime(
    slice_id: int,
    service: Annotated[SliceService, Depends(get_slice_service)],
    node_ids: Annotated[list[UUID] | None, Query()] = None,
) -> SliceRuntime:
    return await service.get_slice_runtime(slice_id, node_ids)


@router.post("/deployments/{deployment_id}/inventory", status_code=204)
async def create_inventory(
    deployment_id: int,
    service: Annotated[SliceService, Depends(get_slice_service)],
) -> None:
    await service.create_inventory(deployment_id)


@router.post("/deployments/{deployment_id}/inventory/commit", status_code=204)
async def commit_inventory(
    deployment_id: int,
    service: Annotated[SliceService, Depends(get_slice_service)],
) -> None:
    await service.commit_inventory(deployment_id)


@router.post("/deployments/{deployment_id}/destroy/commit", status_code=204)
async def commit_destroy(
    deployment_id: int,
    body: CommitDestroy,
    service: Annotated[SliceService, Depends(get_slice_service)],
) -> None:
    await service.commit_destroy(deployment_id, body)


@router.post("/deployments/{deployment_id}/update/commit", status_code=204)
async def commit_update(
    deployment_id: int,
    body: CommitUpdate,
    service: Annotated[SliceService, Depends(get_slice_service)],
) -> None:
    await service.commit_update(deployment_id, body)


@router.get(
    "/deployments/{deployment_id}/approval",
    response_model=ApprovalState,
)
async def get_approval_state(
    deployment_id: int,
    service: Annotated[SliceService, Depends(get_slice_service)],
) -> ApprovalState:
    return await service.get_approval_state(deployment_id)


@router.post("/deployments/{deployment_id}/start", status_code=204)
async def start_deployment(
    deployment_id: int,
    body: StartDeployment,
    service: Annotated[SliceService, Depends(get_slice_service)],
) -> None:
    await service.start_deployment(deployment_id, body)


@router.post(
    "/deployments/{deployment_id}/rounds/{round_num}/facts",
    response_model=RoundFactsResult,
)
async def record_round_facts(
    deployment_id: int,
    round_num: int,
    body: RoundFacts,
    service: Annotated[SliceService, Depends(get_slice_service)],
) -> RoundFactsResult:
    if body.round_num != round_num:
        raise HTTPException(status_code=422, detail="round number does not match payload")
    return await service.record_round_facts(deployment_id, body)


@router.post("/deployments/{deployment_id}/finish", status_code=204)
async def finish_deployment(
    deployment_id: int,
    body: FinishDeployment,
    service: Annotated[SliceService, Depends(get_slice_service)],
) -> None:
    await service.finish_deployment(deployment_id, body)


@router.get("/security-rules")
async def get_active_security_rules(
    pool: Annotated[asyncpg.Pool, Depends(get_pool)],
) -> list[dict[str, Any]]:
    return await list_active_security_rules(pool)
