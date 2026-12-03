"""Linux PCs without /proc/cpuinfo Serial must retain their saved device ID."""
import ast
import io
import logging
import os
from pathlib import Path
import re
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock
from agent_test_support import load_agent


class MachineSerialTests(unittest.TestCase):
    def load_serial_function(self, filename, directory):
        source = Path(__file__).parents[1] / filename
        function = next(node for node in ast.parse(source.read_text()).body
                        if isinstance(node, ast.FunctionDef) and node.name == 'get_machine_serial')
        uuid = SimpleNamespace(uuid4=Mock(return_value=SimpleNamespace(hex='0123456789abcdef0123456789abcdef')))

        def read_file(path, *args, **kwargs):
            if str(path) == '/proc/cpuinfo':
                return io.StringIO('processor : 0\nmodel name : Embedded PC\n')
            return open(path, *args, **kwargs)

        scope = dict(os=os, re=re, logging=logging, uuid=uuid, BASE_DIR=directory,
                     IS_WINDOWS=False, IS_RASPBERRY_PI=True, open=read_file)
        load_agent({'get_machine_serial'}, scope, source)
        return scope['get_machine_serial'], uuid

    def test_linux_fallback_id_survives_agent_restart(self):
        for filename in ('agent_universal.py', 'agent_test.py'):
            with self.subTest(agent=filename), tempfile.TemporaryDirectory() as directory:
                get_serial, uuid = self.load_serial_function(filename, directory)
                self.assertEqual(get_serial(), 'PI_0123456789ab')
                uuid.uuid4.return_value = SimpleNamespace(hex='abcdef0123456789abcdef0123456789')
                self.assertEqual(get_serial(), 'PI_0123456789ab')
                uuid.uuid4.assert_called_once()

    def test_existing_ids_are_preserved_without_case_changes(self):
        for filename in ('agent_universal.py', 'agent_test.py'):
            for serial in ('PI_0bd46c72e7be', 'PI_AbCdEf123456', 'LP_ABCDEF123456', '10000000abcdef01'):
                with self.subTest(agent=filename, serial=serial), tempfile.TemporaryDirectory() as directory:
                    (Path(directory) / 'device_id.txt').write_text(serial)
                    get_serial, uuid = self.load_serial_function(filename, directory)
                    self.assertEqual(get_serial(), serial)
                    uuid.uuid4.assert_not_called()

    def test_corrupt_id_is_not_reused(self):
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / 'device_id.txt').write_text('PI_not-a-hardware-id')
            get_serial, _ = self.load_serial_function('agent_universal.py', directory)
            self.assertEqual(get_serial(), 'PI_0123456789ab')


