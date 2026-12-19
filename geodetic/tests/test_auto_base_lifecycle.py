"""Exercise receiver configuration, correction routing and cancellation without hardware."""
import ast
import asyncio
import base64
import copy
from decimal import Decimal, ROUND_DOWN
from collections import OrderedDict
import importlib.util
import logging
import math
import statistics
import struct
from pathlib import Path
from queue import Queue, Empty, Full
import re
import threading
import time
from types import SimpleNamespace
from typing import Callable
import unittest
from unittest.mock import AsyncMock, Mock
from agent_test_support import load_agent

ROOT = Path(__file__).resolve().parents[2]
AGENT = ROOT / 'geodetic/agent_universal.py'


def load(names, scope):
    return load_agent(names, scope, AGENT)


async def yield_only(seconds):
    await asyncio.sleep(0)


class Receiver:
    """Small wire-level TMODE3 emulator: only valid UBX packets change mode."""
    def __init__(self, packet, *, reject=False, fragment=4096):
        self.packet = packet
        self.values = {}
        self.reject = reject
        self.fragment = fragment
        self.writes = []
        self.buffer = bytearray()
        self.timeout = 2
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.closed = True

    @property
    def in_waiting(self):
        return len(self.buffer)

    def reset_input_buffer(self):
        self.buffer.clear()

    def write(self, data):
        data = bytes(data)
        self.writes.append(data)
        if data[:2] != b'\xb5\x62':
            return len(data)
        length = int.from_bytes(data[4:6], 'little')
        self.assert_valid(data, length)
        if data[2:4] == b'\x06\x71':
            if length == 40 and not self.reject:
                self.packet = data
            elif length == 0:
                # Mix NMEA and ACK traffic with the actual receiver readback.
                self.buffer.extend(b'$GNGGA,test\r\n' + self.packet)
        if data[2:4] == b'\x06\x8a' and not self.reject:
            offset = 10
            while offset < len(data)-2:
                key = int.from_bytes(data[offset:offset+4],'little')
                size = {1:1,2:1,3:2,4:4,5:8}[key>>28]
                self.values[key] = data[offset+4:offset+4+size]
                offset += 4+size
        if data[2:4] == b'\x06\x8b':
            body = b'\x01'+data[7:10]
            for offset in range(10,len(data)-2,4):
                key = int.from_bytes(data[offset:offset+4],'little')
                body += data[offset:offset+4]+self.values.get(key,bytes({1:1,2:1,3:2,4:4,5:8}[key>>28]))
            header = b'\xb5\x62\x06\x8b'+len(body).to_bytes(2,'little')+body
            a = b = 0
            for byte in header[2:]:
                a=(a+byte)&255; b=(b+a)&255
            self.buffer.extend(header+bytes([a,b]))
        return len(data)

    @staticmethod
    def assert_valid(data, length):
        if len(data) != length + 8:
            raise ValueError(f'Invalid UBX packet length: {len(data)} != {length + 8}')
        a = b = 0
        for byte in data[2:-2]:
            a = (a + byte) & 255
            b = (b + a) & 255
        if data[-2:] != bytes([a, b]):
            raise ValueError('Invalid UBX checksum')

    def flush(self):
        pass

    def read(self, count):
        count = min(count, self.fragment)
        result = bytes(self.buffer[:count])
        del self.buffer[:count]
        return result


class AutoBaseTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.scope = load({'_ubx_cfg_values', '_ubx_tmode_fields', '_query_ubx_serial', '_verify_ublox_values', '_ubx_packet', '_verify_ublox_tmode', '_is_rtk_usable_status',
                           '_get_fresh_outbound_gga', '_apply_rover_mode_to_chip', '_apply_base_mode_to_chip'},
                          dict(struct=struct, Decimal=Decimal, ROUND_DOWN=ROUND_DOWN, asyncio=SimpleNamespace(sleep=yield_only), time=time, logging=logging,
                               GNSSReader=object, serial_port_lock=threading.Lock(),
                               _runtime_serial_baud=lambda **kwargs: 115200))
        self.packet = self.scope['_ubx_packet']
        self.rover = self.packet(6, 0x71, bytes(40))
        self.reader = SimpleNamespace(pause=Mock(), resume=Mock())

    def fixed(self):
        spec = importlib.util.spec_from_file_location('command_builder', ROOT / 'cors_dashboard/backend/app/command_builder.py')
        builder = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(builder)
        return builder.build_base_fixed_lla_command('Ublox', 20.232041239, 105.978597812, 2.0, 0.01)[0]

    async def test_rover_opens_correction_input_and_correct_usb_gga(self):
        receiver = Receiver(self.fixed())
        self.scope['serial'] = SimpleNamespace(Serial=lambda *args, **kwargs: receiver)
        await self.scope['_apply_rover_mode_to_chip']('Ublox', 'USB', self.reader)
        self.assertEqual(receiver.values[0x20030001], b'\0')
        keys = {int.from_bytes(p[10:14], 'little'): p[14]
                for p in receiver.writes if p[2:4] == b'\x06\x8a'}
        for key in (0x10730004, 0x10750004, 0x10770004, 0x10780002, 0x209100BD):
            self.assertEqual(keys[key], 1)
        self.assertEqual(keys[0x209102C0], 0)
        self.assertEqual(keys[0x20030001], 0)  # CFG-TMODE-MODE, not navigation settings.
        self.assertNotIn(0x20110001, keys)
        self.assertFalse(any(p[2:4] in (b'\x06\x01',b'\x06\x71',b'\x06\x09') for p in receiver.writes))
        self.reader.resume.assert_called_once()

    async def test_base_writes_valid_mode_and_checks_exact_coordinates(self):
        receiver = Receiver(self.rover, fragment=3)
        self.scope['serial'] = SimpleNamespace(Serial=lambda *args, **kwargs: receiver)
        await self.scope['_apply_base_mode_to_chip']('Ublox', 'USB', 20.232041239, 105.978597812, 2, self.reader)
        self.assertEqual(receiver.values[0x20030001],b'\x02')
        self.assertEqual(receiver.values[0x20030002],b'\x01')
        self.assertTrue(any(p[2:4] == b'\x06\x8b' for p in receiver.writes))

    async def test_receiver_staying_rover_is_failure_and_reader_resumes(self):
        receiver = Receiver(self.rover, reject=True)
        self.scope['serial'] = SimpleNamespace(Serial=lambda *args, **kwargs: receiver)
        with self.assertRaisesRegex(RuntimeError, 'configuration differs'):
            await self.scope['_apply_base_mode_to_chip']('Ublox', 'USB', 20, 105, 2, self.reader)
        self.reader.resume.assert_called_once()

    async def test_base_restore_hp_boundary_never_rounds_to_100(self):
        for sign in (1, -1):
            receiver = Receiver(self.rover)
            self.scope['serial'] = SimpleNamespace(Serial=lambda *args, **kwargs: receiver)
            await self.scope['_apply_base_mode_to_chip'](
                'Ublox', 'USB', sign * 21.1234567996, sign * 105.9876543996, sign * 8.1199996, self.reader)
            for whole_key, hp_key, expected in (
                (0x40030009, 0x2003000c, 21123456799),
                (0x4003000a, 0x2003000d, 105987654399),
                (0x4003000b, 0x2003000e, 81199),
            ):
                whole = int.from_bytes(receiver.values[whole_key], 'little', signed=True)
                hp = int.from_bytes(receiver.values[hp_key], 'little', signed=True)
                self.assertEqual(hp, sign * 99)
                self.assertEqual(whole * 100 + hp, sign * expected)

    def test_readback_timeout_wrong_coordinates_and_nak(self):
        expected = self.fixed()
        receiver = Receiver(self.rover)
        with self.assertRaises(TimeoutError):
            self.scope['_verify_ublox_tmode'](receiver, expected, timeout=0)
        self.assertEqual(receiver.timeout, 2)
        other = bytearray(expected[6:-2])
        other[4] ^= 1
        receiver = Receiver(self.packet(6, 0x71, bytes(other)))
        with self.assertRaisesRegex(RuntimeError, 'coordinates differ'):
            self.scope['_verify_ublox_tmode'](receiver, expected)
        corrupt = bytearray(expected)
        corrupt[-1] ^= 1
        receiver = Receiver(bytes(corrupt) + self.rover)
        with self.assertRaisesRegex(RuntimeError, 'TMODE mismatch'):
            self.scope['_verify_ublox_tmode'](receiver, expected)
        receiver = Receiver(self.packet(5, 0, b'\x06\x71'))
        with self.assertRaisesRegex(RuntimeError, 'rejected'):
            self.scope['_verify_ublox_tmode'](receiver, expected)

    def test_float_and_stale_gga_are_not_accepted_as_fixed(self):
        self.assertTrue(self.scope['_is_rtk_usable_status']('RTK_FIXED'))
        self.assertFalse(self.scope['_is_rtk_usable_status']('RTK_FLOAT'))
        self.scope.update(LAST_RAW_GGA='$GNGGA,test', LAST_RAW_GGA_TS=time.time() - 10)
        self.assertIsNone(self.scope['_get_fresh_outbound_gga'](3))

    async def test_overlapping_transport_commands_do_not_share_serial_session(self):
        events = []
        async def execute(source, data, *args):
            events.append(source + ' start')
            await asyncio.sleep(0)
            events.append(source + ' end')
        scope = load({'process_command'}, dict(asyncio=asyncio,
            command_execution_lock=asyncio.Lock(), _process_command=execute,
            AgentManager=object, GNSSReader=object, mqtt=SimpleNamespace(Client=object)))
        await asyncio.gather(scope['process_command']('mqtt', {}, None, None, None),
                             scope['process_command']('websocket', {}, None, None, None))
        self.assertEqual(events, ['mqtt start', 'mqtt end', 'websocket start', 'websocket end'])

    async def test_cancelling_boot_auto_base_keeps_main_workers_running(self):
        wrapper = next(node for node in ast.parse(AGENT.read_text()).body
                       if isinstance(node, ast.AsyncFunctionDef) and node.name == '_run_startup_auto_base')
        scope = dict(asyncio=asyncio, logging=logging)
        async def auto_setup():
            await asyncio.Event().wait()
        exec(compile(ast.Module(body=[wrapper], type_ignores=[]), str(AGENT), 'exec'), scope)
        for cancel_before_start in (False, True):
            with self.subTest(cancel_before_start=cancel_before_start):
                startup = asyncio.create_task(auto_setup())
                background = asyncio.create_task(asyncio.Event().wait())
                if cancel_before_start:
                    startup.cancel()
                main_workers = asyncio.gather(scope['_run_startup_auto_base'](startup), background)
                await asyncio.sleep(0)
                if not cancel_before_start:
                    startup.cancel()
                await asyncio.gather(startup, return_exceptions=True)
                await asyncio.sleep(0)
                self.assertFalse(main_workers.done(), 'Stopping Auto Base must not shut down the agent')
                background.cancel()
                await asyncio.gather(main_workers, return_exceptions=True)

    async def test_stop_awaits_old_task_cleanup_and_disables_boot_restart(self):
        events = []
        async def old_task():
            try:
                await asyncio.Event().wait()
            finally:
                await asyncio.sleep(0)
                events.append('old task finished restoring receiver')
        task = asyncio.create_task(old_task())
        await asyncio.sleep(0)
        client = SimpleNamespace(stop=Mock(), is_alive=lambda: False)
        scope = load({'_stop_auto_base', '_cleanup_inject_queue'}, dict(
            asyncio=asyncio, active_auto_base_task=task, active_auto_base_client=client,
            subscriber_lock=threading.Lock(), rtcm_subscribers=[], Empty=Empty,
            _compute_any_server_can_push=lambda *args, **kwargs: False))
        agent = SimpleNamespace(config={'auto_base_setup': {'enabled': True}}, save_config=Mock(), get_service_config=lambda: {})
        reader = SimpleNamespace(rtcm_inject_queue=Queue(), resume=Mock())
        reader.rtcm_inject_queue.put(b'old corrections')
        await scope['_stop_auto_base'](agent, reader)
        events.append('ready for new fixed configuration')
        self.assertTrue(task.done())
        self.assertEqual(len(events), 2)
        self.assertFalse(agent.config['auto_base_setup']['enabled'])
        self.assertTrue(reader.rtcm_inject_queue.empty())
        self.assertIsNone(scope['active_auto_base_task'])

    async def test_manual_commit_requires_receiver_readback_after_old_task_stops(self):
        for reject in (False, True):
            with self.subTest(reject=reject):
                receiver = Receiver(self.rover, reject=reject)
                old = {'base_setup_method': 'AUTO_CORS', 'coords': {'lat': 1, 'lon': 2, 'alt': 3}}
                agent = SimpleNamespace(config={'base_config': copy.deepcopy(old)},
                    detected_chip={'port': 'USB'}, save_config=Mock(), restart_services=Mock())
                stopped = AsyncMock()
                scope = load({'_process_command', '_handle_command_execute_raw_commands',
                              '_ubx_packet', '_verify_ublox_tmode'}, dict(
                    asyncio=SimpleNamespace(sleep=yield_only, to_thread=asyncio.to_thread,
                                            iscoroutine=asyncio.iscoroutine), AgentManager=object, GNSSReader=object,
                    mqtt=SimpleNamespace(Client=object), logging=logging, time=time, re=re, copy=copy,
                    base64=base64, seen_command_ids=OrderedDict(), current_state='AUTO_SETUP_WAIT_FIX',
                    _record_command_result=Mock(), send_status=AsyncMock(), is_remote_locked=lambda: False,
                    _persist_seen_command_ids=Mock(),
                    _validate_command_payload=lambda *args: (True, ''), create_lock_file=lambda: True,
                    remove_lock_file=Mock(), _stop_auto_base=stopped, _mark_gnss_data_stale=Mock(),
                    _remember_output_mode_from_original_config=Mock(), _delay_marker_seconds=lambda cmd: None,
                    _runtime_serial_baud=lambda *args: 115200, serial_port_lock=threading.Lock()))
                scope['_COMMAND_HANDLERS'] = {
                    'EXECUTE_RAW_COMMANDS': scope['_handle_command_execute_raw_commands'],
                }
                def open_port(*args, **kwargs):
                    self.assertEqual(stopped.await_count, 1, 'Stop must finish before opening serial')
                    return receiver
                scope['serial'] = SimpleNamespace(Serial=open_port)
                params = {'base_setup_method': 'FIXED_LLA', 'coords': {'lat': 20, 'lon': 105, 'alt': 2}}
                now = int(time.time())
                command = dict(command='EXECUTE_RAW_COMMANDS', command_id='a' * 20, issued_at=now, expires_at=now + 60,
                    payload={'commands_b64': [base64.b64encode(self.fixed()).decode()]},
                    original_config={'mode': 'BASE', 'params': params})
                with self.assertLogs(level='INFO') as logs:
                    await scope['_process_command']('mqtt', command, agent, self.reader, None)
                self.assertEqual(agent.config['base_config'], old if reject else params, logs.output[-6:])
                self.assertEqual(agent.config.get('gnss_config_pending'), reject, logs.output[-6:])
                self.assertEqual(scope['_record_command_result'].call_args.args[2], 'error' if reject else 'success')

    def test_real_reader_loop_writes_queued_corrections_to_serial(self):
        scope = load({'GNSSReader'}, dict(threading=threading, time=time, Queue=Queue,
            Empty=Empty, Full=Full, IS_RASPBERRY_PI=False, is_remote_locked=lambda: False,
            serial_port_lock=threading.Lock(), _mark_gnss_data_stale=Mock(), _telemetry_inc=Mock()))
        reader = object.__new__(scope['GNSSReader'])
        reader.port = 'USB'
        reader.baudrate = 115200
        reader._stop_event = threading.Event()
        reader._pause_event = threading.Event()
        reader._base_queries = Queue(maxsize=1)
        reader._base_query = None
        reader.rtcm_inject_queue = Queue()
        correction = b'\xd3\x00\x03correction'
        reader.rtcm_inject_queue.put(correction)
        reader.log = Mock()
        reader._log_parser_debug_if_due = Mock()
        reader.get_statistics = Mock(return_value={})
        class SerialPort(Receiver):
            def write(self, data):
                self.writes.append(bytes(data))
                reader._stop_event.set()
                return len(data)
        receiver = SerialPort(self.rover)
        scope['serial'] = SimpleNamespace(Serial=lambda *args, **kwargs: receiver,
            SerialException=IOError, tools=SimpleNamespace(list_ports=SimpleNamespace(
                comports=lambda: [SimpleNamespace(device='USB')])))
        reader.run()
        self.assertEqual(receiver.writes, [correction])
        self.assertEqual(reader._inject_bytes_total, len(correction))
        self.assertEqual(reader._inject_total, 1)
        self.assertTrue(receiver.closed)

    async def test_auto_base_failure_never_saves_a_completed_coordinate(self):
        for apply_error, review_only, host, k0, has1025 in ((None, False, 'other.example', 0.9996, False), (RuntimeError('receiver still Rover'), False, 'other.example', 0.9996, False), (None, True, 'vngeonet.vn', 0.9996, True), (None, True, 'other-m3.example', 0.9999, False), (None, True, '14.238.1.125', 0.9999, False)):
            with self.subTest(apply_error=apply_error, review_only=review_only, host=host, k0=k0):
                expected_failure = apply_error
                now = [1000.0]
                reader = SimpleNamespace(pause=Mock(), resume=Mock(), inject_rtcm=Mock())
                client = SimpleNamespace(start=Mock(), stop=Mock(), join=Mock())
                old = {'base_setup_method': 'FIXED_LLA', 'coords': {'lat': 1, 'lon': 2, 'alt': 3}}
                agent = SimpleNamespace(config={'base_config': old, 'auto_base_setup': {
                    'enabled': True, 'review_only': review_only, 'port': 2101, 'ip': host, 'l0_deg': 105, 'k0': k0,
                    'enable_itrf_vn2000_transform': host != '14.238.1.125'}},
                    detected_chip={'type': 'Ublox', 'port': 'USB'}, save_config=Mock(), log=Mock())
                phases = []
                scope = dict(Decimal=Decimal, ROUND_DOWN=ROUND_DOWN, AgentManager=object, GNSSReader=object, mqtt=SimpleNamespace(Client=object),
                    time=SimpleNamespace(time=lambda: now[0]), math=math, logging=logging, copy=copy,
                    DATUM_LOCK=threading.RLock(), _resolve_auto_base_location=Mock(side_effect=AssertionError('Unnecessary backend lookup')),
                    RTCMDatum=lambda: SimpleNamespace(l0=math.radians(105), k0=0.9996,
                        rtcm1021_update=True, rtcm1023_update=False, rtcm1025_update=has1025,
                        projection_1025={},
                        **dict.fromkeys(("dx", "dy", "dz", "rx", "ry", "rz", "kt", "res_b", "res_l", "res_h", "res_n", "res_e", "res_hs"), 0)),
                    _is_valid_vn2000_projection_params=lambda datum: True,
                    _transform_itrf_to_vn2000_neh_and_llh=Mock(return_value=(2300000, 580000, 25, 20.100000000123456, 105.10000000098765, 2.1000123456789)),
                    active_auto_base_client=None, _cleanup_inject_queue=Mock(),
                    _apply_rover_mode_to_chip=AsyncMock(),
                    _apply_base_mode_to_chip=AsyncMock(side_effect=apply_error),
                    _set_auto_base_progress=lambda phase, **kwargs: phases.append(phase),
                    send_status=AsyncMock(), NTRIPClientWorker=lambda *args, **kwargs: client,
                    _plain_mean=statistics.mean, _datum_snapshot=lambda: SimpleNamespace(
                        l0=math.radians(105), k0=0.9996, rtcm1021_update=False,
                        rtcm1023_update=False, rtcm1025_update=False),
                    LAST_RAW_GGA='$GNGGA,test', LAST_RAW_GGA_TS=now[0],
                    LAST_GGA_FIX_STATUS='RTK_FIXED', LAST_GGA_COORD=(20.0, 105.0, 2.0))
                async def advance(seconds):
                    now[0] += seconds
                    scope['LAST_RAW_GGA_TS'] = now[0]
                    await asyncio.sleep(0)
                scope['asyncio'] = SimpleNamespace(sleep=advance, timeout=asyncio.timeout,
                    CancelledError=asyncio.CancelledError, to_thread=asyncio.to_thread)
                load({'auto_base_state_machine', '_run_auto_base_setup', '_get_fresh_outbound_gga',
                      '_is_rtk_usable_status'}, scope)
                with self.assertLogs(level='INFO') as logs:
                    await scope['auto_base_state_machine'](agent, reader, None)
                self.assertEqual(phases[-1], 'failed' if expected_failure else 'ready_for_review', logs.output[-5:])
                self.assertEqual(agent.config['gnss_config_pending'], apply_error is not None)
                self.assertIs(agent.config['base_config'], old)
                scope['_apply_base_mode_to_chip'].assert_awaited_once_with('Ublox', 'USB', 1.0, 2.0, 3.0, reader)
                if not expected_failure:
                    candidate = agent.config['auto_base_candidate']
                    converted = host != '14.238.1.125'
                    self.assertEqual(candidate['averaged_coord']['lat'], '20.100000000' if converted else '20.000000000')
                    self.assertEqual(candidate['transform_applied'], converted)
                    if converted:
                        self.assertEqual(candidate['conversion_report']['calculated_coord'],
                            {'lat': repr(20.100000000123456), 'lon': '105.10000000098765', 'alt': '2.1000123456789'})
                        self.assertEqual(candidate['averaged_coord']['lon'], '105.100000000')
                        self.assertEqual(candidate['averaged_coord']['alt'], '2.1000')
                    self.assertEqual(scope['_transform_itrf_to_vn2000_neh_and_llh'].called, converted)
                    if converted:
                        used = scope['_transform_itrf_to_vn2000_neh_and_llh'].call_args.args[-1]
                        self.assertEqual(used.k0, 0.9996 if has1025 else k0)
                        self.assertEqual(candidate['conversion_report']['projection_source'], 'rtcm1025' if has1025 else 'manual')
                    self.assertEqual(candidate['conversion_report']['projected_coord'],
                        {'north': 2300000, 'east': 580000, 'h': 25} if converted else None)
                scope['_resolve_auto_base_location'].assert_not_called()
                self.assertFalse(agent.config['auto_base_setup']['enabled'])
                self.assertIsNone(scope['active_auto_base_client'])
                self.assertTrue(client.stop.called)
                self.assertTrue(reader.resume.called)

    async def test_review_result_restores_old_base_without_installing_candidate(self):
        old = {'base_setup_method': 'FIXED_LLA', 'coords': {'lat': 21, 'lon': 105, 'alt': 30}}
        candidate = {'averaged_coord': {'lat': '22', 'lon': '106', 'alt': '40'}, 'fixed_samples_only': True}
        for failure in (None, RuntimeError('sampling failed'), asyncio.CancelledError()):
            with self.subTest(failure=type(failure).__name__):
                agent = SimpleNamespace(config={'base_config': copy.deepcopy(old),
                    'auto_base_setup': {'enabled': True, 'review_only': True}},
                    detected_chip={'type': 'Ublox', 'port': 'USB'}, save_config=Mock())
                phases = []
                apply = AsyncMock()
                scope = load({'auto_base_state_machine'}, dict(AgentManager=object, GNSSReader=object,
                    mqtt=SimpleNamespace(Client=object), asyncio=asyncio, copy=copy, logging=logging,
                    _run_auto_base_setup=AsyncMock(return_value=candidate, side_effect=failure),
                    _apply_base_mode_to_chip=apply, _cleanup_inject_queue=Mock(),
                    _set_auto_base_progress=lambda phase, **kwargs: phases.append(phase), send_status=AsyncMock(),
                    active_auto_base_client=None))
                with self.assertLogs(level='ERROR') if isinstance(failure, RuntimeError) else __import__('contextlib').nullcontext():
                    if isinstance(failure, asyncio.CancelledError):
                        with self.assertRaises(asyncio.CancelledError):
                            await scope['auto_base_state_machine'](agent, None, None)
                    else:
                        await scope['auto_base_state_machine'](agent, None, None)
                apply.assert_awaited_once_with('Ublox', 'USB', 21.0, 105.0, 30.0, None)
                self.assertEqual(agent.config['base_config'], old)
                self.assertNotIn('pending_base_restore', agent.config)
                if failure is None:
                    self.assertEqual(phases[-1], 'ready_for_review')
                    self.assertEqual(agent.config['auto_base_candidate'], candidate)
                else:
                    self.assertNotIn('auto_base_candidate', agent.config)

    def test_ntrip_v1_corrections_reach_chip_while_outbound_stream_is_asleep(self):
        scope = load({'NTRIPClientWorker', 'GNSSReader', '_crc24q', 'is_valid_rtcm3_packet', 'extract_valid_rtcm3_packets'}, dict(
            threading=threading, time=time, base64=base64, socket=SimpleNamespace(timeout=TimeoutError),
            Queue=Queue, Empty=Empty, Full=Full, rtcm_stream_active_flag=False,
            dispatch_rtcm_data=Mock(side_effect=AssertionError('Auto corrections must bypass outbound gate')),
            is_remote_locked=lambda: False, _get_fresh_outbound_gga=lambda age: '$GNGGA,test',
            _telemetry_inc=Mock(), _update_datum_from_rtcm_packet=Mock()))
        raw = b'\xd3\x00\x03\x3e\xd0\x00'
        correction = raw + scope['_crc24q'](raw).to_bytes(3, 'big')
        reader = SimpleNamespace(rtcm_inject_queue=Queue())
        sink = lambda packet: scope['GNSSReader'].inject_rtcm(reader, packet)
        worker = scope['NTRIPClientWorker'](dict(rtcmserver1='caster', rtcmport1='2101',
            rtcmmountpoint1='VRS', rtcmusername1='user'), Mock(), correction_sink=sink)
        class Socket:
            def __init__(self):
                self.header = bytearray(b'ICY 200 OK\r\n')
            def settimeout(self, timeout): pass
            def sendall(self, data): pass
            def close(self): pass
            def recv(self, count):
                if self.header:
                    byte = bytes(self.header[:count]); del self.header[:count]; return byte
                if not reader.rtcm_inject_queue.empty():
                    worker.stop(); return b''
                return correction
        scope['socket'].create_connection = lambda *args, **kwargs: Socket()
        def log(level, message):
            if 'Connection error:' in message:
                worker.stop()
                raise AssertionError(message)
        worker.log = log
        worker.run()
        self.assertEqual(reader.rtcm_inject_queue.get_nowait(), correction)
        self.assertEqual(worker.total_rtcm_bytes, len(correction))
        self.assertEqual(worker.total_rtcm_pkts, 1)
        scope['dispatch_rtcm_data'].assert_not_called()


