"""Prometheus exporter for Linux and OpenStack physical nodes via gateway SSH."""

from __future__ import annotations

import logging
import os
import re
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass

import psycopg
from prometheus_client import CollectorRegistry, Gauge, start_http_server

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s [infra-exporter] %(message)s",
)
logger = logging.getLogger("infra-exporter")

PHYSICAL_IFACE_RE = re.compile(r"^(en[osp]\d+|eth\d+)$")

REMOTE_PROBE_SCRIPT = """
awk '/^cpu /{print "CPU1",$2,$3,$4,$5,$6,$7,$8}' /proc/stat
sleep 0.25
awk '/^cpu /{print "CPU2",$2,$3,$4,$5,$6,$7,$8}' /proc/stat
awk '/^(MemTotal|MemAvailable):/{print "MEM",$1,$2}' /proc/meminfo
awk '{print "LOAD",$1,$2}' /proc/loadavg
df -B1 / | awk 'NR==2{print "DISK",$2,$3,$4}'
awk '{sub(/^[ \t]+/, ""); if (NR>2 && $0 !~ /^lo:/){split($0, a, /[: ]+/); print "NET", a[1], a[2], a[10]}}' /proc/net/dev
echo "VMS" $(pgrep -cf 'qemu-system' 2>/dev/null || echo 0)
""".strip()

HEADNODE_PROBE_SCRIPT = (
    REMOTE_PROBE_SCRIPT
    + "\n"
    + """
for svc in keystone:5000 nova:8774 neutron:9696 glance:9292 horizon:80; do
  name=${svc%%:*}
  port=${svc##*:}
  if (echo >/dev/tcp/127.0.0.1/$port) >/dev/null 2>&1; then
    echo "OSAPI $name 1"
  else
    echo "OSAPI $name 0"
  fi
done
""".strip()
)


@dataclass(frozen=True)
class HostTarget:
    host_id: str
    ip: str
    ssh_port: int
    zona: str
    cluster: str
    role: str


@dataclass(frozen=True)
class HostSample:
    up: int
    cpu_pct: float = 0.0
    ram_total_bytes: float = 0.0
    ram_used_bytes: float = 0.0
    ram_avail_bytes: float = 0.0
    ram_pct: float = 0.0
    disk_total_bytes: float = 0.0
    disk_used_bytes: float = 0.0
    disk_pct: float = 0.0
    load1: float = 0.0
    load5: float = 0.0
    net_rx_bytes: float = 0.0
    net_tx_bytes: float = 0.0
    vms_running: int = 0
    openstack_apis: dict[str, int] | None = None


def _cpu_totals(parts: list[str]) -> tuple[int, int]:
    values = [int(x) for x in parts[:7]]
    idle = values[3] + values[4]
    total = sum(values)
    return idle, total


def parse_probe_output(raw: str) -> HostSample:
    """Parse stdout emitted by REMOTE_PROBE_SCRIPT / HEADNODE_PROBE_SCRIPT."""
    cpu1: tuple[int, int] | None = None
    cpu2: tuple[int, int] | None = None
    mem_kb: dict[str, int] = {}
    load1 = 0.0
    load5 = 0.0
    disk_total = 0.0
    disk_used = 0.0
    rx_phys = 0.0
    tx_phys = 0.0
    rx_all = 0.0
    tx_all = 0.0
    has_phys_iface = False
    vms_running = 0
    os_apis: dict[str, int] = {}

    for line in raw.splitlines():
        tokens = line.strip().split()
        if not tokens:
            continue
        tag = tokens[0]
        if tag == "CPU1" and len(tokens) >= 8:
            cpu1 = _cpu_totals(tokens[1:])
        elif tag == "CPU2" and len(tokens) >= 8:
            cpu2 = _cpu_totals(tokens[1:])
        elif tag == "MEM" and len(tokens) >= 3:
            key = tokens[1].rstrip(":")
            mem_kb[key] = int(tokens[2])
        elif tag == "LOAD" and len(tokens) >= 3:
            load1, load5 = float(tokens[1]), float(tokens[2])
        elif tag == "DISK" and len(tokens) >= 4:
            disk_total = float(tokens[1])
            disk_used = float(tokens[2])
        elif tag == "NET" and len(tokens) >= 4:
            iface = tokens[1]
            rx, tx = float(tokens[2]), float(tokens[3])
            rx_all += rx
            tx_all += tx
            if PHYSICAL_IFACE_RE.match(iface):
                has_phys_iface = True
                rx_phys += rx
                tx_phys += tx
        elif tag == "VMS" and len(tokens) >= 2:
            vms_running = int(tokens[1])
        elif tag == "OSAPI" and len(tokens) >= 3:
            os_apis[tokens[1]] = int(tokens[2])

    cpu_pct = 0.0
    if cpu1 and cpu2:
        total_delta = cpu2[1] - cpu1[1]
        idle_delta = cpu2[0] - cpu1[0]
        if total_delta > 0:
            cpu_pct = round(max(0.0, min(100.0, (1.0 - idle_delta / total_delta) * 100.0)), 2)

    ram_total = float(mem_kb.get("MemTotal", 0)) * 1024.0
    ram_avail = float(mem_kb.get("MemAvailable", 0)) * 1024.0
    ram_used = max(0.0, ram_total - ram_avail)
    ram_pct = round((ram_used / ram_total) * 100.0, 2) if ram_total > 0 else 0.0
    disk_pct = round((disk_used / disk_total) * 100.0, 2) if disk_total > 0 else 0.0

    return HostSample(
        up=1,
        cpu_pct=cpu_pct,
        ram_total_bytes=ram_total,
        ram_used_bytes=ram_used,
        ram_avail_bytes=ram_avail,
        ram_pct=ram_pct,
        disk_total_bytes=disk_total,
        disk_used_bytes=disk_used,
        disk_pct=disk_pct,
        load1=load1,
        load5=load5,
        net_rx_bytes=rx_phys if has_phys_iface else rx_all,
        net_tx_bytes=tx_phys if has_phys_iface else tx_all,
        vms_running=vms_running,
        openstack_apis=os_apis or None,
    )


