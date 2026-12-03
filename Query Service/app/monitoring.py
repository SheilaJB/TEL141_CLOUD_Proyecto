"""Read-only Prometheus and Temporal introspection helpers for admin monitoring."""

from __future__ import annotations

import asyncio
import re
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

import httpx
from temporalio.api.common.v1 import WorkflowExecution
from temporalio.api.enums.v1 import (
    PendingActivityState,
    TaskQueueType,
    WorkflowExecutionStatus,
)
from temporalio.api.taskqueue.v1 import TaskQueue
from temporalio.api.workflowservice.v1 import (
    DescribeTaskQueueRequest,
    DescribeWorkflowExecutionRequest,
)
from temporalio.client import Client

from app.config import settings
from app.schemas import (
    AlertRuleItem,
    ContainerMetric,
    HostRuntimeMetric,
    ServiceHealthItem,
    TemporalPendingActivity,
    TemporalQueueStatus,
    TemporalStepItem,
)

TASK_QUEUES = (
    "orchestrator-queue",
    "placement-queue",
    "network-queue",
    "compute-queue",
    "linux-queue",
    "openstack-queue",
)

_http_client: Optional[httpx.AsyncClient] = None
_temporal_client: Optional[Client] = None
_temporal_lock = asyncio.Lock()


def _get_http() -> httpx.AsyncClient:
    global _http_client
    if _http_client is None:
        _http_client = httpx.AsyncClient(
            base_url=settings.prometheus_url.rstrip("/"),
            timeout=3.5,
        )
    return _http_client


async def _get_temporal() -> Optional[Client]:
    global _temporal_client
    if _temporal_client is not None:
        return _temporal_client
    async with _temporal_lock:
        if _temporal_client is not None:
            return _temporal_client
        try:
            _temporal_client = await asyncio.wait_for(
                Client.connect(
                    settings.temporal_address,
                    namespace=settings.temporal_namespace,
                ),
                timeout=3.0,
            )
            return _temporal_client
        except Exception:
            return None


def _reset_temporal_client() -> None:
    global _temporal_client
    _temporal_client = None


async def close_monitoring_clients() -> None:
    global _http_client, _temporal_client
    if _http_client is not None:
        await _http_client.aclose()
        _http_client = None
    _temporal_client = None


def _ts_to_dt(ts: Any) -> Optional[datetime]:
    if ts is None:
        return None
    if isinstance(ts, datetime):
        return ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)
    seconds = getattr(ts, "seconds", 0)
    nanos = getattr(ts, "nanos", 0)
    if not seconds and not nanos:
        return None
    try:
        dt = ts.ToDatetime()
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except Exception:
        return None


def _enum_name(enum_cls: Any, val: Any, prefix: str) -> str:
    try:
        return enum_cls.Name(val).removeprefix(prefix)
    except Exception:
        return str(val)


def _failure_message(failure: Any) -> Optional[str]:
    if failure is None:
        return None
    msg = getattr(failure, "message", "") or ""
    cause = getattr(failure, "cause", None)
    cause_msg = getattr(cause, "message", "") if cause else ""
    if msg and cause_msg and cause_msg not in msg:
        return f"{msg} ({cause_msg})"
    return msg or cause_msg or None