class AutoBaseResultTests(unittest.TestCase):
    def setUp(self):
        self.scope = load({'_build_auto_base_result'}, {
            'Decimal': Decimal, 'ROUND_DOWN': ROUND_DOWN, 'math': math, 'time': time,
        })

    def datum(self, k0):
        attrs = self.scope['RTCM_DATUM_PARAMETER_ATTRS']
        return SimpleNamespace(
            k0=k0, l0=math.radians(105), rtcm1021_update=True,
            rtcm1023_update=False, projection_1025={'central_meridian_deg': 105},
            **{attr: index for index, attr in enumerate(attrs.values())},
        )

    def result(self, chip_type, datum, *, transformed=True, enabled=True):
        sample_result = {
            'raw_coord': {'lat': '21.12', 'lon': '105.12', 'alt': '10.12'},
            'lat': 21.12, 'lon': 105.12, 'alt': 10.12,
            'coords': [(21.12, 105.12, 10.12), (21.13, 105.13, 10.13)],
            'datum_snapshot': datum,
        }
        session = {
            'host': 'caster.test', 'port': '2101', 'mountpoint': 'VRS',
            'messages': {'1021': 1},
        }
        projection = ('rtcm1025', {'province_code': '01'}, '01', 'Hà Nội')
        converted = (21.1234567899, 105.1234567899, 10.12349,
                     transformed, 'applied' if transformed else 'disabled',
                     {'north': 2300000, 'east': 580000, 'h': 25} if transformed else None)
        return self.scope['_build_auto_base_result'](
            session, sample_result, projection, converted, chip_type, enabled
        )

    def test_ublox_output_truncates_coordinates_and_reports_six_degree_zone(self):
        result = self.result('Ublox', self.datum(0.9996))

        self.assertEqual(result['averaged_coord'], {
            'lat': '21.123456789', 'lon': '105.123456789', 'alt': '10.1234',
        })
        report = result['conversion_report']
        self.assertEqual(report['source'], {
            'host': 'caster.test', 'port': 2101, 'mountpoint': 'VRS',
        })
        self.assertEqual(report['zone_width_deg'], 6)
        self.assertTrue(report['rtcm1025_used'])
        self.assertFalse(report['receiver_write_completed'])
        self.assertEqual(report['sample_count'], 2)
        self.assertEqual(report['parameters']['dX'], 0)

    def test_unicore_and_unknown_chip_keep_their_coordinate_precision(self):
        unicore = self.result('Unicorecomm', self.datum(0.9999))
        self.assertEqual(unicore['averaged_coord'], {
            'lat': '21.1234567899', 'lon': '105.1234567899', 'alt': '10.12349',
        })
        self.assertEqual(unicore['conversion_report']['zone_width_deg'], 3)

        unknown = self.result('Other', self.datum(0.9996), transformed=False, enabled=False)
        report = unknown['conversion_report']
        self.assertEqual(unknown['averaged_coord']['alt'], '10.12349')
        self.assertFalse(unknown['transform_applied'])
        self.assertFalse(report['transform_requested'])
        self.assertIsNone(report['zone_width_deg'])
        self.assertIsNone(report['projected_coord'])
        self.assertEqual(report['output_reference'], 'receiver_reported')