def load_targets(database_url: str | None, headnode_port: int) -> list[HostTarget]:
    """Load physical hosts from PostgreSQL plus OpenStack headnode."""
    targets: list[HostTarget] = []
    if database_url:
        try:
            with psycopg.connect(database_url, connect_timeout=4) as conn:
                with conn.cursor() as cur:
                    cur.execute(
                        """
                        SELECT srv.id, host(srv.ip_serv), srv.ssh_port,
                               COALESCE(z.nombre, 'unknown'),
                               COALESCE(c.nombre, 'unknown')
                        FROM slices.servidor srv
                        LEFT JOIN slices.zona_disponibilidad z ON z.id = srv.zona_id
                        LEFT JOIN slices.cluster c ON c.id = z.cluster_id
                        ORDER BY srv.id
                        """
                    )
                    for sid, ip, port, zona, cluster in cur.fetchall():
                        targets.append(
                            HostTarget(
                                host_id=str(sid),
                                ip=str(ip),
                                ssh_port=int(port),
                                zona=str(zona),
                                cluster=str(cluster),
                                role="worker",
                            )
                        )
        except Exception as exc:
            logger.warning("Could not query servers from PostgreSQL: %s", exc)

    if headnode_port > 0:
        targets.append(
            HostTarget(
                host_id="headnode",
                ip="192.168.202.1",
                ssh_port=headnode_port,
                zona="openst-1",
                cluster="openstack",
                role="headnode",
            )
        )
    return targets


def probe_host(
    target: HostTarget,
    *,
    gateway_ip: str,
    ssh_user: str,
    ssh_key: str | None,
    known_hosts: str | None,
    ssh_timeout: int,
) -> HostSample:
    """Execute read-only telemetry script over gateway SSH for one host."""
    script = HEADNODE_PROBE_SCRIPT if target.role == "headnode" else REMOTE_PROBE_SCRIPT
    cmd = [
        "ssh",
        "-p",
        str(target.ssh_port),
        "-o",
        "BatchMode=yes",
        "-o",
        f"ConnectTimeout={ssh_timeout}",
    ]
    if ssh_key and os.path.isfile(ssh_key):
        cmd.extend(["-i", ssh_key])
    if known_hosts and os.path.isfile(known_hosts):
        cmd.extend(["-o", f"UserKnownHostsFile={known_hosts}"])
    else:
        cmd.extend(["-o", "StrictHostKeyChecking=accept-new"])
    cmd.extend([f"{ssh_user}@{gateway_ip}", "bash", "-s"])

    try:
        proc = subprocess.run(
            cmd,
            input=script,
            capture_output=True,
            text=True,
            timeout=ssh_timeout + 4,
            check=False,
        )
    except Exception as exc:
        logger.debug("SSH probe error for %s (%s): %s", target.host_id, target.ssh_port, exc)
        return HostSample(up=0)

    if proc.returncode != 0:
        logger.debug(
            "SSH probe failed for %s (%s): rc=%s err=%s",
            target.host_id,
            target.ssh_port,
            proc.returncode,
            proc.stderr.strip(),
        )
        return HostSample(up=0)

    return parse_probe_output(proc.stdout)