def build_temporal_steps(events: Any, pending: Optional[List[TemporalPendingActivity]] = None) -> List[TemporalStepItem]:
    """Correlate Temporal history events and pending activities into step entries."""
    steps_by_sched_id: Dict[int, TemporalStepItem] = {}
    pending_by_id = {item.activity_id: item for item in (pending or [])}

    for event in events:
        eid = int(getattr(event, "event_id", 0))
        etime = _ts_to_dt(getattr(event, "event_time", None))

        if event.HasField("activity_task_scheduled_event_attributes"):
            attrs = event.activity_task_scheduled_event_attributes
            act_id = str(getattr(attrs, "activity_id", eid))
            act_type = getattr(getattr(attrs, "activity_type", None), "name", "unknown")
            queue = getattr(getattr(attrs, "task_queue", None), "name", "unknown")
            steps_by_sched_id[eid] = TemporalStepItem(
                event_id=eid,
                activity_id=act_id,
                activity_type=act_type,
                task_queue=queue,
                status="SCHEDULED",
                started_at=etime.isoformat() if etime else None,
            )
        elif event.HasField("activity_task_started_event_attributes"):
            attrs = event.activity_task_started_event_attributes
            sid = int(attrs.scheduled_event_id)
            if sid in steps_by_sched_id:
                step = steps_by_sched_id[sid]
                step.status = "RUNNING"
                step.worker_identity = getattr(attrs, "identity", None) or step.worker_identity
                step.attempt = int(getattr(attrs, "attempt", 1) or 1)
                if etime:
                    step.started_at = etime.isoformat()
        elif event.HasField("activity_task_completed_event_attributes"):
            attrs = event.activity_task_completed_event_attributes
            sid = int(attrs.scheduled_event_id)
            if sid in steps_by_sched_id:
                step = steps_by_sched_id[sid]
                step.status = "COMPLETED"
                if etime:
                    step.finished_at = etime.isoformat()
                    if step.started_at:
                        try:
                            dt_start = datetime.fromisoformat(step.started_at)
                            step.duration_ms = max(0, int((etime - dt_start).total_seconds() * 1000))
                        except ValueError:
                            pass
        elif event.HasField("activity_task_failed_event_attributes"):
            attrs = event.activity_task_failed_event_attributes
            sid = int(attrs.scheduled_event_id)
            if sid in steps_by_sched_id:
                step = steps_by_sched_id[sid]
                step.status = "FAILED"
                if etime:
                    step.finished_at = etime.isoformat()
                if attrs.HasField("failure"):
                    step.error = _failure_message(attrs.failure)
        elif event.HasField("activity_task_timed_out_event_attributes"):
            attrs = event.activity_task_timed_out_event_attributes
            sid = int(attrs.scheduled_event_id)
            if sid in steps_by_sched_id:
                step = steps_by_sched_id[sid]
                step.status = "TIMED_OUT"
                if etime:
                    step.finished_at = etime.isoformat()

    for step in steps_by_sched_id.values():
        live = pending_by_id.get(step.activity_id)
        if live and step.status in {"SCHEDULED", "RUNNING"}:
            step.attempt = live.attempt
            if live.worker_identity:
                step.worker_identity = live.worker_identity
            if live.state == "STARTED":
                step.status = "RUNNING"
            if live.last_failure:
                step.error = live.last_failure

    return sorted(steps_by_sched_id.values(), key=lambda s: s.event_id)


async def describe_workflow_summary(workflow_id: str) -> Dict[str, Any]:
    """Fetch live workflow status and pending activities for a single workflow_id."""
    client = await _get_temporal()
    if client is None:
        return {"connected": False}
    try:
        resp = await asyncio.wait_for(
            client.workflow_service.describe_workflow_execution(
                DescribeWorkflowExecutionRequest(
                    namespace=settings.temporal_namespace,
                    execution=WorkflowExecution(workflow_id=workflow_id),
                )
            ),
            timeout=2.5,
        )
    except Exception:
        return {"connected": True}

    info = resp.workflow_execution_info
    status = _enum_name(WorkflowExecutionStatus, info.status, "WORKFLOW_EXECUTION_STATUS_")
    run_id = getattr(getattr(info, "execution", None), "run_id", None)
    pending: List[TemporalPendingActivity] = []
    for act in getattr(resp, "pending_activities", []):
        failure_msg = _failure_message(act.last_failure) if act.HasField("last_failure") else None
        pending.append(
            TemporalPendingActivity(
                activity_id=str(act.activity_id),
                activity_type=act.activity_type.name,
                state=_enum_name(PendingActivityState, act.state, "PENDING_ACTIVITY_STATE_"),
                attempt=int(act.attempt or 1),
                worker_identity=act.last_worker_identity or None,
                last_failure=failure_msg,
            )
        )
    current = None
    if pending:
        p = pending[0]
        current = f"{p.activity_type} (intento {p.attempt})"
    return {
        "connected": True,
        "run_id": run_id or None,
        "status": status,
        "pending": pending,
        "current_activity": current,
    }


async def get_workflow_timeline(workflow_id: str) -> Dict[str, Any]:
    """Fetch workflow status, pending activities and full activity timeline."""
    summary = await describe_workflow_summary(workflow_id)
    client = await _get_temporal()
    if client is None:
        return {**summary, "steps": []}
    try:
        handle = client.get_workflow_handle(workflow_id, run_id=summary.get("run_id"))
        history = await asyncio.wait_for(handle.fetch_history(), timeout=3.5)
        steps = build_temporal_steps(history.events, summary.get("pending"))
        return {**summary, "steps": steps}
    except Exception:
        return {**summary, "steps": []}