class ChipDetectorTests(unittest.TestCase):
    source = Path(__file__).parents[1] / 'agent_universal.py'

    def load(self, names, values):
        scope = {'logging': logging, 'CHIP_DETECT_BAUD_HINTS': {},
                 'UNICORE_VERSION_COMMAND': b'version\r\n', **values}
        return load_agent(names, scope, self.source)

    @staticmethod
    def serial_context():
        serial = MagicMock()
        serial.__enter__.return_value = serial
        serial.__exit__.return_value = False
        return serial

    def test_baud_hints_prioritize_known_rate_and_empty_read_backoff_stops_after_data(self):
        scope = self.load({'_ordered_baud_rates', '_remember_baud_hint', '_wait_after_empty_serial_read'}, {
            'time': SimpleNamespace(sleep=Mock()),
        })
        self.assertEqual(scope['_ordered_baud_rates']('/dev/ttyUSB0', [115200, 9600]), [115200, 9600])
        scope['_remember_baud_hint']('/dev/ttyUSB0', 9600)
        self.assertEqual(scope['_ordered_baud_rates']('/dev/ttyUSB0', [115200, 9600]), [9600, 115200])
        self.assertEqual(scope['_ordered_baud_rates']('/dev/ttyUSB0', [115200]), [115200])
        self.assertEqual(scope['_ordered_baud_rates']('', [115200]), [115200])
        self.assertEqual(scope['_wait_after_empty_serial_read'](False, 0), (0, False))
        self.assertEqual(scope['_wait_after_empty_serial_read'](True, 0), (1, False))
        self.assertEqual(scope['_wait_after_empty_serial_read'](True, 1), (2, False))
        self.assertEqual(scope['_wait_after_empty_serial_read'](True, 2), (3, True))

    def test_wait_for_serial_response_reads_data_then_stops_after_three_idle_reads(self):
        clock = Mock(side_effect=[0.0, 0.0, 0.01, 0.02, 0.03])
        time = SimpleNamespace(time=clock, sleep=Mock())
        state = {'reads': 0}

        class Port:
            read = Mock(return_value=b'data')

            @property
            def in_waiting(self):
                state['reads'] += 1
                return 4 if state['reads'] == 1 else 0

        scope = self.load({'_wait_for_serial_response'}, {'time': time})
        port = Port()
        self.assertEqual(scope['_wait_for_serial_response'](port, 0.1), b'data')
        port.read.assert_called_once_with(4)
        self.assertEqual(time.sleep.call_count, 3)

    def test_active_unicore_and_ublox_probes_record_successful_baud(self):
        unicore_serial = self.serial_context()
        scope = self.load({'_probe_unicore'}, {
            'serial': SimpleNamespace(Serial=Mock(return_value=unicore_serial)),
            '_wait_for_serial_response': Mock(side_effect=[b'', b'UM982 version']),
        })
        result = scope['_probe_unicore']('/dev/ttyUSB1', 115200)
        self.assertEqual(result, {'port': '/dev/ttyUSB1', 'type': 'Unicorecomm', 'baud': 115200})
        self.assertEqual(scope['CHIP_DETECT_BAUD_HINTS']['/dev/ttyUSB1'], 115200)
        self.assertEqual(unicore_serial.write.call_count, 2)

        ublox_serial = self.serial_context()
        scope = self.load({'_probe_ublox'}, {
            'serial': SimpleNamespace(Serial=Mock(return_value=ublox_serial)),
            '_wait_for_serial_response': Mock(return_value=b'\xB5\x62\x0A\x04'),
        })
        result = scope['_probe_ublox']('/dev/ttyUSB2', 460800)
        self.assertEqual(result, {'port': '/dev/ttyUSB2', 'type': 'Ublox', 'baud': 460800})
        self.assertEqual(scope['CHIP_DETECT_BAUD_HINTS']['/dev/ttyUSB2'], 460800)

    def test_active_and_passive_scans_skip_bluetooth_and_return_first_receiver(self):
        result = {'port': '/dev/ttyUSB2', 'type': 'Ublox', 'baud': 9600}
        probe = Mock(side_effect=[None, result])
        scope = self.load({'_probe_active_ports'}, {
            '_is_non_receiver_port': lambda name: 'bluetooth' in name.lower(),
            '_probe_active_port': probe,
            '_ordered_baud_rates': lambda port, rates: rates,
        })
        ports = [SimpleNamespace(device='Bluetooth-Incoming-Port'),
                 SimpleNamespace(device='/dev/ttyUSB1'), SimpleNamespace(device='/dev/ttyUSB2')]
        self.assertEqual(scope['_probe_active_ports'](ports, [9600]), result)
        self.assertEqual(probe.call_args_list, [
            unittest.mock.call('/dev/ttyUSB1', [9600]), unittest.mock.call('/dev/ttyUSB2', [9600]),
        ])

        serial = self.serial_context()
        scope = self.load({'_probe_passive_port'}, {
            'serial': SimpleNamespace(Serial=Mock(return_value=serial)),
            '_wait_for_serial_response': Mock(return_value=b'$GPTEST'),
            '_remember_baud_hint': Mock(),
        })
        self.assertEqual(scope['_probe_passive_port']('/dev/ttyUSB0', [115200]),
                         {'port': '/dev/ttyUSB0', 'type': 'Generic_NMEA', 'baud': 115200})

    def test_robust_scan_handles_empty_ports_active_success_and_passive_fallback(self):
        ports = []
        active = Mock(return_value=None)
        passive = Mock(return_value=None)
        scope = self.load({'find_chip_robustly'}, {
            'serial': SimpleNamespace(tools=SimpleNamespace(list_ports=SimpleNamespace(comports=lambda: ports))),
            '_probe_active_ports': active,
            '_probe_passive_ports': passive,
        })
        unknown = {'port': None, 'type': 'UNKNOWN', 'baud': None}
        self.assertEqual(scope['find_chip_robustly'](), unknown)
        active.assert_not_called()

        ports.append(SimpleNamespace(device='/dev/ttyUSB0'))
        active.return_value = {'port': '/dev/ttyUSB0', 'type': 'Ublox', 'baud': 115200}
        self.assertEqual(scope['find_chip_robustly'](), active.return_value)
        passive.assert_not_called()

        active.return_value = None
        passive.return_value = {'port': '/dev/ttyUSB0', 'type': 'RTCM3_Source', 'baud': 9600}
        self.assertEqual(scope['find_chip_robustly'](), passive.return_value)
        passive.assert_called_once()
