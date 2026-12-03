"""LTE source availability takes precedence over caster standby."""
import ast
from contextlib import nullcontext
import json
from pathlib import Path
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock


class MqttSourceStatusTests(unittest.TestCase):
    def setUp(self):
        source = Path(__file__).resolve().parents[1] / 'geotek_daithanh_aitogy.py'
        tree = ast.parse(source.read_text())
        worker = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == 'MqttSourceWorker')
        names = {'_target_enabled', '_server_target_config', '_server_target_enabled', '_server_target_can_push',
                 '_derive_status', '_active_nmea_snapshot', '_base_status_config', '_status_primary_server_config',
                 '_status_secondary_server_config', '_status_command_config', '_status_rtcm_config',
                 '_status_service_config', '_update_antenna_health', '_publish_status_payload', 'publish_status',
                 '_close_target_socket', '_reconnect_if_target_changed', '_process_navigation_payload',
                 '_merge_satellite_reports'}
        names.add('_run_connection_loop')
        methods = [node for node in worker.body if isinstance(node, ast.FunctionDef) and node.name in names]
        self.manager = SimpleNamespace(update_worker_status=Mock())
        self.scope = dict(time=SimpleNamespace(time=lambda: 1000, sleep=Mock()), json=json,
                          socket=SimpleNamespace(SHUT_RDWR=2),
                          parse_nmea_gga=Mock(return_value=None), parse_nmea_gsa=Mock(return_value=None),
                          parse_nmea_gsv=Mock(return_value=[]), RELAY_VERSION='test',
                          status_mgr=self.manager, get_license_fingerprint=lambda serial: None,
                          has_license=lambda serial: True, _status_safe_config=lambda cfg: cfg,
            normalize_lte_gnss_options=lambda options: options or {'output_mode': 'rtcm_only', 'msm_level': 'both'},
                          rtcm_signal_decoder=SimpleNamespace(get_stats=lambda serial: {'1006': {'last_seen': 995}, '1077': {'last_seen': 995}}))
        methods += [node for node in tree.body if isinstance(node, ast.FunctionDef)
                    and node.name == 'normalize_lte_gnss_options']
        exec(compile(ast.Module(body=methods, type_ignores=[]), str(source), 'exec'), self.scope)
        self.worker = SimpleNamespace(serial='LTE', name='HT.VuQuang', topic_status='test/status',
            cfg=dict(topic='source', server1_enabled=True, target_host='caster', target_port=2101,
                     target_mp='BASE', target_pass='secret', server1_stream_on_demand=True, server1_stream_active=False),
            last_mqtt_data_ts=990, data_timeout=2, _target_socks={}, current_bps_by_server={},
            current_mqtt_bps=0, is_connected=False, latest_gga={'satellites': 28, 'fix_status': 'RTK_FIXED'},
            latest_gsa={'hdop': 1}, satellites={}, mqtt_status_client=None, last_antenna_status=None)
        for name in names:
            setattr(self.worker, name, self.scope[name].__get__(self.worker))

    def publish(self):
        self.worker.publish_status()
        return self.manager.update_worker_status.call_args.args[1]

    def relay_worker(self):
        source = Path(__file__).resolve().parents[1] / 'geotek_daithanh_aitogy.py'
        tree = ast.parse(source.read_text())
        relay_class = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == 'RelayWorker')
        names = {'_open_source_socket', '_send_source_gga_if_due', '_publish_transfer_rates',
                 '_forward_rtcm_frames', '_run_connection_loop'}
        methods = [node for node in relay_class.body if isinstance(node, ast.FunctionDef) and node.name in names]
        scope = {'time': SimpleNamespace(time=lambda: 1000, sleep=Mock()),
                 'logging': SimpleNamespace(info=Mock(), warning=Mock())}
        exec(compile(ast.Module(body=methods, type_ignores=[]), str(source), 'exec'), scope)
        worker = SimpleNamespace()
        for method in methods:
            setattr(worker, method.name, scope[method.name].__get__(worker))
        return scope, worker

    def test_missing_source_is_offline_even_in_standby_or_disabled(self):
        for enabled in (True, False):
            self.worker.cfg['server1_enabled'] = enabled
            with self.subTest(enabled=enabled):
                self.assertEqual(self.publish()['status'], 'offline')

    def test_sleep_requires_live_source_and_wake_is_online(self):
        self.worker.last_mqtt_data_ts = 1000
        self.worker.current_mqtt_bps = 1500
        self.assertEqual(self.publish()['status'], 'sleep')
        self.worker.cfg['server1_stream_active'] = True
        self.assertEqual(self.publish()['status'], 'online')

    def test_offline_does_not_republish_stale_gnss(self):
        payload = self.publish()
        self.assertIsNone(payload['nmea_data']['gga'])
        self.assertIsNone(payload['nmea_data']['gsa'])
        self.assertEqual(payload['gnss_stats']['satellites'], 0)
        self.assertEqual(payload['rtk_fix_status'], 'NO_FIX')

    def test_assessment_survives_sleep_and_source_loss(self):
        self.worker.last_mqtt_data_ts = 1000
        self.worker.current_mqtt_bps = 1500
        self.worker.satellites = {'G01': {'snr': 42, 'last_seen': 1000}}
        assessment = self.publish()['antenna_status']
        self.assertEqual(assessment['state'], 'OK')
        self.worker.last_mqtt_data_ts = 990
        self.worker.current_mqtt_bps = 0
        payload = self.publish()
        self.assertEqual(payload['antenna_status'], assessment)
        self.assertEqual(payload['nmea_data']['satellites'], {})
        self.assertEqual(payload['ntrip_stats']['rtcm_input_bps'], 0)
        self.assertEqual(payload['status'], 'offline')

    def test_fault_assessment_is_published_while_sleeping(self):
        self.worker.last_mqtt_data_ts = 1000
        self.worker.current_mqtt_bps = 30
        payload = self.publish()
        self.assertEqual(payload['status'], 'sleep')
        self.assertEqual(payload['antenna_status']['state'], 'FAULT')
        self.worker.last_mqtt_data_ts = 990
        self.assertEqual(self.publish()['antenna_status'], payload['antenna_status'])

    def test_no_data_does_not_invent_antenna_assessment(self):
        self.assertNotIn('antenna_status', self.publish())

    def test_fixed_base_reports_height_reference_without_changing_coordinates(self):
        coords = {'lat': '18.3863077210', 'lon': '105.5089184600', 'alt': '49.920000000'}
        self.worker.cfg.update(setup_method='FIXED_LLA', **coords)
        for reference in (None, 'LEGACY', 'ELLIPSOID'):
            with self.subTest(reference=reference):
                if reference is None:
                    self.worker.cfg.pop('altitude_reference', None)
                else:
                    self.worker.cfg['altitude_reference'] = reference
                config = self.publish()['base_config']
                self.assertEqual(config['altitude_reference'], reference or 'LEGACY')
                self.assertEqual(config['coords'], coords)
        self.worker.cfg['setup_method'] = 'SURVEY_IN'
        self.assertNotIn('altitude_reference', self.publish()['base_config'])

    def test_reported_gnss_profile_matches_saved_options(self):
        self.assertEqual(self.publish()['base_config']['gnss_options']['msm_level'], 'both')
        self.worker.cfg['gnss_options'] = {'output_mode': 'diagnostics_rtcm', 'msm_level': 7,
                                          'constellations': {'gps': False}}
        options = self.publish()['base_config']['gnss_options']
        self.assertEqual(options['output_mode'], 'diagnostics_rtcm')
        self.assertEqual(options['msm_level'], 7)
        self.assertFalse(options['constellations']['gps'])

    def test_source_socket_open_obeys_stop_state_and_installs_keepalive(self):
        scope, worker = self.relay_worker()
        source_sock = Mock()
        create_connection = Mock(return_value=source_sock)
        keepalive = Mock()
        scope.update(
            socket=SimpleNamespace(create_connection=create_connection),
            SOURCE_CONNECT_LIMIT=nullcontext(), enable_tcp_keepalive=keepalive,
        )
        worker.log = Mock()
        worker.cfg = {'source_mp': 'INPUT'}
        worker.socket_lock = threading.Lock()
        worker._source_sock = None
        worker.station_enabled = True
        worker.stop_event = SimpleNamespace(is_set=lambda: True)
        self.assertIsNone(worker._open_source_socket({'source_host': 'caster', 'source_port': 2101}))
        create_connection.assert_not_called()

        worker.stop_event = SimpleNamespace(is_set=lambda: False)
        self.assertIs(worker._open_source_socket({'source_host': 'caster', 'source_port': 2101}), source_sock)
        self.assertIs(worker._source_sock, source_sock)
        create_connection.assert_called_once_with(('caster', 2101), timeout=10)
        keepalive.assert_called_once_with(source_sock)

        worker.station_enabled = False
        self.assertIsNone(worker._open_source_socket({'source_host': 'caster', 'source_port': 2101}))

    def test_source_gga_refreshes_after_interval_and_requests_reconnect_on_failure(self):
        scope, worker = self.relay_worker()
        worker.log = Mock()
        source_sock = SimpleNamespace(sendall=Mock())
        self.assertEqual(worker._send_source_gga_if_due(source_sock, 'GGA', False, 0), (True, 0))
        self.assertEqual(worker._send_source_gga_if_due(source_sock, 'GGA', True, 995), (True, 995))
        self.assertEqual(worker._send_source_gga_if_due(source_sock, 'GGA', True, 980), (True, 1000))
        source_sock.sendall.assert_called_once_with(b'GGA')

        source_sock.sendall.side_effect = OSError('closed')
        self.assertEqual(worker._send_source_gga_if_due(source_sock, 'GGA', True, 980), (False, 980))
        self.assertEqual(worker._last_disconnect_reason, 'source_gga_send_failed')
        worker.log.assert_called_once()

    def test_source_transfer_rates_and_rtcm_forwarding_handle_success_and_disconnect(self):
        _, worker = self.relay_worker()
        worker.bytes_sent = 120
        worker.bytes_received = 240
        worker.last_stat_update = 1000
        worker.current_bps = worker.current_source_bps = 0
        worker.publish_status = Mock()
        worker._publish_transfer_rates(1000.5)
        self.assertEqual(worker.current_bps, 0)
        worker._publish_transfer_rates(1010)
        self.assertEqual((worker.current_bps, worker.current_source_bps), (12, 24))
        self.assertEqual((worker.bytes_sent, worker.bytes_received), (0, 0))
        worker.publish_status.assert_called_once()

        worker.station_enabled = False
        worker.desired_active = True
        worker.bytes_sent = 0
        worker.log = Mock()
        sock = SimpleNamespace(sendall=Mock(), close=Mock())
        self.assertIs(worker._forward_rtcm_frames(sock, [b'frame']), sock)
        worker.station_enabled = True
        worker.socket_lock = threading.Lock()
        worker._target_sock = sock
        worker.is_connected = True
        self.assertIs(worker._forward_rtcm_frames(sock, [b'frame']), sock)
        self.assertEqual(worker.bytes_sent, len(b'frame'))
        broken = SimpleNamespace(sendall=Mock(side_effect=OSError('closed')), close=Mock())
        worker._target_sock = broken
        self.assertIsNone(worker._forward_rtcm_frames(broken, [b'frame']))
        self.assertIsNone(worker._target_sock)
        self.assertFalse(worker.is_connected)
        broken.close.assert_called_once()

    def test_connection_loop_stops_on_restart_and_services_disabled(self):
        class EventSequence:
            def __init__(self, values):
                self.values = iter(values)

            def is_set(self):
                return next(self.values)

        worker = self.worker
        worker.log = Mock()
        worker.restart_connection_event = EventSequence([True])
        worker.stop_event = EventSequence([False])
        worker._run_connection_loop()
        worker.log.assert_called_once()

        worker.stop_event = EventSequence([False, True])
        worker.restart_connection_event = EventSequence([False])
        worker._update_offline_status = Mock()
        worker._refresh_transfer_stats = Mock()
        worker._target_enabled = Mock(return_value=False)
        worker._disable_targets = Mock()
        worker._run_connection_loop()
        worker._update_offline_status.assert_called_once_with(1000)
        worker._refresh_transfer_stats.assert_called_once_with(1000)
        worker._disable_targets.assert_called_once()

        worker.stop_event = EventSequence([False, True])
        worker.restart_connection_event = EventSequence([False])
        worker._target_enabled = Mock(return_value=True)
        worker._maintain_target_connections = Mock()
        worker._run_connection_loop()
        worker._maintain_target_connections.assert_called_once()

    def test_target_socket_cleanup_and_reconnect_are_best_effort(self):
        worker = self.worker
        failed = SimpleNamespace(
            shutdown=Mock(side_effect=OSError('already closed')),
            close=Mock(side_effect=OSError('already closed')),
        )
        worker._close_target_socket(failed, shutdown=True)
        failed.shutdown.assert_called_once_with(2)
        failed.close.assert_called_once_with()

        worker.cfg.update(target_host='new-caster', target_port=2101,
                          target_pass='sample-pass', target_mp='NEW')
        worker.socket_lock = threading.Lock()
        worker._target_socks = {'server1': failed}
        worker._target_sock = failed
        worker.is_connected = True
        worker.log = Mock()
        worker._reconnect_if_target_changed(('old-caster', '2101', 'old-pass', 'OLD'))
        self.assertFalse(worker._target_socks)
        self.assertIsNone(worker._target_sock)
        self.assertFalse(worker.is_connected)
        worker.log.assert_called_once()

        unchanged = SimpleNamespace(shutdown=Mock(), close=Mock())
        worker._target_socks = {'server1': unchanged}
        worker._reconnect_if_target_changed(('new-caster', '2101', 'sample-pass', 'NEW'))
        unchanged.shutdown.assert_not_called()
        unchanged.close.assert_not_called()

    def test_navigation_payload_merges_gnss_reports_without_losing_fresh_signal(self):
        worker = self.worker
        worker.satellites = {
            'GPS:1': {'system': 'GPS', 'prn': 1, 'snr': 40, 'isTracking': False},
        }
        self.scope['parse_nmea_gga'].return_value = {'lat': 21}
        self.scope['parse_nmea_gsa'].return_value = {'active_sats': [1]}
        self.scope['parse_nmea_gsv'].return_value = [
            {'system': 'GPS', 'prn': 1, 'snr': 0},
            {'system': 'GPS', 'prn': 2, 'snr': 35},
        ]

        worker._process_navigation_payload('$GPGGA')

        self.assertEqual(worker.latest_gga, {'lat': 21})
        self.assertEqual(worker.latest_gsa, {'active_sats': [1]})
        self.assertEqual(worker.satellites['GPS:1']['snr'], 40)
        self.assertTrue(worker.satellites['GPS:1']['isTracking'])
        self.assertFalse(worker.satellites['GPS:2']['isTracking'])