class ReferenceCheckTests(unittest.IsolatedAsyncioTestCase):
    async def test_reference_check_command_validates_restore_config_and_schedules_once(self):
        progress = Mock()
        send_status = AsyncMock()
        state_machine = AsyncMock()
        scope = load({'_handle_command_trigger_base_reference_check'}, {
            'asyncio': asyncio, 'copy': copy, 'logging': logging, 'active_auto_base_task': None,
            '_set_auto_base_progress': progress, 'send_status': send_status,
            'base_reference_check_state_machine': state_machine,
        })
        agent = SimpleNamespace(
            config={'base_config': {'mode': 'FIXED_LLA', 'coords': {'lat': 20, 'lon': 106, 'alt': 30}}},
            get_base_config=lambda: {'mode': 'FIXED_LLA', 'coords': {'lat': 20, 'lon': 106, 'alt': 30}},
            save_config=Mock(),
        )
        payload = {
            'reference_coords': {'lat': '21', 'lon': '105', 'alt': '12'},
            'ip': 'caster.test', 'port': 2101, 'user': 'rover', 'password': 'synthetic-password',
            'mountpoint': 'BASE',
        }
        context = {'payload': payload, 'agent': agent, 'gnss_reader': object(), 'mqtt_client': object()}

        await scope['_handle_command_trigger_base_reference_check'](context)
        await scope['active_auto_base_task']
        agent.save_config.assert_called_once()
        self.assertEqual(agent.config['pending_base_restore']['coords'], {'lat': 20.0, 'lon': 106.0, 'alt': 30.0})
        self.assertEqual(progress.call_args.args[0], 'reference_check_queued')
        self.assertEqual(state_machine.await_args.args[-1]['reference_coords'], {'lat': 21.0, 'lon': 105.0, 'alt': 12.0})
        send_status.assert_awaited_once()

        invalid = dict(context, payload={**payload, 'reference_coords': {'lat': 91, 'lon': 105, 'alt': 12}})
        with self.assertRaisesRegex(ValueError, 'out of range'):
            await scope['_handle_command_trigger_base_reference_check'](invalid)

        scope['active_auto_base_task'] = SimpleNamespace(done=lambda: False)
        with self.assertRaisesRegex(RuntimeError, 'already running'):
            await scope['_handle_command_trigger_base_reference_check'](context)

    async def test_reference_check_averages_fixed_coordinates_and_restores_base(self):
        progress = Mock()
        send_status = AsyncMock()
        client = SimpleNamespace(start=Mock(), stop=Mock(), join=Mock())
        original = {'base_setup_method': 'FIXED_LLA', 'coords': {'lat': 20, 'lon': 106, 'alt': 30}}
        agent = SimpleNamespace(
            detected_chip={'port': 'COM3'}, config={'base_config': {'temporary': True}},
            save_config=Mock(), log=Mock()
        )
        reader = SimpleNamespace(inject_rtcm=Mock())

        async def no_sleep(_seconds):
            return None

        scope = load({'base_reference_check_state_machine'}, {
            'current_state': 'ONLINE', 'active_auto_base_client': None,
            'LAST_GGA_FIX_STATUS': 'RTK_FIXED', 'LAST_GGA_COORD': (20.1, 106.2, 31.5),
            'asyncio': SimpleNamespace(CancelledError=asyncio.CancelledError, sleep=no_sleep),
            'math': math, 'logging': logging, 'time': time,
            'AgentManager': object, 'GNSSReader': object, 'Callable': Callable,
            'mqtt': SimpleNamespace(Client=object),
            '_set_auto_base_progress': progress, 'send_status': send_status,
            '_apply_rover_mode_to_chip': AsyncMock(), 'NTRIPClientWorker': Mock(return_value=client),
            '_plain_mean': lambda values: sum(values) / len(values),
            '_cleanup_inject_queue': Mock(), '_apply_base_mode_to_chip': AsyncMock(),
        })
        cfg = {
            'reference_coords': {'lat': 20.0, 'lon': 106.0, 'alt': 30.0},
            'restore_coords': {'lat': 20, 'lon': 106, 'alt': 30},
            'ip': 'caster.test', 'port': 2101, 'user': 'rover', 'password': 'test-only',
            'mountpoint': 'BASE', 'timeout': 10, 'samples': 1, 'original_base_config': original,
        }

        await scope['base_reference_check_state_machine'](agent, reader, object(), cfg)

        client.start.assert_called_once()
        client.stop.assert_called_once()
        client.join.assert_called_once_with(timeout=5)
        scope['_cleanup_inject_queue'].assert_called_once_with(reader)
        scope['_apply_base_mode_to_chip'].assert_awaited_once_with('Ublox', 'COM3', 20, 106, 30, reader)
        self.assertEqual(agent.config['base_config'], original)
        self.assertNotIn('pending_base_restore', agent.config)
        self.assertEqual(progress.call_args.args[0], 'reference_check_completed')
        result = progress.call_args.kwargs['result']
        self.assertEqual(result['sample_count'], 1)
        self.assertAlmostEqual(result['delta_u_m'], 1.5)
        self.assertEqual(send_status.await_count, 2)


