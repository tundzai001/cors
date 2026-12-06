"""Offline protocol/decoder proof: prefix-7 auth, CRC data, no license or fake FIX."""
import base64
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import geotek_daithanh_aitogy as relay


def frame1005():
    # RTCM 1005 ECEF reference position with valid CRC24Q.
    fields = [(1005, 12), (1, 12), (0, 6), (1, 1), (1, 1), (1, 1), (0, 1),
              (int(-1629864.0 * 10000), 38), (0, 1), (0, 1),
              (int(5747683.0 * 10000), 38), (0, 2), (int(2270967.0 * 10000), 38)]
    bits = ''.join(format(value & ((1 << width) - 1), f'0{width}b') for value, width in fields)
    payload = int(bits, 2).to_bytes(len(bits) // 8, 'big')
    data = b'\xd3' + len(payload).to_bytes(2, 'big') + payload
    return data + relay.crc24q(data).to_bytes(3, 'big')


class Prefix7DecoderTests(unittest.TestCase):
    def test_mixed_fragmented_ubx_does_not_swallow_following_rtcm(self):
        body = b'\x01\x07\x03\x00\x24\x41\x42'
        a = b = 0
        for value in body:
            a = (a + value) & 255
            b = (b + a) & 255
        ubx = b'\xb5\x62' + body + bytes((a, b))
        payload = ubx + frame1005()
        for split in range(1, len(payload)):
            buffer = bytearray()
            frames = []
            for chunk in (payload[:split], payload[split:]):
                buffer.extend(chunk)
                frames.extend(relay.extract_rtcm3_frames(buffer))
            self.assertEqual(frames, [frame1005()], f'split at {split}')

    def test_incomplete_nmea_does_not_swallow_binary_rtcm(self):
        buffer = bytearray(b'$broken' + frame1005())
        self.assertEqual(relay.extract_rtcm3_frames(buffer), [frame1005()])

    def test_raw_data_keeps_socket_open_without_marking_rtcm_online(self):
        worker = self.worker()
        worker.last_data_received_at = 100.0
        worker.is_connected = True
        worker.publish_status = Mock()
        confirmed, keep = worker._process_monitor_data(MagicMock(), b'\xb5\x62\x01\x07', bytearray(), False, 125.0)
        self.assertFalse(confirmed)
        self.assertTrue(keep)
        self.assertEqual(worker.last_data_received_at, 125.0)
        self.assertEqual(worker._status_from_connection_state(125.0), 'offline')
        self.assertTrue(worker._handle_monitor_timeout(MagicMock(), 150.0))

    def test_reports_valid_fragmented_ubx_without_treating_it_as_rtcm(self):
        worker = self.worker()
        worker.log = Mock()
        body = bytes((1, 7, 0, 0))
        a = b = 0
        for value in body:
            a = (a + value) & 255
            b = (b + a) & 255
        frame = b'\xb5\x62' + body + bytes((a, b))
        worker.is_connected = True
        worker._log_monitor_ubx(frame[:3], 100.0)
        self.assertEqual(worker._status_from_connection_state(100.0), 'offline')
        worker._log_monitor_ubx(frame[3:], 101.0)
        worker.log.assert_called_once_with('INFO', 'Nhận UBX NAV-PVT; đây không phải RTCM')
        self.assertEqual(worker.last_rtcm_received_at, 0)
        self.assertEqual(worker._status_from_connection_state(101.0), 'online')
        self.assertEqual(worker._status_from_connection_state(114.0), 'offline')
        with patch.object(relay.time, 'time', return_value=101.0):
            worker.publish_status()
        status = json.loads(worker.mqtt_client.publish.call_args_list[0].args[1])
        self.assertEqual(status['status'], 'online')
        self.assertEqual(status['ntrip_stats']['server1_bps'], 0)

    def test_sleep_control_closes_esp_monitor_but_does_not_control_prefix7(self):
        esp = relay.MonitorWorker({'mountpoint': 'test', 'serial': 'esp_TEST'}, MagicMock())
        sock = MagicMock()
        esp._sock = sock
        esp.set_stream_active(False)
        self.assertTrue(esp.stop_event.is_set())
        sock.close.assert_called_once()
        mobile = self.worker()
        mobile.set_stream_active(False)
        self.assertFalse(mobile.stop_event.is_set())

    def worker(self):
        mqtt = MagicMock()
        mqtt.is_connected.return_value = True
        return relay.MonitorWorker({'mountpoint': '70001', 'serial': 'MONITOR_70001',
                                    'host': 'caster.test', 'port': 2201,
                                    'rover_user': '70001', 'rover_pass': 'saved-password'}, mqtt)

    def relay_worker(self):
        return relay.RelayWorker({
            'source_mp': 'UPSTREAM', 'target_mp': 'DOWNSTREAM',
            'source_host': 'source.test', 'source_port': 2101,
            'target_host': 'target.test', 'target_port': 2101,
            'source_user': 'source-user', 'source_pass': 'synthetic-source-secret',
            'target_pass': 'synthetic-target-secret', 'lat': 21, 'lon': 105, 'alt': 10,
        }, MagicMock())

    def test_relay_target_connects_after_rtcm_and_cleans_rejected_target(self):
        worker = self.relay_worker()
        settings = {'target_host': 'target.test', 'target_port': 2101, 'target_pass': 'synthetic-target-secret'}
        sock = MagicMock()
        with patch.object(relay.socket, 'create_connection', return_value=sock) as connect, \
             patch.object(relay, 'enable_tcp_keepalive'), \
             patch.object(relay, 'read_http_header', return_value=(relay.NTRIP_ICY_SUCCESS, b'')):
            self.assertIsNone(worker._connect_target(None, False, settings))
            self.assertEqual(connect.call_count, 0)
            self.assertIs(worker._connect_target(None, True, settings), sock)

        connect.assert_called_once_with(('target.test', 2101), timeout=10)
        self.assertTrue(worker.is_connected)
        request = sock.sendall.call_args.args[0]
        self.assertIn(b'SOURCE synthetic-target-secret /DOWNSTREAM\r\n', request)

        rejected = self.relay_worker()
        bad_sock = MagicMock()
        with patch.object(relay.socket, 'create_connection', return_value=bad_sock), \
             patch.object(relay, 'enable_tcp_keepalive'), \
             patch.object(relay, 'read_http_header', return_value=(b'HTTP/1.0 401 Unauthorized', b'')):
            self.assertIsNone(rejected._connect_target(None, True, settings))
        bad_sock.close.assert_called_once()
        self.assertIsNone(rejected._target_sock)
        self.assertFalse(rejected.is_connected)

    def test_relay_source_auth_sends_basic_auth_and_optional_gga(self):
        worker = self.relay_worker()
        worker.cfg['source_send_gga'] = True
        worker.publish_status = Mock()
        source = MagicMock()
        settings = {
            'source_host': 'source.test', 'source_user': 'source-user',
            'source_pass': 'synthetic-source-secret',
        }
        with patch.object(relay, 'read_http_header', return_value=(relay.NTRIP_HTTP_SUCCESS, b'first-frame')):
            leftover, gga, send_gga = worker._authenticate_source(source, settings)

        request = source.sendall.call_args_list[0].args[0]
        encoded = base64.b64encode(b'source-user:synthetic-source-secret')
        self.assertIn(b'Authorization: Basic ' + encoded, request)
        self.assertIn(b'GET /UPSTREAM HTTP/1.1', request)
        self.assertEqual((leftover, send_gga), (b'first-frame', True))
        self.assertEqual(source.sendall.call_args_list[1].args[0], gga.encode())
        self.assertTrue(worker.source_connected)
        worker.publish_status.assert_called_once()

        rejected = self.relay_worker()
        rejected_socket = MagicMock()
        with patch.object(relay, 'read_http_header', return_value=(b'HTTP/1.0 401 Unauthorized', b'')):
            with self.assertRaisesRegex(ConnectionError, 'Source rejected'):
                rejected._authenticate_source(rejected_socket, settings)
        self.assertFalse(rejected.source_connected)
        self.assertEqual(rejected_socket.sendall.call_count, 1)

    def test_relay_source_read_errors_set_disconnect_reason_and_inactive_target_closes(self):
        worker = self.relay_worker()
        source = MagicMock()
        source.recv.side_effect = relay.socket.timeout('idle')
        self.assertIsNone(worker._read_source_data(source))
        source.recv.side_effect = OSError(10054, 'remote closed')
        self.assertEqual(worker._read_source_data(source), b'')
        self.assertEqual(worker._last_disconnect_reason, 'source_remote_close')
        source.recv.side_effect = RuntimeError('decode failure')
        self.assertEqual(worker._read_source_data(source), b'')
        self.assertEqual(worker._last_disconnect_reason, 'source_data_error')

        target = MagicMock()
        worker.desired_active = False
        worker._keep_target_connected = Mock(return_value=False)
        worker._target_sock = target
        worker.is_connected = True
        self.assertIsNone(worker._disconnect_inactive_target(target))
        target.shutdown.assert_called_once_with(relay.socket.SHUT_RDWR)
        target.close.assert_called_once()
        self.assertIsNone(worker._target_sock)
        self.assertFalse(worker.is_connected)

    def test_relay_forwards_only_active_rtcm_and_resets_failed_target(self):
        worker = self.relay_worker()
        target = MagicMock()
        self.assertIs(worker._forward_rtcm_frames(target, [b'frame']), target)
        target.sendall.assert_called_once_with(b'frame')
        self.assertEqual(worker.bytes_sent, 5)

        worker.desired_active = False
        self.assertIs(worker._forward_rtcm_frames(target, [b'ignored']), target)
        self.assertEqual(target.sendall.call_count, 1)
        worker.desired_active = True
        target.sendall.side_effect = OSError('target closed')
        self.assertIsNone(worker._forward_rtcm_frames(target, [b'frame']))
        target.close.assert_called_once()
        self.assertIsNone(worker._target_sock)
        self.assertFalse(worker.is_connected)

    def test_relay_stream_stops_at_source_eof_after_forwarding_validated_frames(self):
        worker = self.relay_worker()
        source = MagicMock()
        worker._connect_target = Mock(return_value=None)
        worker._disconnect_inactive_target = Mock(side_effect=lambda sock: sock)
        worker._send_source_gga_if_due = Mock(side_effect=lambda *_: (True, 100.0))
        worker._read_source_data = Mock(side_effect=[b'raw rtcm', b''])
        worker._decode_source_frames = Mock(return_value=[b'validated frame'])
        worker._forward_rtcm_frames = Mock(return_value=None)
        worker._publish_transfer_rates = Mock()

        worker._stream_source(source, {}, b'', '$GPGGA', False)

        source.settimeout.assert_called_once_with(5.0)
        self.assertEqual(worker._connect_target.call_count, 2)
        worker._decode_source_frames.assert_called_once()
        worker._forward_rtcm_frames.assert_called_once_with(None, [b'validated frame'])
        worker._publish_transfer_rates.assert_called_once()
        self.assertEqual(worker._last_disconnect_reason, 'source_eof')

    def test_relay_dispatch_routes_supported_commands(self):
        payload = {'value': True}
        worker = object()
        worker_map = {'S1': worker}
        command_lock = object()
        active = set()
        dispatchers = {
            'EXECUTE_RAW_COMMANDS': '_execute_raw_commands',
            'DEPLOY_SERVICE_CONFIG': '_deploy_service_config',
            'PROVISION_DEVICE': '_provision_device',
            'DEPLOY_LICENSE': '_deploy_license',
            'REBOOT_DEVICE': '_restart_device',
            'CHANGE_SERIAL': '_change_device_serial',
            'SET_CONFIGURED_RELAY_ACTIVE': '_set_configured_relay_active',
            'SET_RTCM_STREAM_ACTIVE': '_set_rtcm_stream_active',
        }
        with patch.multiple(relay, **{name: Mock() for name in dispatchers.values()}):
            for command, name in dispatchers.items():
                relay._dispatch_device_command(
                    'client', 'S1', payload, worker, command, worker_map, command_lock, active
                )
                getattr(relay, name).assert_called_once()
                getattr(relay, name).reset_mock()

    def test_relay_mqtt_setup_subscribes_commands_and_handles_connect_failure(self):
        client = MagicMock()
        with patch.object(relay.mqtt, 'Client', return_value=client), \
             patch.object(relay, '_load_control_command_ids', return_value={}), \
             patch.object(relay, 'MQTT_USER', 'test-user'), \
             patch.object(relay, 'MQTT_PASS', 'synthetic-test-secret'):
            self.assertIs(relay.setup_mqtt({}), client)

        client.username_pw_set.assert_called_once_with('test-user', 'synthetic-test-secret')
        client.connect.assert_called_once_with(relay.MQTT_BROKER, relay.MQTT_PORT, 60)
        client.loop_start.assert_called_once()
        client.on_connect(client, None, None, 0)
        self.assertGreaterEqual(client.subscribe.call_count, 4)
        self.assertIn('pi/devices/+/command', [call.args[0] for call in client.subscribe.call_args_list])
        self.assertIn('pi/devices/+/commands', [call.args[0] for call in client.subscribe.call_args_list])
        self.assertTrue(any(call.args[0] == 'pi/decoder/esp_base/sync_request'
                            for call in client.publish.call_args_list))
        client.on_connect(client, None, None, 5)

        client.connect.side_effect = OSError('broker unavailable')
        with patch.object(relay.mqtt, 'Client', return_value=client), \
             patch.object(relay, '_load_control_command_ids', return_value={}):
            self.assertIsNone(relay.setup_mqtt({}))

    def test_json_satellite_cache_refreshes_expired_angles(self):
        decoder = relay.RTCMSignalDecoder()
        decoder._azel_cache['S1'] = {}
        self.assertIsNone(decoder._decode_json_satellite('S1', 'G', {}, 121000, 121.0, (1, 2, 3)))
        self.assertIsNone(decoder._decode_json_satellite(
            'S1', 'G', {'prn': 2, 'snr': 0}, 121000, 121.0, (1, 2, 3)
        ))

        decoder._satpos = Mock(return_value=(4, 5, 6))
        decoder._satazel = Mock(return_value=(210.0, 40.0))
        result = decoder._decode_json_satellite(
            'S1', 'G', {'prn': 2, 'snr': 37}, 121000, 121.0, (1, 2, 3)
        )
        self.assertEqual((result['azimuth'], result['elevation']), (210.0, 40.0))
        decoder._satpos.assert_called_once_with('G', 2, 121000)
        decoder._satazel.assert_called_once_with((4, 5, 6), (1, 2, 3))
        self.assertEqual(decoder._azel_cache['S1']['RTCM:G:2'], (121.0, 210.0, 40.0))

        cached = decoder._decode_json_satellite(
            'S1', 'G', {'prn': 2, 'snr': 38}, 122000, 122.0, (1, 2, 3)
        )
        self.assertEqual((cached['azimuth'], cached['elevation']), (210.0, 40.0))
        decoder._satpos.assert_called_once()

        expired = decoder._decode_json_satellite(
            'S1', 'G', {'prn': 2, 'snr': 39}, 242000, 242.0, None
        )
        self.assertEqual((expired['azimuth'], expired['elevation']), (0.0, 0.0))
        self.assertEqual(decoder._satpos.call_count, 1)

    def test_mobile_has_no_sleep_or_on_demand_state(self):
        worker = self.worker()
        worker.is_connected = True
        worker.current_bps = 0
        worker.publish_status()
        status = json.loads(worker.mqtt_client.publish.call_args_list[0].args[1])
        self.assertEqual(status['status'], 'offline')
        self.assertFalse(status['service_config']['stream_on_demand'])
        self.assertFalse(status['service_config']['server1_stream_on_demand'])

    def test_rtcm_online_requires_recent_valid_frame_and_disconnect_is_offline(self):
        worker = self.worker()
        worker.is_connected = True
        worker.current_bps = 500
        def reported():
            worker.mqtt_client.publish.reset_mock()
            worker.publish_status()
            return json.loads(worker.mqtt_client.publish.call_args_list[0].args[1])['status']
        with patch.object(relay.time, 'time', return_value=1000):
            self.assertEqual(reported(), 'offline')
            worker.last_rtcm_received_at = 999
            worker.current_bps = 0
            self.assertEqual(reported(), 'online')
            worker.last_rtcm_received_at = 988
            self.assertEqual(reported(), 'offline')
            worker.last_rtcm_received_at = 999
            worker.is_connected = False
            self.assertEqual(reported(), 'offline')

    def test_mobile_logins_are_paced_and_waiting_stop_opens_no_socket(self):
        worker1, worker2, worker3 = self.worker(), self.worker(), self.worker()
        now = [100.0]
        starts = []
        def advance(seconds):
            now[0] += seconds
            return False
        worker2.stop_event.wait = advance
        worker3.stop_event.wait = lambda seconds: worker3.stop_event.set() or True
        def connect(*args, **kwargs):
            starts.append(now[0])
            return MagicMock()
        with patch.object(relay, 'MONITOR_LAST_CONNECT_AT', 99.0), \
             patch.object(relay.time, 'monotonic', side_effect=lambda: now[0]), \
             patch.object(relay.socket, 'create_connection', side_effect=connect):
            self.assertIsNotNone(worker1._connect_socket())
            self.assertIsNotNone(worker2._connect_socket())
            self.assertIsNone(worker3._connect_socket())
        self.assertEqual(starts, [100.0, 101.0])

    def test_response_parser_fragmentation_and_coalesced_rtcm(self):
        frame = frame1005()
        for chunks in ([b'ICY 200 OK\r\n' + frame],
                       [b'HTTP/1.0 200', b' OK\r\nContent-Type: gnss/data\r\n', b'\r\n' + frame]):
            sock = MagicMock()
            sock.recv.side_effect = chunks
            self.assertEqual(relay.MonitorWorker._read_ntrip_response(sock), frame)
        for response in (b'HTTP/1.0 401 Unauthorized\r\n\r\n', b'SOURCETABLE 200 OK\r\n', b'ICY 403 Forbidden\r\n'):
            sock = MagicMock()
            sock.recv.return_value = response
            with self.assertRaises(ConnectionError):
                relay.MonitorWorker._read_ntrip_response(sock)

    def test_rtcm_decodes_reference_coordinates_without_license(self):
        worker = self.worker()
        decoder = relay.RTCMSignalDecoder()
        valid = frame1005()
        frames = relay.extract_rtcm3_frames(bytearray(b'noise' + valid))
        self.assertEqual(frames, [valid])
        decoder.decode_sync(worker.serial, frames[0])
        worker.is_connected = True
        worker.current_bps = len(valid)
        worker.last_rtcm_received_at = relay.time.time()
        worker.satellites = {'GPS:1': {'system': 'GPS', 'prn': 1, 'snr': 42, 'last_seen': 9999999999}}
        with patch.object(relay, 'rtcm_signal_decoder', decoder), \
             patch.object(relay, 'has_license') as license_check, \
             patch.object(relay, 'get_license_fingerprint') as fingerprint:
            worker.publish_status()
        license_check.assert_not_called()
        fingerprint.assert_not_called()
        status = json.loads(worker.mqtt_client.publish.call_args_list[0].args[1])
        self.assertEqual(status['status'], 'online')
        self.assertEqual(status['rtk_fix_status'], 'NO_FIX')
        self.assertEqual(status['detected_chip_type'], 'UNKNOWN')
        self.assertTrue(status['is_provisioned'])
        self.assertIn('1005', status['rtcm_stats'])
        self.assertAlmostEqual(status['nmea_data']['base_coords']['lat'], 21, places=0)
        self.assertEqual(status['nmea_data']['base_coords'], status['base_config']['coords'])
        corrupt = bytearray(valid)
        corrupt[-1] ^= 1
        self.assertEqual(relay.extract_rtcm3_frames(corrupt), [])

    def test_worker_uses_saved_password_and_endpoint_and_closes_before_retry(self):
        worker = self.worker()
        sock = MagicMock()
        sock.recv.side_effect = [b'ICY 200 OK\r\n' + frame1005(), b'']
        def retry(seconds):
            self.assertGreaterEqual(seconds, 60)
            sock.close.assert_called()
            worker.stop_event.set()
        worker.wakeup_event.wait = retry
        with patch.object(relay.socket, 'create_connection', return_value=sock) as connect:
            worker.run()
        connect.assert_called_once_with(('caster.test', 2201), timeout=10)
        request = sock.sendall.call_args_list[0].args[0]
        self.assertIn(b'GET /70001 HTTP/1.0', request)
        self.assertIn(base64.b64encode(b'70001:saved-password'), request)
        self.assertIn(b'User-Agent: NTRIP AitogyDecoder/AITOGY_DECODER_MONITOR_70001\r\n', request)
        self.assertEqual(sock.sendall.call_count, 1, 'Fixed-base decoder must not publish a synthetic rover GGA')
        self.assertFalse(worker.is_connected)
        statuses = [json.loads(call.args[1])['status'] for call in worker.mqtt_client.publish.call_args_list
                    if call.args[0] == worker.topic_status]
        self.assertEqual(statuses[0], 'offline')
        self.assertIn('online', statuses, 'First validated frame must publish online without waiting for the rate window')
        self.assertLessEqual(set(statuses), {'online', 'offline'})

    def test_esp_decoder_uses_internal_identity_without_rover_position(self):
        worker = relay.MonitorWorker({'mountpoint': 'CUSTOM_BASE', 'serial': 'esp_test',
                                     'lat': 21, 'lon': 105, 'alt': 10}, MagicMock())
        sock = MagicMock()
        sock.recv.side_effect = [b'ICY 200 OK\r\n' + frame1005(), b'']
        worker.wakeup_event.wait = lambda seconds: worker.stop_event.set()
        with patch.object(relay.socket, 'create_connection', return_value=sock), \
             patch.object(worker, 'publish_status'):
            worker.run()
        self.assertEqual(sock.sendall.call_count, 1)
        self.assertIn(b'User-Agent: NTRIP AitogyDecoder/AITOGY_DECODER_esp_test\r\n',
                      sock.sendall.call_args.args[0])

    def test_other_monitor_keeps_gga_for_its_existing_stream(self):
        worker = relay.MonitorWorker({'mountpoint': 'OTHER', 'serial': 'MONITOR_OTHER',
                                     'lat': 21, 'lon': 105, 'alt': 10}, MagicMock())
        sock = MagicMock()
        worker._send_rover_gga(sock)
        self.assertTrue(sock.sendall.call_args.args[0].startswith(b'$GPGGA,'))

    def test_sync_is_idempotent_and_password_rotation_restarts_worker(self):
        client = MagicMock()
        workers = {}
        worker = MagicMock()
        worker.is_alive.return_value = True
        def create(config, mqtt):
            worker.cfg = config
            return worker
        payload = {'action': 'start', 'serial': 'MONITOR_70001', 'mountpoint': '70001',
                   'rover_user': '70001', 'rover_pass': 'old-password', 'host': 'caster.test', 'port': 2201}
        def send():
            client.on_message(client, None, SimpleNamespace(topic='pi/decoder/esp_base',
                              payload=json.dumps(payload).encode(), retain=False))
        with patch.object(relay.mqtt, 'Client', return_value=client), \
             patch.object(relay, 'MonitorWorker', side_effect=create) as factory:
            relay.setup_mqtt(workers)
            send()
            payload['mountpoint'] = ' /70001 '
            payload['host'] = ' CASTER.TEST '
            send()
            self.assertEqual(factory.call_count, 1)
            worker.is_alive.side_effect = [True, False]
            payload['rover_pass'] = 'new-password'
            send()
            self.assertEqual(factory.call_count, 2)
            worker.stop.assert_called_once()
            self.assertEqual(worker.cfg['rover_pass'], 'new-password')

    def test_remote_relay_config_applies_aliases_without_logging_passwords(self):
        worker = self.relay_worker()
        worker._close_target_socket = Mock()
        worker._close_source_socket = Mock()
        worker.log = Mock()
        config = {
            'payload': {
                'service_config': {
                    'serverhost1': 'new-target.test', 'serverport1': 2201,
                    'password1': 'target-secret', 'mountpoint1': 'NEW_TARGET',
                    'relay_source': {
                        'host': 'new-source.test', 'port': 2202, 'username': 'new-user',
                        'password': '', 'mountpoint': 'NEW_SOURCE',
                    },
                },
            },
        }
        with patch.object(relay.config_mgr, 'update_relay_config') as save:
            worker._persist_remote_config(config)

        self.assertEqual(worker.cfg['target_host'], 'new-target.test')
        self.assertEqual(worker.cfg['target_pass'], 'target-secret')
        self.assertEqual(worker.cfg['target_mp'], 'NEW_TARGET')
        self.assertEqual(worker.cfg['source_host'], 'new-source.test')
        self.assertEqual(worker.cfg['source_user'], 'new-user')
        self.assertEqual(worker.cfg['source_pass'], 'synthetic-source-secret')
        self.assertEqual(worker.cfg['source_mp'], 'NEW_SOURCE')
        self.assertEqual(save.call_args.args[1]['target_pass'], 'target-secret')
        self.assertNotIn('target-secret', str(worker.log.call_args_list))
        self.assertNotIn('synthetic-source-secret', str(worker.log.call_args_list))
        worker._close_target_socket.assert_called_once()
        worker._close_source_socket.assert_called_once()

    def test_mqtt_source_startup_falls_back_to_legacy_client_api_and_routes_callbacks(self):
        worker = relay.MqttSourceWorker.__new__(relay.MqttSourceWorker)
        worker.cfg = {'mqtt_broker': 'broker.test', 'mqtt_port': 1883, 'topic': 'rtcm/source', 'target_mp': 'BASE',
                      'mqtt_user': 'user', 'mqtt_pass': 'password'}
        worker._handle_source_message = Mock()
        worker._handle_source_disconnect = Mock()
        client = MagicMock()
        factory = Mock(side_effect=[RuntimeError('legacy MQTT API'), client])
        mqtt_api = SimpleNamespace(Client=factory, CallbackAPIVersion=SimpleNamespace(VERSION2='v2'))
        with patch.object(relay, 'mqtt', mqtt_api):
            worker._start_mqtt_source()

        self.assertIs(worker.mqtt_data_client, client)
        self.assertEqual(factory.call_args_list, [unittest.mock.call('v2'), unittest.mock.call()])
        client.username_pw_set.assert_called_once_with('user', 'password')
        client.connect.assert_called_once_with('broker.test', 1883, 60)
        client.subscribe.assert_called_once_with('rtcm/source')
        client.loop_start.assert_called_once()
        message = SimpleNamespace(payload=b'frame')
        client.on_message(client, None, message)
        client.on_disconnect(client, None, None, None, 7)
        worker._handle_source_message.assert_called_once_with(message)
        worker._handle_source_disconnect.assert_called_once_with(7)

    def test_mqtt_source_message_handles_command_replies_and_rtcm_frames(self):
        worker = relay.MqttSourceWorker.__new__(relay.MqttSourceWorker)
        worker.serial = 'MQTT_TEST'
        worker.bytes_received = 0
        worker.rtcm_buffer = bytearray()
        worker._mark_source_data_online = Mock()
        worker._record_command_response = Mock(side_effect=[True, False, False])
        worker._process_navigation_payload = Mock()
        worker._merge_satellite_reports = Mock()
        worker._forward_rtcm_frames = Mock()
        with patch.object(relay, 'extract_rtcm3_frames', side_effect=[[], [b'rtcm']]), \
             patch.object(relay.rtcm_signal_decoder, 'decode_sync', return_value={'satellites': [{'id': 1}]}):
            worker._handle_source_message(SimpleNamespace(payload=b'reply'))
            worker._handle_source_message(SimpleNamespace(payload=b'navigation'))
            worker._handle_source_message(SimpleNamespace(payload=b'rtcm'))

        self.assertEqual(worker.bytes_received, len(b'reply') + len(b'navigation') + len(b'rtcm'))
        self.assertEqual(worker._mark_source_data_online.call_count, 3)
        self.assertEqual(worker._process_navigation_payload.call_count, 2)
        worker._merge_satellite_reports.assert_called_once_with([{'id': 1}])
        worker._forward_rtcm_frames.assert_called_once_with([b'rtcm'])