class RelayConnectionCleanupTests(unittest.TestCase):
    def test_worker_cleanup_wakes_threads_closes_sockets_and_releases_optional_lock(self):
        source = Path(__file__).resolve().parents[1] / 'geotek_daithanh_aitogy.py'
        tree = ast.parse(source.read_text())
        cleanup = next(node for node in tree.body if isinstance(node, ast.FunctionDef)
                       and node.name == '_close_worker_connections')
        sockets = [object(), object()]
        stop_mqtt, close_socket = Mock(), Mock()
        scope = {
            '_stop_worker_mqtt': stop_mqtt,
            '_take_worker_sockets': Mock(return_value=sockets),
            '_close_worker_socket': close_socket,
        }
        exec(compile(ast.Module(body=[cleanup], type_ignores=[]), str(source), 'exec'), scope)

        worker = SimpleNamespace(
            stop_event=threading.Event(), wakeup_event=threading.Event(), socket_lock=threading.Lock()
        )
        scope['_close_worker_connections'](worker, stop_worker=True)
        self.assertTrue(worker.stop_event.is_set())
        self.assertTrue(worker.wakeup_event.is_set())
        stop_mqtt.assert_called_once_with(worker)
        self.assertEqual([call.args for call in close_socket.call_args_list], [(sockets[0],), (sockets[1],)])
        self.assertTrue(worker.socket_lock.acquire(blocking=False))
        worker.socket_lock.release()

        lockless = SimpleNamespace(stop_event=threading.Event(), wakeup_event=None, socket_lock=None)
        scope['_take_worker_sockets'].return_value = []
        scope['_close_worker_connections'](lockless)
        self.assertEqual(stop_mqtt.call_count, 2)


if __name__ == '__main__':
    unittest.main()