class InfraMetrics:
    """Hold Prometheus gauges and synchronize them safely from poll results."""

    def __init__(self, registry: CollectorRegistry) -> None:
        labels = ["host_id", "ip", "zona", "cluster", "role"]
        self.up = Gauge("cloudg3_host_up", "1 if physical host responded via SSH", labels, registry=registry)
        self.cpu_pct = Gauge("cloudg3_host_cpu_usage_percent", "Real CPU utilization %", labels, registry=registry)
        self.ram_total = Gauge("cloudg3_host_ram_total_bytes", "Physical RAM total bytes", labels, registry=registry)
        self.ram_used = Gauge("cloudg3_host_ram_used_bytes", "Physical RAM used bytes", labels, registry=registry)
        self.ram_avail = Gauge("cloudg3_host_ram_available_bytes", "Physical RAM available bytes", labels, registry=registry)
        self.ram_pct = Gauge("cloudg3_host_ram_usage_percent", "Real RAM usage %", labels, registry=registry)
        self.disk_total = Gauge("cloudg3_host_disk_total_bytes", "Root disk total bytes", labels, registry=registry)
        self.disk_used = Gauge("cloudg3_host_disk_used_bytes", "Root disk used bytes", labels, registry=registry)
        self.disk_pct = Gauge("cloudg3_host_disk_usage_percent", "Root disk usage %", labels, registry=registry)
        self.load1 = Gauge("cloudg3_host_load1", "1-minute load average", labels, registry=registry)
        self.load5 = Gauge("cloudg3_host_load5", "5-minute load average", labels, registry=registry)
        self.net_rx = Gauge("cloudg3_host_net_rx_bytes_total", "Cumulative RX bytes", labels, registry=registry)
        self.net_tx = Gauge("cloudg3_host_net_tx_bytes_total", "Cumulative TX bytes", labels, registry=registry)
        self.vms = Gauge("cloudg3_host_vms_running", "Running QEMU VM processes", labels, registry=registry)
        self.os_api = Gauge(
            "cloudg3_openstack_api_up",
            "1 if OpenStack API port responds on headnode",
            ["service"],
            registry=registry,
        )
        self._lock = threading.Lock()

    def apply(self, results: list[tuple[HostTarget, HostSample]]) -> None:
        with self._lock:
            for target, sample in results:
                lbl = [target.host_id, target.ip, target.zona, target.cluster, target.role]
                self.up.labels(*lbl).set(sample.up)
                self.cpu_pct.labels(*lbl).set(sample.cpu_pct)
                self.ram_total.labels(*lbl).set(sample.ram_total_bytes)
                self.ram_used.labels(*lbl).set(sample.ram_used_bytes)
                self.ram_avail.labels(*lbl).set(sample.ram_avail_bytes)
                self.ram_pct.labels(*lbl).set(sample.ram_pct)
                self.disk_total.labels(*lbl).set(sample.disk_total_bytes)
                self.disk_used.labels(*lbl).set(sample.disk_used_bytes)
                self.disk_pct.labels(*lbl).set(sample.disk_pct)
                self.load1.labels(*lbl).set(sample.load1)
                self.load5.labels(*lbl).set(sample.load5)
                self.net_rx.labels(*lbl).set(sample.net_rx_bytes)
                self.net_tx.labels(*lbl).set(sample.net_tx_bytes)
                self.vms.labels(*lbl).set(sample.vms_running)
                if sample.openstack_apis is not None:
                    for svc, val in sample.openstack_apis.items():
                        self.os_api.labels(service=svc).set(val)


def main() -> None:
    port = int(os.getenv("INFRA_EXPORTER_PORT", "9102"))
    interval = max(5, int(os.getenv("INFRA_SCRAPE_INTERVAL", "20")))
    ssh_timeout = max(2, int(os.getenv("INFRA_SSH_TIMEOUT", "6")))
    gateway_ip = os.getenv("ADAPTER_GATEWAY_IP", "10.20.11.250")
    ssh_user = os.getenv("ADAPTER_SSH_USER", "ubuntu")
    ssh_key = os.getenv("ADAPTER_SSH_KEY")
    known_hosts = os.getenv("ADAPTER_KNOWN_HOSTS")
    database_url = os.getenv("DATABASE_URL")
    headnode_port = int(os.getenv("OS_HEADNODE_SSH_PORT", "5821"))

    registry = CollectorRegistry()
    metrics = InfraMetrics(registry)
    start_http_server(port, registry=registry)
    logger.info("infra-exporter listening on :%s (gateway=%s)", port, gateway_ip)

    while True:
        targets = load_targets(database_url, headnode_port)
        if targets:
            with ThreadPoolExecutor(max_workers=min(8, len(targets))) as pool:
                samples = list(
                    pool.map(
                        lambda t: probe_host(
                            t,
                            gateway_ip=gateway_ip,
                            ssh_user=ssh_user,
                            ssh_key=ssh_key,
                            known_hosts=known_hosts,
                            ssh_timeout=ssh_timeout,
                        ),
                        targets,
                    )
                )
            metrics.apply(list(zip(targets, samples)))
        time.sleep(interval)


if __name__ == "__main__":
    main()
