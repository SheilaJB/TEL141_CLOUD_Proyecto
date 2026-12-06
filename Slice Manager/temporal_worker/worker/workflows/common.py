import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

from contracts.adapter import AdapterActionInput, AdapterActionOutput
from contracts.errors import ErrorCode, ErrorResponse
from contracts.plan import Action, ActionOp
from contracts.queues import (
    ACTIVITY_FINISH_DEPLOYMENT,
    ACTIVITY_RECORD_ROUND_FACTS,
    ADAPTER_QUEUE_BY_CLUSTER,
    ORCHESTRATOR_QUEUE,
)
from contracts.registry import (
    ActionFact,
    DeploymentOutcome,
    FinishDeployment,
    RoundFacts,
    RoundFactsResult,
)
from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError

REGISTRY_ACTIVITY_TIMEOUT = timedelta(seconds=30)
PLACEMENT_ACTIVITY_TIMEOUT = timedelta(seconds=45)
ADAPTER_ACTIVITY_TIMEOUT = timedelta(seconds=60)
LONG_ADAPTER_ACTIVITY_TIMEOUT = timedelta(minutes=5)
REGISTRY_RETRY_POLICY = RetryPolicy(
    initial_interval=timedelta(seconds=1),
    backoff_coefficient=2,
    maximum_interval=timedelta(seconds=30),
    maximum_attempts=10,
    non_retryable_error_types=[
        ErrorCode.INVALID_SPEC.value,
        ErrorCode.RESOURCE_NOT_FOUND.value,
        ErrorCode.CONFLICT.value,
    ],
)
PLACEMENT_RETRY_POLICY = RetryPolicy(
    initial_interval=timedelta(seconds=2),
    backoff_coefficient=2,
    maximum_interval=timedelta(seconds=15),
    maximum_attempts=3,
    non_retryable_error_types=[
        ErrorCode.INVALID_SPEC.value,
        ErrorCode.CAPACITY_EXCEEDED.value,
        ErrorCode.RESOURCE_NOT_FOUND.value,
        ErrorCode.CONFLICT.value,
    ],
)
ADAPTER_RETRY_POLICY = RetryPolicy(
    initial_interval=timedelta(seconds=2),
    backoff_coefficient=2,
    maximum_interval=timedelta(seconds=30),
    maximum_attempts=5,
    non_retryable_error_types=[
        ErrorCode.INVALID_SPEC.value,
        ErrorCode.CAPACITY_EXCEEDED.value,
        ErrorCode.RESOURCE_NOT_FOUND.value,
        ErrorCode.CONFLICT.value,
    ],
)
COMPENSATION_RETRY_POLICY = RetryPolicy(
    initial_interval=timedelta(seconds=2),
    backoff_coefficient=2,
    maximum_interval=timedelta(minutes=1),
    maximum_attempts=10,
    non_retryable_error_types=[
        ErrorCode.INVALID_SPEC.value,
        ErrorCode.CAPACITY_EXCEEDED.value,
        ErrorCode.RESOURCE_NOT_FOUND.value,
        ErrorCode.CONFLICT.value,
    ],
)


INVERSE_OPERATIONS = {
    ActionOp.CREATE_VM: ActionOp.DELETE_VM,
    ActionOp.CREATE_LINK: ActionOp.DELETE_LINK,
    ActionOp.ATTACH_PORT: ActionOp.DETACH_PORT,
    ActionOp.START_VM: ActionOp.STOP_VM,
    ActionOp.STOP_VM: ActionOp.START_VM,
}
PARTIAL_FAILURE_OPS = frozenset(
    {ActionOp.CREATE_VM, ActionOp.CREATE_LINK, ActionOp.ATTACH_PORT}
)

BEST_EFFORT_COMPENSATION_OPS = frozenset({ActionOp.DETACH_PORT})
RESIZE_PARAM_BEFORE = "before_flavor"
RESIZE_PARAM_AFTER = "flavor"


class DeploymentStepFailed(Exception):
    def __init__(self, error: ErrorResponse, *, compensable: bool = True) -> None:
        self.error = error
        self.compensable = compensable
        super().__init__(error.message)


def adapter_queue(cluster_name: str) -> str:
    queue = ADAPTER_QUEUE_BY_CLUSTER.get(cluster_name.strip().lower())
    if queue is None:
        # ApplicationError (no ValueError)
        raise ApplicationError(
            f"No adapter task queue for cluster {cluster_name!r}",
            type=ErrorCode.CONFLICT.value,
            non_retryable=True,
        )
    return queue


@dataclass
class RoundsProgress:
    reversibility_reached: bool = False


