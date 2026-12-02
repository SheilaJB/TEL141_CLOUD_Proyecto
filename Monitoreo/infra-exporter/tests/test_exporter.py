import sys
import types
import unittest
from pathlib import Path

if "psycopg" not in sys.modules:
    sys.modules["psycopg"] = types.ModuleType("psycopg")

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from exporter import parse_probe_output


SAMPLE_OUTPUT = """
CPU1 100 0 50 850 0 0 0
CPU2 120 0 60 920 0 0 0
MEM MemTotal 4096000
MEM MemAvailable 2048000
LOAD 0.42 0.35
DISK 10000000000 2500000000 7500000000
NET ens3 102400 204800
NET ens4 500 1000
NET veth123 999999 999999
VMS 3
OSAPI keystone 1
OSAPI nova 1
OSAPI neutron 1
OSAPI glance 0
"""


class TestInfraExporter(unittest.TestCase):
    def test_parse_probe_output_metrics(self):
        sample = parse_probe_output(SAMPLE_OUTPUT)
        self.assertEqual(sample.up, 1)
        self.assertEqual(sample.cpu_pct, 30.0)
        self.assertEqual(sample.ram_pct, 50.0)
        self.assertEqual(sample.disk_pct, 25.0)
        self.assertEqual(sample.load1, 0.42)
        self.assertEqual(sample.load5, 0.35)
        self.assertEqual(sample.net_rx_bytes, 102900.0)
        self.assertEqual(sample.net_tx_bytes, 205800.0)
        self.assertEqual(sample.vms_running, 3)
        self.assertEqual(
            sample.openstack_apis,
            {"keystone": 1, "nova": 1, "neutron": 1, "glance": 0},
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
