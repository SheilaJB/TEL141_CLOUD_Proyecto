import asyncio
import importlib.util
import sys
import types
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
QS_ROOT = ROOT / "Query Service"
GW_ROOT = ROOT / "CLIApiGateway" / "api-gateway"


def _ensure_stub_deps() -> None:
    if "temporalio" not in sys.modules and importlib.util.find_spec("temporalio") is None:
        temporalio_mod = types.ModuleType("temporalio")
        api_mod = types.ModuleType("temporalio.api")
        common_v1 = types.ModuleType("temporalio.api.common.v1")
        enums_v1 = types.ModuleType("temporalio.api.enums.v1")
        tq_v1 = types.ModuleType("temporalio.api.taskqueue.v1")
        wf_v1 = types.ModuleType("temporalio.api.workflowservice.v1")
        client_mod = types.ModuleType("temporalio.client")

        class _EnumStub:
            @classmethod
            def Name(cls, val):
                return str(val)

        common_v1.WorkflowExecution = lambda **kw: SimpleNamespace(**kw)
        enums_v1.PendingActivityState = _EnumStub
        enums_v1.TaskQueueType = SimpleNamespace(
            TASK_QUEUE_TYPE_ACTIVITY=1, TASK_QUEUE_TYPE_WORKFLOW=2
        )
        enums_v1.WorkflowExecutionStatus = _EnumStub
        tq_v1.TaskQueue = lambda **kw: SimpleNamespace(**kw)
        wf_v1.DescribeTaskQueueRequest = lambda **kw: SimpleNamespace(**kw)
        wf_v1.DescribeWorkflowExecutionRequest = lambda **kw: SimpleNamespace(**kw)
        client_mod.Client = object

        for name, mod in (
            ("temporalio", temporalio_mod),
            ("temporalio.api", api_mod),
            ("temporalio.api.common", types.ModuleType("temporalio.api.common")),
            ("temporalio.api.common.v1", common_v1),
            ("temporalio.api.enums", types.ModuleType("temporalio.api.enums")),
            ("temporalio.api.enums.v1", enums_v1),
            ("temporalio.api.taskqueue", types.ModuleType("temporalio.api.taskqueue")),
            ("temporalio.api.taskqueue.v1", tq_v1),
            ("temporalio.api.workflowservice", types.ModuleType("temporalio.api.workflowservice")),
            ("temporalio.api.workflowservice.v1", wf_v1),
            ("temporalio.client", client_mod),
        ):
            sys.modules[name] = mod

    if "httpx" not in sys.modules and importlib.util.find_spec("httpx") is None:
        httpx_mod = types.ModuleType("httpx")
        httpx_mod.AsyncClient = object
        sys.modules["httpx"] = httpx_mod


class _FakeEvent:
    def __init__(self, event_id: int, event_time: datetime, field: str, attrs: SimpleNamespace):
        self.event_id = event_id
        self.event_time = event_time
        self._field = field
        setattr(self, field, attrs)

    def HasField(self, name: str) -> bool:
        return name == self._field