class WorkflowHelpers:
    async def run_rounds(
        self,
        *,
        deployment_id: int,
        rounds: list[list[Action]],
        dispatch: Callable[[Action], Awaitable[AdapterActionOutput]],
        point_of_no_return: int | None = None,
        record_facts: bool = False,
        on_round_success: Callable[[list[Action]], None] | None = None,
        on_round_failure: Callable[[list[Action]], None] | None = None,
        progress: RoundsProgress | None = None,
        compensable: bool = True,
    ) -> None:
        for round_num, actions in enumerate(rounds, start=1):
            results = await asyncio.gather(
                *[dispatch(action) for action in actions],
                return_exceptions=True,
            )
            facts: list[ActionFact] = []
            failures: list[ErrorResponse] = []
            failed: list[Action] = []
            succeeded: list[Action] = []
            for action, result in zip(actions, results, strict=True):
                if isinstance(result, Exception):
                    error = self._error_from_exception(result)
                    facts.append(
                        ActionFact(
                            action_id=action.id,
                            op=action.op,
                            succeeded=False,
                            target_id=action.target.id,
                            error=error,
                        )
                    )
                    failures.append(error)
                    failed.append(action)
                else:
                    facts.append(
                        ActionFact(
                            action_id=action.id,
                            op=action.op,
                            succeeded=True,
                            target_id=action.target.id,
                            facts=result.facts,
                        )
                    )
                    succeeded.append(action)
            if on_round_success is not None:
                on_round_success(succeeded)
            if on_round_failure is not None and failed:
                on_round_failure(failed)
            if record_facts:
                record_result: RoundFactsResult = await self._execute_activity(
                    ACTIVITY_RECORD_ROUND_FACTS,
                    deployment_id,
                    RoundFacts(
                        event_id=f"{deployment_id}:r{round_num}",
                        round_num=round_num,
                        actions=facts,
                    ),
                    result_type=RoundFactsResult,
                    task_queue=ORCHESTRATOR_QUEUE,
                )
                for warning in record_result.warnings:
                    workflow.logger.warning(
                        "Deployment facts were not fully persisted",
                        extra={"deployment_id": deployment_id, "warning": warning},
                    )
            if (progress is not None
                and point_of_no_return is not None
                and round_num >= point_of_no_return):
                progress.reversibility_reached = True
            if failures:
                raise DeploymentStepFailed(failures[0], compensable=compensable)

    @staticmethod
    def _inverse_action(action: Action) -> Action | None:
        inverse_op = INVERSE_OPERATIONS.get(action.op)
        if inverse_op is None:
            return None
        inverse_params: dict[str, Any] = action.params
        inverse_after = action.before
        return action.model_copy(
            update={
                "op": inverse_op,
                "params": inverse_params,
                "before": action.after,
                "after": inverse_after,
            }
        )

    @staticmethod
    def _has_transport(prepared: AdapterActionInput) -> bool:
        return prepared.host is not None or bool(prepared.hosts)

    @staticmethod
    def _inverse_resize(action: Action) -> Action:
        """Resize inverso: mismo op, flavors intercambiados (el disco no cambia)."""
        params = dict(action.params)
        before = params.get(RESIZE_PARAM_BEFORE)
        after = params.get(RESIZE_PARAM_AFTER)
        if not isinstance(before, dict) or not isinstance(after, dict):
            raise KeyError(
                "RESIZE_VM compensation requires before_flavor and flavor"
            )
        params[RESIZE_PARAM_BEFORE] = after
        params[RESIZE_PARAM_AFTER] = before
        return action.model_copy(
            update={
                "params": params,
                "before": action.after,
                "after": action.before,
            }
        )

    def _compensation_action(self, action: Action) -> Action | None:
        """Inverso de una acción enriquecida, con los params que exige el handler."""
        if action.op == ActionOp.RESIZE_VM:
            return self._inverse_resize(action)
        inverse = self._inverse_action(action)
        if inverse is None:
            return None
        params = dict(inverse.params)
        if inverse.op == ActionOp.DELETE_LINK:
            network = action.params.get("network")
            public = bool(network.get("publico")) if isinstance(network, dict) else False
            if not public and isinstance(action.after, dict):
                public = bool(action.after.get("public"))
            params["publico"] = public
        elif inverse.op == ActionOp.DETACH_PORT:
            forward_guest = action.params.get("guest")
            params["guest"] = "live" if forward_guest == "live" else "cleanup"
        if params == inverse.params:
            return inverse
        return inverse.model_copy(update={"params": params})

    async def _finish(
        self,
        deployment_id: int,
        outcome: DeploymentOutcome,
        error: ErrorResponse | None = None,
        *,
        operator_id: int | None = None,
    ) -> None:
        await self._execute_activity(
            ACTIVITY_FINISH_DEPLOYMENT,
            deployment_id,
            FinishDeployment(
                event_id=f"{deployment_id}:finish",
                outcome=outcome,
                operator_id=operator_id,
                error=error,
            ),
            task_queue=ORCHESTRATOR_QUEUE,
        )

    async def _execute_activity(
        self,
        activity_name: str,
        *args: Any,
        result_type: type[Any] | None = None,
        task_queue: str,
        start_to_close_timeout: timedelta = REGISTRY_ACTIVITY_TIMEOUT,
        retry_policy: RetryPolicy = REGISTRY_RETRY_POLICY,
    ) -> Any:
        return await workflow.execute_activity(
            activity_name,
            args=list(args),
            result_type=result_type,
            task_queue=task_queue,
            start_to_close_timeout=start_to_close_timeout,
            retry_policy=retry_policy,
        )

    @staticmethod
    def _error_from_exception(error: Exception) -> ErrorResponse:
        current: Exception = error
        while isinstance(current, ActivityError) and isinstance(current.cause, Exception):
            current = current.cause
        raw_code = current.type if isinstance(current, ApplicationError) else None
        java_codes = {
            "CAPACITY_EXCEEDED": ErrorCode.CAPACITY_EXCEEDED,
            "CONFLICT": ErrorCode.CONFLICT,
        }
        if raw_code in java_codes:
            code = java_codes[raw_code]
        else:
            try:
                code = ErrorCode(raw_code) if raw_code is not None else ErrorCode.BACKEND_UNAVAILABLE
            except ValueError:
                code = ErrorCode.BACKEND_UNAVAILABLE
        retryable = not (
            isinstance(current, ApplicationError) and current.non_retryable
        )
        return ErrorResponse(code=code, message=str(current), retryable=retryable)