async def get_temporal_queues() -> tuple[bool, List[TemporalQueueStatus]]:
    """Inspect active Temporal pollers on all 6 platform task queues."""
    client = await _get_temporal()
    if client is None:
        return False, []

    async def inspect_one(queue_name: str) -> TemporalQueueStatus:
        identities: set[str] = set()
        tq_types = [TaskQueueType.TASK_QUEUE_TYPE_ACTIVITY]
        if queue_name == "orchestrator-queue":
            tq_types.append(TaskQueueType.TASK_QUEUE_TYPE_WORKFLOW)
        for tq_type in tq_types:
            resp = await client.workflow_service.describe_task_queue(
                DescribeTaskQueueRequest(
                    namespace=settings.temporal_namespace,
                    task_queue=TaskQueue(name=queue_name),
                    task_queue_type=tq_type,
                )
            )
            for poller in getattr(resp, "pollers", []):
                if poller.identity:
                    identities.add(poller.identity)
        ordered = sorted(identities)
        return TemporalQueueStatus(
            queue=queue_name,
            workers_online=len(ordered),
            identities=ordered,
        )

    try:
        queues = await asyncio.wait_for(
            asyncio.gather(*(inspect_one(q) for q in TASK_QUEUES)),
            timeout=3.5,
        )
        return True, list(queues)
    except Exception:
        _reset_temporal_client()
        return False, []


async def _prom_query(client: httpx.AsyncClient, expr: str) -> List[Dict[str, Any]]:
    resp = await client.get("/api/v1/query", params={"query": expr})
    if resp.status_code != 200:
        return []
    payload = resp.json()
    if payload.get("status") != "success":
        return []
    return payload.get("data", {}).get("result", [])


def _val(item: Dict[str, Any], default: float = 0.0) -> float:
    try:
        return round(float(item["value"][1]), 2)
    except Exception:
        return default


def _clean_template(text: str) -> str:
    cleaned = re.sub(r"\{\{\s*\$labels\.([a-zA-Z0-9_]+)\s*\}\}", r"[\1]", text)
    return re.sub(r"\{\{\s*\$value\s*\}\}", "N", cleaned)