class TestMonitoringIntegration(unittest.TestCase):
    def test_gateway_rbac_only_admin_for_monitoring(self):
        spec = importlib.util.spec_from_file_location("gw_config", GW_ROOT / "app" / "config.py")
        gw_config = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(gw_config)

        for path in ("/cruds/monitoring/overview", "/cruds/monitoring/deployments", "/cruds/monitoring/deployments/12"):
            policy = gw_config.get_route_policy(path, "GET")
            self.assertFalse(policy.public)
            self.assertEqual(policy.roles, frozenset({"admin"}))

            post_policy = gw_config.get_route_policy(path, "POST")
            self.assertEqual(post_policy.roles, frozenset())

    def test_build_temporal_steps_and_admin_guard(self):
        _ensure_stub_deps()
        if str(QS_ROOT) not in sys.path:
            sys.path.insert(0, str(QS_ROOT))
        from app.monitoring import build_temporal_steps
        from app.schemas import TemporalPendingActivity, UserIdentity

        t0 = datetime(2026, 12, 2, 1, 0, 0, tzinfo=timezone.utc)
        t1 = datetime(2026, 12, 2, 1, 0, 1, tzinfo=timezone.utc)
        t2 = datetime(2026, 12, 2, 1, 0, 3, tzinfo=timezone.utc)

        events = [
            _FakeEvent(
                10,
                t0,
                "activity_task_scheduled_event_attributes",
                SimpleNamespace(
                    activity_id="a1",
                    activity_type=SimpleNamespace(name="create_link"),
                    task_queue=SimpleNamespace(name="openstack-queue"),
                ),
            ),
            _FakeEvent(
                11,
                t1,
                "activity_task_started_event_attributes",
                SimpleNamespace(scheduled_event_id=10, identity="1@worker", attempt=1),
            ),
            _FakeEvent(
                12,
                t2,
                "activity_task_completed_event_attributes",
                SimpleNamespace(scheduled_event_id=10, started_event_id=11),
            ),
            _FakeEvent(
                15,
                t2,
                "activity_task_scheduled_event_attributes",
                SimpleNamespace(
                    activity_id="a2",
                    activity_type=SimpleNamespace(name="attach_port"),
                    task_queue=SimpleNamespace(name="openstack-queue"),
                ),
            ),
        ]
        pending = [
            TemporalPendingActivity(
                activity_id="a2",
                activity_type="attach_port",
                state="STARTED",
                attempt=2,
                worker_identity="1@worker",
                last_failure="SUBNET_MISSING",
            )
        ]

        steps = build_temporal_steps(events, pending)
        self.assertEqual(len(steps), 2)
        self.assertEqual(steps[0].status, "COMPLETED")
        self.assertEqual(steps[0].duration_ms, 2000)
        self.assertEqual(steps[1].status, "RUNNING")
        self.assertEqual(steps[1].attempt, 2)
        self.assertEqual(steps[1].error, "SUBNET_MISSING")

        from app.api import _require_admin
        from fastapi import HTTPException

        _require_admin(UserIdentity(user_id=4, role="admin"))
        for denied in ("consumidor", "operador"):
            with self.assertRaises(HTTPException) as ctx:
                _require_admin(UserIdentity(user_id=1, role=denied))
            self.assertEqual(ctx.exception.status_code, 403)

    def test_query_service_monitoring_endpoints_rbac_and_payload(self):
        _ensure_stub_deps()
        if str(QS_ROOT) not in sys.path:
            sys.path.insert(0, str(QS_ROOT))
        from fastapi.testclient import TestClient
        from app import api, config, main
        from app.schemas import AlertRuleItem, DeploymentMonitorItem, TemporalQueueStatus

        fake_item = DeploymentMonitorItem(
            id=11,
            slice_id=9,
            slice_nombre="test-os",
            cluster="openstack",
            zona="openst-1",
            usuario_codigo="20260002",
            tipo="DEPLOY",
            estado="COMPENSATED",
            approval_estado="APPROVED",
            workflow_id="deployment-11",
            created_at=datetime(2026, 12, 2, 1, 0, 0, tzinfo=timezone.utc),
            finished_at=datetime(2026, 12, 2, 1, 0, 16, tzinfo=timezone.utc),
            duration_seconds=16.0,
            links_created=1,
            links_total=2,
            ports_attached=1,
            ports_total=2,
            nodes_running=0,
            nodes_total=1,
            error_message="SUBNET_MISSING: 10.60.5.3 not in network",
        )

        class FakeRepo:
            async def get_zone_capacity_and_deployments(self):
                return {
                    "deployments_by_state": [{"estado": "COMPENSATED", "total": 1}],
                    "zones": [{"zona": "openst-1", "cluster": "openstack", "servers_total": 3, "servers_active": 3, "cpu_cap": 36.0, "cpu_res": 2.0, "ram_cap": 9300.0, "ram_res": 512.0, "disk_cap": 19200.0, "disk_res": 1000.0}],
                    "public_ips_used": 1,
                }

            async def list_deployments_monitor(self, **kwargs):
                return [fake_item]

            async def get_deployment_monitor(self, deployment_id):
                return fake_item if deployment_id == 11 else None

        async def _init():
            return None

        async def _close():
            return None

        async def _queues():
            return True, [TemporalQueueStatus(queue="openstack-queue", workers_online=1, identities=["1@os"])]

        async def _prom():
            return {
                "connected": True,
                "targets": [],
                "alerts": [
                    AlertRuleItem(
                        name="NodoDown",
                        category="INFRA",
                        severity="critical",
                        state="firing",
                        summary="Nodo fisico 5 caido",
                        description="Sin respuesta SSH",
                        action="Verificar conexion SSH en 10.20.11.250.",
                        active_at="2026-12-02T12:00:00Z",
                    )
                ],
                "app_host": {"cpu_pct": 12.0, "ram_pct": 40.0, "disk_pct": 25.0},
                "hosts": [],
                "containers": [],
                "openstack_apis": {"nova": True},
            }

        async def _timeline(wf_id):
            return {"connected": True, "run_id": "run-1", "status": "COMPLETED", "pending": [], "steps": []}

        main.app.dependency_overrides[api.get_repo] = lambda: FakeRepo()
        try:
            with mock.patch.object(main, "init_db_pool", _init), \
                    mock.patch.object(main, "close_db_pool", _close), \
                    mock.patch.object(api, "get_temporal_queues", _queues), \
                    mock.patch.object(api, "fetch_prometheus_snapshot", _prom), \
                    mock.patch.object(api, "get_workflow_timeline", _timeline):
                with TestClient(main.app) as client:
                    hdr_base = {"X-Internal-Token": config.settings.internal_service_token, "X-User-Id": "4"}
                    for role in ("consumidor", "operador"):
                        r = client.get("/cruds/monitoring/overview", headers={**hdr_base, "X-User-Role": role})
                        self.assertEqual(r.status_code, 403)

                    r_ov = client.get("/cruds/monitoring/overview", headers={**hdr_base, "X-User-Role": "admin"})
                    self.assertEqual(r_ov.status_code, 200)
                    ov_body = r_ov.json()
                    self.assertTrue(ov_body["prometheus_connected"])
                    self.assertEqual(ov_body["public_ips_used"], 1)
                    self.assertEqual(ov_body["alerts"][0]["category"], "INFRA")
                    self.assertEqual(ov_body["alerts"][0]["action"], "Verificar conexion SSH en 10.20.11.250.")

                    r_list = client.get("/cruds/monitoring/deployments", headers={**hdr_base, "X-User-Role": "admin"})
                    self.assertEqual(r_list.status_code, 200)
                    self.assertEqual(r_list.json()[0]["estado"], "COMPENSATED")

                    r_det = client.get("/cruds/monitoring/deployments/11", headers={**hdr_base, "X-User-Role": "admin"})
                    self.assertEqual(r_det.status_code, 200)
                    self.assertEqual(r_det.json()["run_id"], "run-1")
        finally:
            main.app.dependency_overrides.clear()

    def test_clean_template_and_alert_metadata_mapping(self):
        _ensure_stub_deps()
        if str(QS_ROOT) not in sys.path:
            sys.path.insert(0, str(QS_ROOT))
        from app import monitoring

        self.assertEqual(
            monitoring._clean_template("Servicio {{ $labels.job }} al {{ $value }}%"),
            "Servicio [job] al N%",
        )

        class _Resp:
            def __init__(self, payload):
                self.status_code = 200
                self._payload = payload

            def json(self):
                return self._payload

        class _FakeHttp:
            async def get(self, url, params=None):
                if url == "/api/v1/targets":
                    return _Resp({"data": {"activeTargets": []}})
                if url == "/api/v1/rules":
                    return _Resp(
                        {
                            "data": {
                                "groups": [
                                    {
                                        "rules": [
                                            {
                                                "type": "alerting",
                                                "name": "DeployFallido",
                                                "state": "firing",
                                                "lastEvaluation": "2026-12-02T14:05:00Z",
                                                "labels": {"severity": "critical", "category": "DESPLIEGUE"},
                                                "annotations": {},
                                                "alerts": [
                                                    {
                                                        "state": "firing",
                                                        "activeAt": "2026-12-02T14:00:00Z",
                                                        "annotations": {
                                                            "summary": "1 despliegue FAILED",
                                                            "description": "Slice INCONSISTENT.",
                                                            "action": "Revisar Temporal en Detalle.",
                                                        },
                                                    },
                                                    {
                                                        "state": "pending",
                                                        "activeAt": "2026-12-02T14:04:00Z",
                                                        "annotations": {
                                                            "summary": "2 despliegue FAILED",
                                                            "description": "Otro slice.",
                                                            "action": "Revisar Temporal en Detalle.",
                                                        },
                                                    },
                                                ],
                                            },
                                            {
                                                "type": "alerting",
                                                "name": "CuotaAlta",
                                                "state": "inactive",
                                                "lastEvaluation": "2026-12-02T14:05:00Z",
                                                "labels": {"severity": "warning", "category": "USUARIOS"},
                                                "annotations": {
                                                    "idle_summary": "Consumo de cuota por usuario (< 90%)",
                                                    "idle_description": "Vigila si algun consumidor supera el 90%.",
                                                    "summary": "Consumidor {{ $labels.codigo }} al {{ $value }}%",
                                                    "description": "Cerca del limite de {{ $labels.recurso }}.",
                                                    "action": "Revisar cuota del consumidor.",
                                                },
                                                "alerts": [],
                                            },
                                        ]
                                    }
                                ]
                            }
                        }
                    )
                return _Resp({"status": "success", "data": {"result": []}})

        with mock.patch.object(monitoring, "_get_http", return_value=_FakeHttp()):
            snap = asyncio.run(monitoring.fetch_prometheus_snapshot())

        self.assertTrue(snap["connected"])
        self.assertEqual(len(snap["alerts"]), 3)
        firing, pending, inactive = snap["alerts"]
        self.assertEqual(firing.category, "DESPLIEGUE")
        self.assertEqual(firing.state, "firing")
        self.assertEqual(firing.action, "Revisar Temporal en Detalle.")
        self.assertEqual(firing.active_at, "2026-12-02T14:00:00Z")
        self.assertEqual(firing.last_evaluation, "2026-12-02T14:05:00Z")
        self.assertEqual(pending.state, "pending")
        self.assertEqual(pending.active_at, "2026-12-02T14:04:00Z")
        self.assertEqual(inactive.category, "USUARIOS")
        self.assertEqual(inactive.summary, "Consumo de cuota por usuario (< 90%)")
        self.assertEqual(inactive.description, "Vigila si algun consumidor supera el 90%.")
        self.assertEqual(inactive.last_evaluation, "2026-12-02T14:05:00Z")
        self.assertEqual(inactive.action, "Revisar cuota del consumidor.")


if __name__ == "__main__":
    unittest.main(verbosity=2)
