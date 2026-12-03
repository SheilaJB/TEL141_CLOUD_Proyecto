from datetime import datetime
from typing import Any, Dict, List, Optional
from pydantic import BaseModel, Field


class UserIdentity(BaseModel):
    user_id: int
    role: str
    service_level: Optional[str] = None


class FlavorResponse(BaseModel):
    id: int
    name: str
    descripcion: str
    vcpu: int
    vram_mb: int
    vdisk_mb: int
    activo: bool


class ImageResponse(BaseModel):
    id: int
    nombre: str
    cluster_compatible: Optional[int] = None
    ruta_referencia: str
    cloud_init: bool
    contador_refs: int
    estado: str


class ZoneResponse(BaseModel):
    id: int
    nombre: str
    cluster_id: Optional[int] = None
    estado: str
    cpu_allocation_ratio_default: float
    cpu_allocation_ratio_limit: float
    ram_allocation_ratio_default: float
    ram_allocation_ratio_limit: float
    disk_allocation_ratio_default: float
    disk_allocation_ratio_limit: float
    niveles: List[str] = []


class QuotaUsage(BaseModel):
    recurso: str
    prometido: float
    consumido_activos: float
    reservado_pendientes: float
    disponible: float


class UserQuotaSummary(BaseModel):
    usuario_id: int
    nivel: Optional[str] = None
    cuotas: List[QuotaUsage]


class SliceSummary(BaseModel):
    id: int
    nombre: str
    estado: str
    zona_id: Optional[int] = None
    zona_nombre: Optional[str] = None
    vlan_s: Optional[int] = None
    version_activa_id: Optional[int] = None
    version_activa_numero: Optional[int] = None
    usuario_id: int
    fecha_creacion: datetime
    fecha_modificacion: datetime


class SliceNodeDetail(BaseModel):
    id: str
    name: str
    flavor_id: int
    flavor_name: Optional[str] = None
    vcpu: Optional[int] = None
    vram_mb: Optional[int] = None
    vdisk_mb: Optional[int] = None
    imagen_id: int
    imagen_nombre: Optional[str] = None
    cloud_init: bool = False
    estado_nodo: str
    pid: Optional[int] = None
    puerto_vnc: Optional[int] = None
    servidor_id: Optional[int] = None
    servidor_ip: Optional[str] = None
    ssh_port: Optional[int] = None
    gateway_ip: Optional[str] = None
    cluster_nombre: Optional[str] = None


class SlicePortDetail(BaseModel):
    id: str
    name: Optional[str] = None
    nodo_id: str
    nodo_name: Optional[str] = None
    public: bool
    mac: Optional[str] = None
    ip: Optional[str] = None
    vlan_tag: Optional[int] = None
    ns: Optional[str] = None


class SliceLinkDetail(BaseModel):
    id: str
    name: str
    puertos: List[SlicePortDetail] = []


class SliceTopology(BaseModel):
    slice_id: int
    nombre: str
    estado: str
    zona_id: Optional[int] = None
    vlan_s: Optional[int] = None
    version_id: Optional[int] = None
    numero_version: Optional[int] = None
    spec: Optional[Dict[str, Any]] = None
    nodos: List[SliceNodeDetail] = []
    enlaces: List[SliceLinkDetail] = []


class RequestSummary(BaseModel):
    id: int
    deployment_id: int
    slice_id: int
    slice_nombre: str
    usuario_id: int
    usuario_codigo: str
    estado: str
    operador_id: Optional[int] = None
    fecha_sol: datetime
    motivo: Optional[str] = None
    tipo_deployment: str


class ServerDetail(BaseModel):
    id: int
    ip_serv: str
    mac_serv: str
    total_cpu_cores: int
    total_ram_mb: int
    total_disk_mb: int
    vcpu_reserved: int
    vram_mb_reserved: int
    vdisk_mb_reserved: int
    zona_id: Optional[int] = None
    zona_nombre: Optional[str] = None
    estado: str
    cpu_usage_pct: float
    ram_usage_pct: float
    disk_usage_pct: float