async def fetch_prometheus_snapshot() -> Dict[str, Any]:
    """Query Prometheus for target health, app metrics, physical hosts, containers and alerts."""
    http = _get_http()
    try:
        targets_res, rules_res, q_app_cpu, q_app_ram, q_app_disk, q_host_up, q_host_cpu, q_host_ram, q_host_disk, q_host_load, q_host_vms, q_cont_ram, q_cont_cpu, q_os_api = await asyncio.gather(
            http.get("/api/v1/targets"),
            http.get("/api/v1/rules"),
            _prom_query(http, '100 - (avg(rate(node_cpu_seconds_total{job="app-host",mode="idle"}[1m])) * 100)'),
            _prom_query(http, '100 * (1 - (node_memory_MemAvailable_bytes{job="app-host"} / node_memory_MemTotal_bytes{job="app-host"}))'),
            _prom_query(http, '100 * (1 - (node_filesystem_avail_bytes{job="app-host",mountpoint="/"} / node_filesystem_size_bytes{job="app-host",mountpoint="/"}))'),
            _prom_query(http, "cloudg3_host_up"),
            _prom_query(http, "cloudg3_host_cpu_usage_percent"),
            _prom_query(http, "cloudg3_host_ram_usage_percent"),
            _prom_query(http, "cloudg3_host_disk_usage_percent"),
            _prom_query(http, "cloudg3_host_load1"),
            _prom_query(http, "cloudg3_host_vms_running"),
            _prom_query(http, 'topk(8, container_memory_working_set_bytes{name!=""} / 1048576)'),
            _prom_query(http, 'topk(8, rate(container_cpu_usage_seconds_total{name!=""}[1m]) * 100)'),
            _prom_query(http, "cloudg3_openstack_api_up"),
        )
    except Exception:
        return {"connected": False}

    targets: List[ServiceHealthItem] = []
    if targets_res.status_code == 200:
        active = targets_res.json().get("data", {}).get("activeTargets", [])
        for t in active:
            lbls = t.get("labels", {})
            targets.append(
                ServiceHealthItem(
                    job=lbls.get("job", "unknown"),
                    instance=lbls.get("instance", ""),
                    up=t.get("health") == "up",
                    last_error=t.get("lastError") or None,
                )
            )

    alerts: List[AlertRuleItem] = []
    if rules_res.status_code == 200:
        for grp in rules_res.json().get("data", {}).get("groups", []):
            for rule in grp.get("rules", []):
                if rule.get("type") != "alerting":
                    continue
                active_alerts = rule.get("alerts") or []
                state = rule.get("state", "inactive")
                labels = rule.get("labels", {})
                ann = rule.get("annotations", {})
                last_eval = rule.get("lastEvaluation")
                if active_alerts:
                    for active in active_alerts:
                        a_ann = active.get("annotations", ann)
                        a_state = active.get("state", state)
                        alerts.append(
                            AlertRuleItem(
                                name=rule.get("name", ""),
                                category=labels.get("category", "GENERAL"),
                                severity=labels.get("severity", "warning"),
                                state=a_state,
                                summary=_clean_template(a_ann.get("summary", "")),
                                description=_clean_template(a_ann.get("description", "")),
                                action=_clean_template(a_ann.get("action", "")) or None,
                                active_at=active.get("activeAt"),
                                last_evaluation=last_eval,
                            )
                        )
                else:
                    alerts.append(
                        AlertRuleItem(
                            name=rule.get("name", ""),
                            category=labels.get("category", "GENERAL"),
                            severity=labels.get("severity", "warning"),
                            state=state,
                            summary=ann.get("idle_summary") or _clean_template(ann.get("summary", "")),
                            description=ann.get("idle_description") or _clean_template(ann.get("description", "")),
                            action=_clean_template(ann.get("action", "")) or None,
                            active_at=None,
                            last_evaluation=last_eval,
                        )
                    )

    app_host: Optional[Dict[str, float]] = None
    if q_app_cpu or q_app_ram or q_app_disk:
        app_host = {
            "cpu_pct": _val(q_app_cpu[0]) if q_app_cpu else 0.0,
            "ram_pct": _val(q_app_ram[0]) if q_app_ram else 0.0,
            "disk_pct": _val(q_app_disk[0]) if q_app_disk else 0.0,
        }

    host_map: Dict[str, Dict[str, Any]] = {}
    for metric_name, results in (
        ("up", q_host_up),
        ("cpu_pct", q_host_cpu),
        ("ram_pct", q_host_ram),
        ("disk_pct", q_host_disk),
        ("load1", q_host_load),
        ("vms_running", q_host_vms),
    ):
        for item in results:
            m = item.get("metric", {})
            hid = m.get("host_id")
            if not hid:
                continue
            entry = host_map.setdefault(
                hid,
                {
                    "host_id": hid,
                    "ip": m.get("ip", ""),
                    "zona": m.get("zona", ""),
                    "cluster": m.get("cluster", ""),
                    "role": m.get("role", "worker"),
                    "up": False,
                    "cpu_pct": 0.0,
                    "ram_pct": 0.0,
                    "disk_pct": 0.0,
                    "load1": 0.0,
                    "vms_running": 0,
                },
            )
            val = _val(item)
            if metric_name == "up":
                entry["up"] = val >= 1.0
            elif metric_name == "vms_running":
                entry["vms_running"] = int(val)
            else:
                entry[metric_name] = val

    hosts = [HostRuntimeMetric(**v) for v in host_map.values()]

    cont_cpu = {item.get("metric", {}).get("name", ""): _val(item) for item in q_cont_cpu}
    containers: List[ContainerMetric] = []
    for item in q_cont_ram:
        raw_name = item.get("metric", {}).get("name", "")
        if not raw_name:
            continue
        short_name = re.sub(r"^cloudsliceorchestrator-", "", raw_name)
        short_name = re.sub(r"-\d+$", "", short_name)
        containers.append(
            ContainerMetric(
                name=short_name,
                ram_mb=_val(item),
                cpu_pct=cont_cpu.get(raw_name, 0.0),
            )
        )

    openstack_apis = {
        item.get("metric", {}).get("service", ""): (_val(item) >= 1.0)
        for item in q_os_api
        if item.get("metric", {}).get("service")
    }

    return {
        "connected": True,
        "targets": targets,
        "alerts": alerts,
        "app_host": app_host,
        "hosts": hosts,
        "containers": containers,
        "openstack_apis": openstack_apis,
    }
