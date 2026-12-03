import asyncio
import os
import uuid
from datetime import timedelta
from typing import Any

from temporalio.client import Client
from temporalio.common import WorkflowIDReusePolicy
from temporalio.exceptions import TemporalError, WorkflowAlreadyStartedError

from contracts.queues import LINUX_QUEUE, OPENSTACK_QUEUE, ORCHESTRATOR_QUEUE
from slice_manager.app.config import Settings
from slice_manager.app.domain.errors import WorkflowStartError


def _failure_detail(exc: BaseException) -> str:
    cur: BaseException | None = exc
    for _ in range(4):
        cause = getattr(cur, "cause", None)
        if cause is None:
            break
        cur = cause
    return str(cur) or str(exc)


class TemporalWorkflowClient:
    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._client: Client | None = None
        self._connect_lock = asyncio.Lock()

    async def start_deploy(self, deployment_id: int, workflow_id: str) -> None:
        client = await self._get_client()
        try:
            await client.start_workflow(
                "DeployWorkflow",
                deployment_id,
                id=workflow_id,
                task_queue=self._settings.temporal_task_queue or ORCHESTRATOR_QUEUE,
                id_reuse_policy=WorkflowIDReusePolicy.REJECT_DUPLICATE,
            )
        except WorkflowAlreadyStartedError:
            return
        except (TemporalError, TimeoutError, OSError) as exc:
            raise WorkflowStartError("Temporal could not start the workflow") from exc

    async def start_destroy(self, deployment_id: int, workflow_id: str) -> None:
        client = await self._get_client()
        try:
            await client.start_workflow(
                "DestroyWorkflow",
                deployment_id,
                id=workflow_id,
                task_queue=self._settings.temporal_task_queue or ORCHESTRATOR_QUEUE,
                id_reuse_policy=WorkflowIDReusePolicy.REJECT_DUPLICATE,
            )
        except WorkflowAlreadyStartedError:
            return
        except (TemporalError, TimeoutError, OSError) as exc:
            raise WorkflowStartError("Temporal could not start the workflow") from exc

    async def start_update(self, deployment_id: int, workflow_id: str) -> None:
        client = await self._get_client()
        try:
            await client.start_workflow(
                "UpdateWorkflow",
                deployment_id,
                id=workflow_id,
                task_queue=self._settings.temporal_task_queue or ORCHESTRATOR_QUEUE,
                id_reuse_policy=WorkflowIDReusePolicy.REJECT_DUPLICATE,
            )
        except WorkflowAlreadyStartedError:
            return
        except (TemporalError, TimeoutError, OSError) as exc:
            raise WorkflowStartError("Temporal could not start the workflow") from exc

    async def signal_approval(
        self,
        workflow_id: str,
        approved: bool,
        operator_id: int,
        reason: str | None,
    ) -> None:
        client = await self._get_client()
        try:
            handle = client.get_workflow_handle(workflow_id)
            await handle.signal(
                "approval_decision",
                args=[approved, operator_id, reason],
            )
        except (TemporalError, TimeoutError, OSError) as exc:
            raise WorkflowStartError("Temporal could not deliver approval") from exc

    async def get_openstack_console(
        self,
        slice_id: int,
        node_id: str,
    ) -> dict[str, str]:
        client = await self._get_client()
        task_queue = os.getenv("OPENSTACK_ADAPTER_TEMPORAL_TASK_QUEUE", OPENSTACK_QUEUE)
        try:
            result = await asyncio.wait_for(
                client.execute_workflow(
                    "OpenStackConsoleWorkflow",
                    args=[slice_id, node_id],
                    id=f"os-console-{slice_id}-{node_id}-{uuid.uuid4().hex[:10]}",
                    task_queue=task_queue,
                    execution_timeout=timedelta(seconds=30),
                ),
                timeout=32.0,
            )
            return dict(result or {})
        except (TemporalError, TimeoutError, OSError) as exc:
            raise WorkflowStartError(f"OpenStack console lookup failed: {_failure_detail(exc)}") from exc

    async def run_linux_image_op(self, op: str, payload: dict[str, Any]) -> Any:
        client = await self._get_client()
        task_queue = os.getenv("LINUX_ADAPTER_TEMPORAL_TASK_QUEUE", LINUX_QUEUE)
        timeout_s = 910 if op == "import" else 70
        try:
            return await asyncio.wait_for(
                client.execute_workflow(
                    "LinuxImageWorkflow",
                    args=[op, payload],
                    id=f"linux-img-{op}-{uuid.uuid4().hex[:10]}",
                    task_queue=task_queue,
                    execution_timeout=timedelta(seconds=timeout_s),
                ),
                timeout=float(timeout_s + 5),
            )
        except (TemporalError, TimeoutError, OSError) as exc:
            raise WorkflowStartError(f"Linux image {op} failed: {_failure_detail(exc)}") from exc

    async def run_openstack_image_op(self, op: str, payload: dict[str, Any]) -> Any:
        client = await self._get_client()
        task_queue = os.getenv("OPENSTACK_ADAPTER_TEMPORAL_TASK_QUEUE", OPENSTACK_QUEUE)
        timeout_s = 910 if op == "import" else 70
        try:
            return await asyncio.wait_for(
                client.execute_workflow(
                    "OpenStackImageWorkflow",
                    args=[op, payload],
                    id=f"os-img-{op}-{uuid.uuid4().hex[:10]}",
                    task_queue=task_queue,
                    execution_timeout=timedelta(seconds=timeout_s),
                ),
                timeout=float(timeout_s + 5),
            )
        except (TemporalError, TimeoutError, OSError) as exc:
            raise WorkflowStartError(f"OpenStack image {op} failed: {_failure_detail(exc)}") from exc

    async def _get_client(self) -> Client:
        if self._client is not None:
            return self._client
        async with self._connect_lock:
            if self._client is None:
                try:
                    self._client = await Client.connect(
                        self._settings.temporal_address,
                        namespace=self._settings.temporal_namespace,
                    )
                except (TemporalError, TimeoutError, OSError) as exc:
                    raise WorkflowStartError("Temporal is unavailable") from exc
        if self._client is None:
            raise WorkflowStartError("Temporal client was not initialized")
        return self._client
