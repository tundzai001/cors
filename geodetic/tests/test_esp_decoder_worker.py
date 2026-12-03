import unittest
from unittest.mock import MagicMock, patch
import json
import sys
import os
from types import SimpleNamespace

# Ensure geodetic directory is in sys.path
SCRIPT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import geotek_daithanh_aitogy as geotek
from geotek_daithanh_aitogy import MonitorWorker, RelayWorker, MqttSourceWorker, ACTIVE_WORKERS, WORKER_MAP_LOCK


class EspDecoderWorkerTests(unittest.TestCase):

    def test_monitor_worker_serial_naming(self):
        mqtt_mock = MagicMock()

        # 1. Explicit serial supplied
        cfg1 = {"mountpoint": "TEST_BASE", "serial": "esp_9896E5124B00"}
        worker1 = MonitorWorker(cfg1, mqtt_mock)
        self.assertEqual(worker1.serial, "esp_9896E5124B00")
        self.assertEqual(worker1.topic_status, "pi/devices/esp_9896E5124B00/status")

        # 2. Mountpoint starts with esp_
        cfg2 = {"mountpoint": "esp_112233445566"}
        worker2 = MonitorWorker(cfg2, mqtt_mock)
        self.assertEqual(worker2.serial, "esp_112233445566")

        # 3. Standard fallback mountpoint
        cfg3 = {"mountpoint": "HAIPHONG_CORS"}
        worker3 = MonitorWorker(cfg3, mqtt_mock)
        self.assertEqual(worker3.serial, "MONITOR_HAIPHONG_CORS")

    def test_monitor_worker_status_and_skyview_payload(self):
        mqtt_mock = MagicMock()
        mqtt_mock.is_connected.return_value = True

        cfg = {
            "mountpoint": "ESP_BASE_01",
            "serial": "esp_AABBCCDDEEFF",
            "rover_user": "ESP_BASE_01",
            "rover_pass": "12345",
            "lat": 21.0285,
            "lon": 105.8542,
            "alt": 10.0,
        }
        worker = MonitorWorker(cfg, mqtt_mock)
        worker.is_connected = True
        worker.current_bps = 512

        # Simulate decoded satellite
        worker.satellites = {
            "GPS:1": {"system": "GPS", "prn": 1, "snr": 42.0, "elevation": 60, "azimuth": 120, "last_seen": 9999999999}
        }

        worker.publish_status()

        # A decoder must not replace the physical ESP's presence/config/license.
        self.assertEqual(mqtt_mock.publish.call_count, 1)
        self.assertFalse(any(c.args[0].endswith('/status') for c in mqtt_mock.publish.call_args_list))

        # Call 2: raw_data skyview
        raw_call = [c for c in mqtt_mock.publish.call_args_list if c[0][0] == "pi/devices/esp_AABBCCDDEEFF/raw_data"][0]
        raw_data = json.loads(raw_call[0][1])
        self.assertEqual(raw_data["type"], "rtcm_skyview_calculated")
        self.assertEqual(len(raw_data["satellites"]), 1)
        self.assertEqual(raw_data["satellites"][0]["prn"], 1)

    def test_1005_only_is_published_without_presence_or_gga_fallback(self):
        import geotek_daithanh_aitogy as relay
        from test_prefix7_decoder import frame1005
        decoder = relay.RTCMSignalDecoder()
        worker = MonitorWorker({'mountpoint': 'changed_mp', 'serial': 'esp_TEST',
                                'lat': 1, 'lon': 2, 'alt': 3}, MagicMock())
        with patch.object(relay, 'rtcm_signal_decoder', decoder):
            worker.publish_status()
            worker.mqtt_client.publish.assert_not_called()
            decoder.decode_sync(worker.serial, frame1005())
            worker.publish_status()
        call = worker.mqtt_client.publish.call_args
        self.assertEqual(call.args[0], 'pi/devices/esp_TEST/raw_data')
        data = json.loads(call.args[1])
        self.assertIn('1005', data['packets'])
        self.assertAlmostEqual(data['base_coords']['lat'], 21, places=0)
        self.assertNotIn('status', data)
        self.assertNotIn('service_config', data)
        self.assertNotIn('rtk_fix_status', data)

    def test_monitor_worker_stop(self):
        mqtt_mock = MagicMock()
        cfg = {"mountpoint": "ESP_TEST", "serial": "esp_1234"}
        worker = MonitorWorker(cfg, mqtt_mock)
        self.assertFalse(worker.stop_event.is_set())
        worker.stop()
        self.assertTrue(worker.stop_event.is_set())
        self.assertTrue(worker.wakeup_event.is_set())

    def test_monitor_worker_send_rover_gga(self):
        mqtt_mock = MagicMock()
        cfg = {
            "mountpoint": "ESP_TEST",
            "serial": "MONITOR_TEST",
            "lat": 20.9712,
            "lon": 105.7831,
            "alt": 15.0,
        }
        worker = MonitorWorker(cfg, mqtt_mock)
        sock_mock = MagicMock()
        worker._send_rover_gga(sock_mock)
        
        sock_mock.sendall.assert_called_once()
        sent_data = sock_mock.sendall.call_args[0][0].decode("ascii")
        self.assertTrue(sent_data.startswith("$GPGGA,"))
        self.assertTrue(sent_data.endswith("\r\n"))
        self.assertIn("2058.", sent_data)  # 20 deg 58 min for lat 20.9712
        self.assertGreater(worker.last_gga_send_time, 0.0)

    def test_rtcm_signal_decoder_get_base_coordinates(self):
        from geotek_daithanh_aitogy import RTCMSignalDecoder
        decoder = RTCMSignalDecoder()
        # Hanoi rough ECEF coords (-1629864.0, 5747683.0, 2270967.0)
        decoder._base_positions["esp_1234"] = (-1629864.0, 5747683.0, 2270967.0)
        coords = decoder.get_base_coordinates("esp_1234")
        self.assertIsNotNone(coords)
        lat, lon, alt = coords
        self.assertAlmostEqual(lat, 21.0, places=0)
        self.assertAlmostEqual(lon, 105.8, places=0)

    def test_agent_rtcm_message_dispatch(self):
        from test_receiver_base_readback import load

        decoder = load()['RTCMSignalDecoder']()
        handlers = {
            name: MagicMock()
            for name in ('_decode_1005', '_decode_1019', '_decode_1020',
                         '_decode_1042', '_decode_1044', '_decode_1045')
        }
        for name, handler in handlers.items():
            setattr(decoder, name, handler)
        decoder._decode_msm_payload = MagicMock(return_value={'messageType': 1074})

        for message_type, handler_name in (
            (1005, '_decode_1005'), (1006, '_decode_1005'),
            (1019, '_decode_1019'), (1020, '_decode_1020'),
            (1042, '_decode_1042'), (1044, '_decode_1044'),
            (1045, '_decode_1045'),
        ):
            with self.subTest(message_type=message_type):
                self.assertIsNone(decoder._decode_rtcm_message(message_type, b'payload', 'test'))
                handlers[handler_name].assert_called_with(b'payload', 'test')

        self.assertEqual(decoder._decode_rtcm_message(1074, b'msm', 'test'), {'messageType': 1074})
        decoder._decode_msm_payload.assert_called_once_with(1074, b'msm', 'test')

    def test_relay_decodes_rtcm_frames_and_merges_satellite_state(self):
        worker = RelayWorker({'target_mp': 'TEST_BASE'}, MagicMock())
        worker._source_failure_count = 3
        decoded = {'satellites': [{'system': 'GPS', 'prn': 4, 'snr': 38}]}
        with patch.object(geotek, 'extract_rtcm3_frames', return_value=[b'frame']), \
                patch.object(geotek.rtcm_signal_decoder, 'decode_sync', return_value=decoded):
            frames = worker._decode_source_frames(bytearray(), b'input')
        self.assertEqual(frames, [b'frame'])
        self.assertEqual(worker._source_failure_count, 0)
        self.assertEqual(worker.satellites['GPS:4']['snr'], 38)
        self.assertGreater(worker.satellites['GPS:4']['last_seen'], 0)

    def test_relay_cleanup_closes_sockets_and_resets_status(self):
        worker = RelayWorker({'target_mp': 'TEST_BASE'}, MagicMock())
        source, target = MagicMock(), MagicMock()
        worker._source_sock, worker._target_sock = source, target
        worker.is_connected = worker.source_connected = True
        worker.current_bps = worker.current_source_bps = 100
        worker.publish_status = MagicMock()
        worker._cleanup_source_session()
        source.close.assert_called_once()
        target.close.assert_called_once()
        self.assertIsNone(worker._source_sock)
        self.assertIsNone(worker._target_sock)
        self.assertFalse(worker.is_connected or worker.source_connected)
        self.assertEqual((worker.current_bps, worker.current_source_bps), (0, 0))
        worker.publish_status.assert_called_once()

    def test_relay_forwarding_requires_active_station_and_clears_failed_target(self):
        worker = RelayWorker({'target_mp': 'TEST_BASE'}, MagicMock())
        worker.log = MagicMock()
        target = MagicMock()
        self.assertIs(worker._forward_rtcm_frames(target, [b'frame']), target)
        target.sendall.assert_called_once_with(b'frame')
        self.assertEqual(worker.bytes_sent, 5)
        worker.station_enabled = False
        self.assertIs(worker._forward_rtcm_frames(target, [b'ignored']), target)
        worker.station_enabled = True
        worker._target_sock = target
        worker.is_connected = True
        target.sendall.side_effect = OSError('target closed')
        self.assertIsNone(worker._forward_rtcm_frames(target, [b'next']))
        target.close.assert_called_once()
        self.assertIsNone(worker._target_sock)
        self.assertFalse(worker.is_connected)

    def test_mqtt_source_command_batch_reports_progress_and_requires_ack(self):
        worker = MqttSourceWorker.__new__(MqttSourceWorker)
        worker.config_status = {}
        worker.publish_status = MagicMock()
        worker._send_command_with_ack = MagicMock(return_value=True)
        command = b'configure receiver'
        delay = geotek.COMMAND_DELAY_PREFIX + b'0'
        with patch.object(geotek, 'command_delay_seconds', return_value=0), \
                patch.object(geotek.time, 'sleep') as sleep:
            worker._execute_command_batch(MagicMock(), [command, delay, b'finish'])
        self.assertEqual(worker._send_command_with_ack.call_count, 2)
        self.assertEqual(sleep.call_count, 3)
        self.assertEqual(worker.config_status['state'], 'executing')
        self.assertEqual(worker.config_status['progress'], 'Executing 3/3')
        worker._send_command_with_ack.return_value = False
        with patch.object(geotek, 'command_delay_seconds', return_value=0), patch.object(geotek.time, 'sleep'):
            with self.assertRaisesRegex(TimeoutError, 'configure receiver'):
                worker._execute_command_batch(MagicMock(), [command])

    def test_mqtt_source_command_socket_closes_even_if_shutdown_fails(self):
        worker = MqttSourceWorker.__new__(MqttSourceWorker)
        worker.log = MagicMock()
        command_sock = MagicMock()
        command_sock.shutdown.side_effect = OSError('already closed')
        worker._close_command_source(None)
        command_sock.shutdown.assert_not_called()
        worker._close_command_source(command_sock)
        command_sock.close.assert_called_once()
        worker.log.assert_called_once()

    def test_geotek_decoder_ephemeris_dispatch_and_satellite_angles(self):
        decoder = geotek.RTCMSignalDecoder()
        eph = {
            'toe': 100.0, 'M0': 0.3, 'deln': 0.0, 'A': 26_560_000.0,
            'e': 0.01, 'omg': 0.2, 'cuc': 0.0, 'cus': 0.0, 'crc': 0.0,
            'crs': 0.0, 'i0': 0.94, 'idot': 0.0, 'cic': 0.0, 'cis': 0.0,
            'OMG0': 1.0, 'OMGd': 0.0, 'is_geo': True,
        }
        self.assertIsNone(decoder._eph2pos({'toe': 100.0, 'A': 0.0}, 100.0, 'GPS'))
        for system in ('GPS', 'GALILEO', 'BEIDOU'):
            position = decoder._eph2pos(eph, 700_000.0, system)
            self.assertEqual(len(position), 3)

        with patch.object(geotek.time, 'time', return_value=100.0):
            decoder._azel_cache['S'] = {'cached': (99.0, 10.0, 20.0)}
            self.assertEqual(decoder._msm_satellite_angles('S', 'cached', 0, 'GPS'), (10.0, 20.0))
            self.assertEqual(decoder._msm_satellite_angles('S', 'missing', 0, 'GPS'), (0.0, 0.0))
            decoder._base_positions['S'] = (1.0, 2.0, 3.0)
            decoder._ephemeris_data['S'] = {'gps': {'type': 'gps'}}
            decoder._eph2pos = MagicMock(return_value=(4.0, 5.0, 6.0))
            decoder._satazel = MagicMock(return_value=(90.0, 30.0))
            self.assertEqual(decoder._msm_satellite_angles('S', 'gps', 1000, 'GPS'), (90.0, 30.0))
            decoder._best_signal = MagicMock(side_effect=[(5, 35), (None, 0)])
            decoder._msm_satellite_angles = MagicMock(return_value=(90.0, 30.0))
            satellites = decoder._collect_msm_satellites(
                1077, 'S', SimpleNamespace(system='us', nav_system='GPS'), [1, 2], {}, 1000, 2000
            )
        self.assertEqual(len(satellites), 1)
        self.assertEqual(satellites[0]['signalId'], 5)
        self.assertTrue(satellites[0]['isTracking'])

    def test_geotek_decoder_dispatches_ephemeris_and_msm_types(self):
        decoder = geotek.RTCMSignalDecoder()
        handlers = {
            name: MagicMock()
            for name in ('_decode_1005', '_decode_1019', '_decode_1020', '_decode_1042', '_decode_1044', '_decode_1045')
        }
        for name, handler in handlers.items():
            setattr(decoder, name, handler)
        decoder._decode_msm_payload = MagicMock(return_value={'navSystem': 'GPS'})
        for message_type, handler_name in (
            (1005, '_decode_1005'), (1006, '_decode_1005'), (1019, '_decode_1019'),
            (1020, '_decode_1020'), (1042, '_decode_1042'), (1044, '_decode_1044'), (1045, '_decode_1045'),
        ):
            self.assertIsNone(decoder._decode_rtcm_message(message_type, b'payload', 'S'))
            handlers[handler_name].assert_called_with(b'payload', 'S')
        self.assertEqual(decoder._decode_rtcm_message(1077, b'msm', 'S'), {'navSystem': 'GPS'})
        decoder._decode_msm_payload.assert_called_once_with(1077, b'msm', 'S')

    def test_geotek_gsv_parser_normalizes_constellations_and_skips_bad_entries(self):
        parse = geotek._gsv_sentence_satellites
        self.assertEqual(parse('$GPGGA,not-gsv', {'GP': 'us'}), [])
        satellites = parse('$GPGSV,1,1,4,1,30,180,40,65,20,90,35,193,10,270,0,203,20,90,20', {'GP': 'us'})
        self.assertEqual([(item['system'], item['prn']) for item in satellites], [('us', 1), ('ru', 1), ('jp', 1)])
        self.assertEqual(parse('$GLGSV,1,1,1,65,45,180,32', {'GL': 'ru'})[0]['prn'], 1)


if __name__ == "__main__":
    unittest.main()