class UserAdminView(BaseModel):
    id: int
    codigo: str
    rol: str
    nivel: Optional[str] = None
    estado: str
    fecha_creacion: datetime


class ClusterMetrics(BaseModel):
    total_slices: int
    running_slices: int
    draft_slices: int
    total_nodes: int
    running_nodes: int
    pending_approvals: int
    active_servers: int
    total_vcpu_allocated: int
    total_vram_mb_allocated: int
    total_vdisk_mb_allocated: int


class ServiceHealthItem(BaseModel):
    job: str
    instance: str
    up: bool
    last_error: Optional[str] = None


class TemporalQueueStatus(BaseModel):
    queue: str
    workers_online: int
    identities: List[str] = []


class DeploymentStateCount(BaseModel):
    estado: str
    total: int


class ClusterCapacityMonitor(BaseModel):
    zona: str
    cluster: str
    servers_total: int
    servers_up: int
    reserved_cpu_pct: float
    reserved_ram_pct: float
    reserved_disk_pct: float
    real_cpu_pct: Optional[float] = None
    real_ram_pct: Optional[float] = None
    real_disk_pct: Optional[float] = None
    vms_running_real: Optional[int] = None


class HostRuntimeMetric(BaseModel):
    host_id: str
    ip: str
    zona: str
    cluster: str
    role: str
    up: bool
    cpu_pct: float
    ram_pct: float
    disk_pct: float
    load1: float
    vms_running: int


class ContainerMetric(BaseModel):
    name: str
    ram_mb: float
    cpu_pct: float


class AlertRuleItem(BaseModel):
    name: str
    category: str = "GENERAL"
    severity: str
    state: str
    summary: str
    description: str
    action: Optional[str] = None
    active_at: Optional[str] = None
    last_evaluation: Optional[str] = None


class MonitoringOverview(BaseModel):
    prometheus_connected: bool
    temporal_connected: bool
    targets: List[ServiceHealthItem] = []
    queues: List[TemporalQueueStatus] = []
    deployments_by_state: List[DeploymentStateCount] = []
    success_rate_pct: float = 0.0
    public_ips_used: int = 0
    public_ips_total: int = 253
    app_host: Optional[Dict[str, float]] = None
    zones: List[ClusterCapacityMonitor] = []
    hosts: List[HostRuntimeMetric] = []
    containers: List[ContainerMetric] = []
    openstack_apis: Dict[str, bool] = {}
    alerts: List[AlertRuleItem] = []


class TemporalPendingActivity(BaseModel):
    activity_id: str
    activity_type: str
    state: str
    attempt: int
    worker_identity: Optional[str] = None
    last_failure: Optional[str] = None


class TemporalStepItem(BaseModel):
    event_id: int
    activity_id: str
    activity_type: str
    task_queue: str
    worker_identity: Optional[str] = None
    status: str
    attempt: int = 1
    started_at: Optional[str] = None
    finished_at: Optional[str] = None
    duration_ms: Optional[int] = None
    error: Optional[str] = None


class DeploymentMonitorItem(BaseModel):
    id: int
    slice_id: int
    slice_nombre: str
    cluster: str
    zona: str
    usuario_codigo: str
    tipo: str
    estado: str
    approval_estado: Optional[str] = None
    workflow_id: Optional[str] = None
    run_id: Optional[str] = None
    temporal_status: Optional[str] = None
    current_activity: Optional[str] = None
    created_at: datetime
    finished_at: Optional[datetime] = None
    duration_seconds: Optional[float] = None
    links_created: int = 0
    links_total: int = 0
    ports_attached: int = 0
    ports_total: int = 0
    nodes_running: int = 0
    nodes_total: int = 0
    error_message: Optional[str] = None


class DeploymentMonitorDetail(DeploymentMonitorItem):
    temporal_connected: bool = False
    pending_activities: List[TemporalPendingActivity] = []
    steps: List[TemporalStepItem] = []