class NtripClientProtocolTests(unittest.TestCase):
    def setUp(self):
        self.messages = []
        self.sink = Mock()
        self.fresh_gga = Mock(return_value=None)
        self.scope = load({'NTRIPClientWorker'}, {
            'threading': threading, 'time': time, 'base64': base64,
            'socket': SimpleNamespace(timeout=TimeoutError),
            'dispatch_rtcm_data': Mock(), 'is_remote_locked': Mock(return_value=False),
            '_get_fresh_outbound_gga': self.fresh_gga, '_telemetry_inc': Mock(),
        })
        self.worker = self.scope['NTRIPClientWorker'](
            {'rtcmserver1': 'caster.test', 'rtcmport1': '2101', 'rtcmmountpoint1': 'VRS',
             'rtcmusername1': 'rover', 'rtcmpassword1': 'secret', 'reconnectioninterval': 7},
            lambda level, message: self.messages.append((level, message)),
            correction_sink=self.sink,
        )
        self.raw_packet = b'\xd3\x00\x03\x3e\xd0\x00'
        self.packet = self.raw_packet + self.scope['_crc24q'](self.raw_packet).to_bytes(3, 'big')

    class Socket:
        def __init__(self, incoming=b''):
            self.incoming = bytearray(incoming)
            self.sent = []
            self.timeouts = []
            self.closed = False

        def settimeout(self, value):
            self.timeouts.append(value)

        def recv(self, size):
            chunk = bytes(self.incoming[:size])
            del self.incoming[:size]
            return chunk

        def sendall(self, data):
            self.sent.append(bytes(data))

        def close(self):
            self.closed = True

    def test_connection_settings_reject_incomplete_or_invalid_ports(self):
        worker = self.scope['NTRIPClientWorker']({}, Mock())
        self.assertIsNone(worker._client_connection_settings())
        worker.config = {'rtcmserver1': 'caster', 'rtcmport1': 'bad', 'rtcmmountpoint1': 'VRS', 'rtcmusername1': 'u'}
        self.assertIsNone(worker._client_connection_settings())
        self.assertEqual(self.worker._client_connection_settings(),
                         ('caster.test', 2101, 'VRS', 'rover', 'secret', 7))

    def test_response_header_reads_http_and_icy_and_rejects_failure_paths(self):
        http = self.Socket(b'HTTP/1.1 200 OK\r\nX-Test: yes\r\n\r\n' + self.packet)
        self.assertEqual(self.worker._read_client_response_header(http),
                         b'HTTP/1.1 200 OK\r\nX-Test: yes\r\n\r\n')
        self.assertTrue(http.timeouts)
        self.assertLessEqual(max(http.timeouts), 2.0)

        icy = self.Socket(b'ICY 200 OK\r\n' + self.packet)
        self.assertEqual(self.worker._read_client_response_header(icy), b'ICY 200 OK\r\n')
        self.assertTrue(icy.incoming.startswith(self.packet))

        sock = self.Socket()
        with self.assertRaisesRegex(ConnectionError, 'closed connection'):
            self.worker._read_client_response_header(sock)

        oversized = self.Socket(b'x' * (16 * 1024))
        with self.assertRaisesRegex(ConnectionError, '16 KiB limit'):
            self.worker._read_client_response_header(oversized)

    def test_response_header_deadline_and_authentication_outcomes(self):
        now = [0.0]
        self.scope['time'] = SimpleNamespace(monotonic=lambda: now[0], time=lambda: 0.0)

        class SlowSocket(self.Socket):
            def recv(inner, _size):
                now[0] = 16.0
                return b'x'

        sock = SlowSocket()
        with self.assertRaisesRegex(TimeoutError, 'timed out'):
            self.worker._read_client_response_header(sock)

        self.scope['time'] = time
        accepted = self.Socket(b'HTTP/1.1 200 OK\r\n\r\n')
        self.worker._authenticate_client_socket(accepted, 'VRS', 'rover', 'secret')
        request = accepted.sent[0].decode('ascii')
        self.assertIn('GET /VRS HTTP/1.0', request)
        self.assertIn('Authorization: Basic ' + base64.b64encode(b'rover:secret').decode(), request)
        self.assertIn(('INFO', '[RTCM Client] Authenticated. Receiving correction data.'), self.messages)

        rejected = self.Socket(b'HTTP/1.1 401 Unauthorized\r\n\r\n')
        with self.assertRaisesRegex(ConnectionError, '401 Unauthorized'):
            self.worker._authenticate_client_socket(rejected, 'VRS', 'rover', 'secret')

    def test_initial_and_periodic_gga_handle_fresh_missing_and_send_failure(self):
        sock = self.Socket()
        self.fresh_gga.return_value = '$GNGGA,fix'
        self.worker._send_initial_client_gga(sock)
        self.assertEqual(sock.sent, [b'$GNGGA,fix\r\n'])
        self.assertEqual(self.worker.last_sent_gga, '$GNGGA,fix')
        self.assertEqual(self.worker.total_rtcm_bytes, 0)

        early, keep = self.worker._send_periodic_client_gga(sock, 4.0, 1.0)
        self.assertEqual((early, keep), (1.0, True))
        self.fresh_gga.return_value = None
        sent_at, keep = self.worker._send_periodic_client_gga(sock, 7.0, 1.0)
        self.assertEqual((sent_at, keep), (7.0, True))

        self.fresh_gga.return_value = '$GNGGA,next'
        failed = self.Socket()
        failed.sendall = Mock(side_effect=OSError('closed'))
        sent_at, keep = self.worker._send_periodic_client_gga(failed, 13.0, 7.0)
        self.assertEqual((sent_at, keep), (7.0, False))
        self.assertTrue(any(level == 'WARNING' and 'Failed to send GGA' in message for level, message in self.messages))

    def test_initial_gga_reports_raw_or_missing_and_receive_timeout_is_nonfatal(self):
        self.scope['_get_fresh_outbound_gga'].return_value = None
        self.scope['LAST_RAW_GGA'] = '$GNGGA,old'
        self.scope['LAST_RAW_GGA_TS'] = 0.0
        self.worker._send_initial_client_gga(self.Socket())
        self.assertTrue(any('Last GGA is' in message for _, message in self.messages))

        self.scope.pop('LAST_RAW_GGA')
        self.worker._send_initial_client_gga(self.Socket())
        self.assertTrue(any('Waiting for rover chip' in message for _, message in self.messages))

        self.worker.total_rtcm_bytes = 9
        self.worker.total_rtcm_pkts = 2
        sock = self.Socket()
        sock.recv = Mock(side_effect=TimeoutError())
        self.assertIsNone(self.worker._receive_client_rtcm(sock))
        self.assertTrue(any('recv timeout' in message and '9B / 2 pkts' in message for _, message in self.messages))

    def test_rtcm_processing_delivers_valid_frames_preserves_partial_data_and_bounds_buffer(self):
        buffer = bytearray()
        first_totals = self.worker._process_client_rtcm_chunk(self.packet[:5], buffer, 0, 0)
        self.assertEqual(first_totals, (5, 0))
        self.assertEqual(buffer, self.packet[:5])

        totals = self.worker._process_client_rtcm_chunk(self.packet[5:], buffer, *first_totals)
        self.assertEqual(totals, (len(self.packet), 1))
        self.sink.assert_called_once_with(self.packet)
        self.assertEqual(self.worker.total_rtcm_pkts, 1)

        overflow = bytearray(b'x' * (16 * 1024))
        totals = self.worker._process_client_rtcm_chunk(b'y', overflow, len(self.packet), 1)
        self.assertEqual(totals, (len(self.packet) + 1, 1))
        self.assertFalse(overflow)
        self.assertTrue(any('buffer overflow' in message for _, message in self.messages))

    def test_stream_stops_on_eof_or_gga_failure_and_counts_received_packets(self):
        sock = self.Socket()
        reads = iter([None, self.packet, b''])
        self.worker._send_periodic_client_gga = Mock(side_effect=lambda _sock, now, _last: (now, True))
        self.worker._receive_client_rtcm = Mock(side_effect=lambda _sock: next(reads))
        self.worker._read_client_rtcm_stream(sock)
        self.assertEqual(self.worker._receive_client_rtcm.call_count, 3)
        self.assertEqual(self.worker.total_rtcm_pkts, 1)
        self.sink.assert_called_once_with(self.packet)
        self.assertTrue(any('Server closed connection' in message for _, message in self.messages))

        self.worker._send_periodic_client_gga = Mock(return_value=(0.0, False))
        self.worker._receive_client_rtcm.reset_mock()
        self.worker._read_client_rtcm_stream(sock)
        self.worker._receive_client_rtcm.assert_not_called()

    def test_run_closes_connected_socket_and_stops_after_stream_or_connect_error(self):
        sock = self.Socket()
        self.scope['socket'].create_connection = Mock(return_value=sock)
        self.worker._authenticate_client_socket = Mock()
        self.worker._send_initial_client_gga = Mock()
        self.worker._read_client_rtcm_stream = Mock(side_effect=lambda _sock: self.worker.stop())
        self.worker.run()
        self.scope['socket'].create_connection.assert_called_once_with(('caster.test', 2101), timeout=10)
        self.worker._authenticate_client_socket.assert_called_once_with(sock, 'VRS', 'rover', 'secret')
        self.assertTrue(sock.closed)

        failing = self.scope['NTRIPClientWorker'](
            self.worker.config, lambda level, message: (self.messages.append((level, message)), failing.stop()),
            correction_sink=self.sink,
        )
        self.scope['socket'].create_connection = Mock(side_effect=OSError('offline'))
        failing.run()
        self.scope['_telemetry_inc'].assert_called_once_with('reconnect', 'ntrip_client')
        self.assertTrue(any('Connection error: offline' in message for _, message in self.messages))


if __name__ == '__main__':
    unittest.main()
