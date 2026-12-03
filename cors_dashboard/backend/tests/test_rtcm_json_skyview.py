import unittest
import time
import threading
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import AsyncMock, patch

from app.mqtt import _bound_rtcm_skyview_calculated
from app.rtcm_signal_decoder import RTCMSignalDecoder, _rtcm_msm_prn, crc24q
from app.utils import NMEAParser
from app import mqtt
from app import rtcm_signal_decoder as decoder_module


class RtcmJsonSkyviewTests(unittest.TestCase):
    def test_glonass_ephemeris_rejects_invalid_ranges_before_cache(self):
        def decode(prn=1, frequency=0, pos_x=51_200_000, vel_x=0):
            uints = iter((prn, frequency + 7, 12, 0, 0, 0, 12))
            ints = iter((vel_x, pos_x, 0, 0, 0, 0, 0, 0, 0, 0, 0))
            reader = type("Reader", (), {
                "read_uint": lambda self, width: next(uints),
                "read_int": lambda self, width: next(ints),
                "skip": lambda self, width: None,
            })()
            decoder = RTCMSignalDecoder()
            with patch.object(decoder_module, "BitReader", return_value=reader):
                decoder._decode_1020(bytes(44), "BASE")
            return decoder._ephemeris_data.get("BASE", {})

        self.assertIn("RTCM:ru:1", decode())
        for values in ({"prn": 0}, {"prn": 25}, {"frequency": 7}, {"pos_x": 0}, {"vel_x": 30_000_000}):
            with self.subTest(values=values):
                self.assertEqual(decode(**values), {})

    def test_decoder_evicts_all_state_for_old_serial(self):
        decoder = RTCMSignalDecoder()
        with patch.object(decoder_module, 'MAX_SERIAL_STATES', 2):
            for serial in ('A', 'B'):
                decoder._touch_serial(serial)
                decoder._buffers[serial] = b'data'
                decoder._base_positions[serial] = (1, 2, 3)
                decoder._ephemeris_data[serial] = {'G01': {}}
                decoder._azel_cache[serial] = {'G01': (0, 0, 0)}
            decoder._touch_serial('B')
            decoder._touch_serial('C')
        for cache in (decoder._buffers, decoder._base_positions, decoder._ephemeris_data, decoder._azel_cache):
            self.assertNotIn('A', cache)
            self.assertIn('B', cache)

    def test_decoder_enforces_production_serial_state_limit(self):
        decoder = RTCMSignalDecoder()
        limit = decoder_module.MAX_SERIAL_STATES
        for index in range(limit + 1):
            serial = f'BASE-{index}'
            self.assertEqual(decoder._touch_serial(serial), serial)
            decoder._buffers[serial] = b'data'
            decoder._base_positions[serial] = (1.0, 2.0, 3.0)
            decoder._ephemeris_data[serial] = {'G01': {}}
            decoder._azel_cache[serial] = {'G01': (0.0, 0.0, 0.0)}

        caches = (decoder._buffers, decoder._base_positions,
                  decoder._ephemeris_data, decoder._azel_cache)
        self.assertEqual(len(decoder._serial_lru), limit)
        for cache in caches:
            self.assertEqual(len(cache), limit)
            self.assertNotIn('BASE-0', cache)
            self.assertIn(f'BASE-{limit}', cache)

    def test_decoder_bounds_packets_and_satellites_per_call(self):
        header_and_payload = b'\xd3\x00\x02\xfa\x00'
        frame = header_and_payload + crc24q(header_and_payload).to_bytes(3, 'big')
        decoder = RTCMSignalDecoder()
        with patch.object(decoder_module, 'MAX_PACKETS_PER_DECODE', 2):
            decoded = decoder.decode_sync('BASE', frame * 5)
        self.assertEqual(len(decoded['packets']), 2)
        self.assertEqual(decoded['bufferedBytes'], len(frame) * 3)

        packets, satellites = [], {}
        values = [{'id': f'RTCM:G:{index}', 'snr': 42} for index in range(4)]
        with patch.object(decoder_module, 'MAX_SATELLITES_PER_DECODE', 2):
            decoder._collect_decoded_packet(
                1077, {'navSystem': 'GPS', 'msmLevel': 7, 'satellites': values},
                packets, satellites,
            )
        self.assertEqual(len(satellites), 2)

    def test_nmea_station_buffers_are_isolated_and_bounded(self):
        def sentence(body):
            checksum = 0
            for char in body:
                checksum ^= ord(char)
            return f'${body}*{checksum:02X}'

        with patch.dict(mqtt.nmea_parser_cache, {}, clear=True):
            first = sentence('GPGSV,3,1,08,01,45,090,40')
            repeat = sentence('GPGSV,3,2,08,02,50,100,42')
            last = sentence('GPGSV,3,3,08,03,55,110,43')
            mqtt.parse_nmea_sentence('A', first)
            for _ in range(100):
                mqtt.parse_nmea_sentence('A', repeat)
            self.assertLessEqual(sum(map(len, mqtt.nmea_parser_cache['A'].gsv_buffer.values())), 64)
            mqtt.parse_nmea_sentence('B', sentence('GPGSV,1,1,01,09,40,080,35'))
            result = mqtt.parse_nmea_sentence('A', last)
            self.assertNotIn(9, [sat['prn'] for sat in result['satellites']])
            self.assertLessEqual(len(result['satellites']), 64)

    def test_nmea_parser_cache_serializes_concurrent_mutations(self):
        first_entered = threading.Event()
        release_first = threading.Event()
        second_entered = threading.Event()

        class BlockingParser:
            def parse(self, sentence):
                if sentence == 'first':
                    first_entered.set()
                    if not release_first.wait(timeout=2):
                        raise TimeoutError('test did not release first parse')
                else:
                    second_entered.set()
                return sentence

        parser = BlockingParser()

        def parse_second():
            return mqtt.parse_nmea_sentence('BASE', 'second')

        with patch.dict(mqtt.nmea_parser_cache, {}, clear=True), \
             patch.object(mqtt, 'NMEAParser', return_value=parser):
            with ThreadPoolExecutor(max_workers=2) as executor:
                first = executor.submit(mqtt.parse_nmea_sentence, 'BASE', 'first')
                self.assertTrue(first_entered.wait(timeout=1))
                second = executor.submit(parse_second)
                self.assertFalse(second_entered.wait(timeout=0.05))
                release_first.set()
                self.assertEqual(first.result(timeout=1), 'first')
                self.assertEqual(second.result(timeout=1), 'second')

        self.assertTrue(second_entered.is_set())

    def test_gsv_rejects_negative_prn_and_marks_tracked_satellites(self):
        parser = NMEAParser()
        parser.last_gsa = {'active_sats': [1]}
        parser._parse_gsv(['$GPGSV', '1', '1', '02', '-1', '45', '090', '40', '1', '45', '090', '40'])
        self.assertEqual([sat['prn'] for sat in parser.satellites.values()], [1])
        self.assertTrue(next(iter(parser.satellites.values()))['isTracking'])

    def test_incomplete_gsv_limits_talkers_and_satellites_per_message(self):
        parser = NMEAParser()
        fields = ['1', '45', '090', '40'] * 100
        for index in range(100):
            parser._parse_gsv([f'${index:02}GSV', '3', '1', '99', *fields])
        self.assertLessEqual(len(parser.gsv_buffer), 16)
        self.assertLessEqual(sum(map(len, parser.gsv_buffer.values())), 64)
        self.assertTrue(all(len(satellites) <= 4 for satellites in parser.gsv_buffer.values()))

    def test_nmea_rejects_invalid_missing_and_extended_checksums(self):
        sentence = '$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*47'
        parser = NMEAParser()
        self.assertEqual(parser.parse(sentence)['type'], 'GGA')
        checksum = 0
        for char in sentence[1:]:
            checksum ^= ord(char)
        extra_delimiter = f'{sentence}*{checksum:02X}'
        for invalid in (sentence[:-3], sentence[:-2] + '00', sentence + 'junk', sentence[:-1], sentence[:-2] + 'ZZ', extra_delimiter):
            with self.subTest(sentence=invalid):
                self.assertIsNone(parser.parse(invalid))

    def test_calculated_skyview_payload_is_bounded(self):
        satellites = {str(index): {"prn": index} for index in range(100)}
        bounded = _bound_rtcm_skyview_calculated({"type": "rtcm_skyview_calculated", "satellites": satellites})
        self.assertEqual(len(bounded["satellites"]), 64)
        self.assertEqual(bounded["satellites"][0], {"prn": 0})
        self.assertEqual(_bound_rtcm_skyview_calculated({"satellites": "invalid"})["satellites"], [])

    def test_rtcm_skyview_cache_is_capped_per_serial(self):
        satellites = [{'id': f'RTCM:G:{index}', 'prn': index} for index in range(20)]
        with patch.dict(mqtt.device_telemetry_cache, {}, clear=True), \
             patch.object(mqtt, 'RTCM_MAX_CACHED_SATELLITES_PER_SERIAL', 10):
            mqtt._cache_rtcm_signal_snapshot('BASE', {'satellites': satellites})
            cached = mqtt.device_telemetry_cache['BASE']['rtcm_satellites']

        self.assertEqual(len(cached), 10)
        self.assertNotIn('RTCM:G:0', cached)
        self.assertIn('RTCM:G:19', cached)

    def test_agent_constellation_names_are_case_insensitive(self):
        for nav_system, code in (
            ("GPS", "G"),
            ("GLONASS", "R"),
            ("GALILEO", "E"),
            ("BEIDOU", "C"),
        ):
            with self.subTest(nav_system=nav_system):
                decoded = RTCMSignalDecoder().decode_json(
                    "PI_test",
                    {"navSystem": nav_system, "satellites": [{"prn": 8, "snr": 42}]},
                )
                self.assertIsNotNone(decoded)
                self.assertFalse(decoded["satellites"][0]["has_geometry"])
                self.assertEqual(decoded["satellites"][0]["id"], f"RTCM:{code}:8")

    def test_geometry_is_reported_only_for_fresh_orbit_angles(self):
        decoder = RTCMSignalDecoder()
        packet = {"navSystem": "GPS", "satellites": [{"prn": 8, "snr": 42}]}
        decoder.decode_json("PI_test", packet)
        decoder._azel_cache["PI_test"]["RTCM:G:8"] = (time.time(), 90.0, 45.0)
        satellite = decoder.decode_json("PI_test", packet)["satellites"][0]
        self.assertTrue(satellite["has_geometry"])
        self.assertEqual(satellite["azimuth"], 90.0)
        decoder._azel_cache["PI_test"]["RTCM:G:8"] = (time.time() - 11, 90.0, 45.0)
        self.assertFalse(decoder.decode_json("PI_test", packet)["satellites"][0]["has_geometry"])

    def test_qzss_json_accepts_standard_public_prn(self):
        decoded = RTCMSignalDecoder().decode_json(
            "PI_test",
            {"navSystem": "QZSS", "satellites": [{"prn": 196, "snr": 42}]},
        )
        self.assertIsNotNone(decoded)
        self.assertEqual(decoded["satellites"][0]["id"], "RTCM:J:196")

    def test_base_position_keeps_skyview_available_and_uses_fresh_msm_geometry(self):
        decoder = RTCMSignalDecoder()
        decoder._base_positions['PI_test'] = (1000000.0, 6000000.0, 2000000.0)
        packet = {"navSystem": "GPS", "satellites": [{"prn": 8, "snr": 42}]}
        satellite = decoder.decode_json('PI_test', packet)['satellites'][0]
        self.assertFalse(satellite['has_geometry'])
        self.assertEqual(satellite['snr'], 42)
        decoder._azel_cache['PI_test']['RTCM:G:8'] = (time.time() - 11, 10.0, 20.0)
        decoder._azel_cache['PI_test']['RTCM:us:8'] = (time.time(), 90.0, 45.0)
        satellite = decoder.decode_json('PI_test', packet)['satellites'][0]
        self.assertTrue(satellite['has_geometry'])
        self.assertEqual((satellite['azimuth'], satellite['elevation']), (90.0, 45.0))

    def test_qzss_msm_satellite_id_maps_to_public_prn(self):
        self.assertEqual(_rtcm_msm_prn("jp", 4), 196)
        self.assertEqual(_rtcm_msm_prn("us", 4), 4)


class RawMqttIngressTests(unittest.IsolatedAsyncioTestCase):
    async def test_raw_nmea_updates_live_views_and_ignores_invalid_sentences(self):
        parsed = [
            None,
            {"type": "GGA", "quality": 4},
            {"type": "GSA", "used": 8},
            {"type": "GSV", "satellites": [1, 2]},
            {"type": "VTG", "speed": 3},
            {"type": ""},
            RuntimeError("parser failure"),
        ]
        broadcast = AsyncMock()
        cache = {}
        with patch.object(mqtt, "device_telemetry_cache", cache), \
             patch.object(mqtt, "parse_nmea_sentence", side_effect=parsed), \
             patch.object(mqtt.manager, "broadcast", broadcast), \
             patch.object(mqtt.logging, "debug"):
            for index in range(len(parsed)):
                await mqtt._handle_raw_nmea("S-NMEA", f"$sentence-{index}".encode())

        nmea = cache["S-NMEA"]["nmea_data"]
        self.assertEqual(nmea["gga"]["quality"], 4)
        self.assertEqual(nmea["gsa"]["used"], 8)
        self.assertEqual(nmea["satellites"], [1, 2])
        self.assertEqual(nmea["vtg"]["speed"], 3)
        self.assertIn("last_gsv_ts", nmea)
        self.assertEqual(broadcast.await_count, 5)

    async def test_raw_rtcm_skips_invalid_and_recent_gsv_then_broadcasts_decode(self):
        live_cache = {"S-RTCM": {"nmea_data": {"last_gsv_ts": 150}}}
        decoded = {"satellites": [{"id": "RTCM:G:1"}]}
        broadcast = AsyncMock()
        with patch.object(mqtt, "device_telemetry_cache", live_cache), \
             patch.object(mqtt.time, "time", return_value=110), \
             patch.object(mqtt.rtcm_signal_decoder, "decode", AsyncMock()) as decode:
            await mqtt._handle_raw_rtcm("S-RTCM", b"invalid")
            await mqtt._handle_raw_rtcm("S-RTCM", b"\xd3frame")
        decode.assert_not_awaited()

        with patch.object(mqtt, "device_telemetry_cache", {"S-RTCM": {"nmea_data": {}}}), \
             patch.object(mqtt.time, "time", return_value=500), \
             patch.object(mqtt.rtcm_signal_decoder, "decode", AsyncMock(side_effect=[None, decoded])), \
             patch.object(mqtt, "_cache_rtcm_signal_snapshot") as cache, \
             patch.object(mqtt.manager, "broadcast", broadcast):
            await mqtt._handle_raw_rtcm("S-RTCM", b"\xd3no-decode")
            await mqtt._handle_raw_rtcm("S-RTCM", b"\xd3decoded")
        cache.assert_called_once_with("S-RTCM", decoded)
        broadcast.assert_awaited_once_with({"type": "rtcm_signal_update", "serial": "S-RTCM", "data": decoded})

    async def test_raw_data_dispatches_json_nmea_and_binary_paths(self):
        calculated = AsyncMock()
        raw_nmea = AsyncMock()
        raw_rtcm = AsyncMock()
        decoded = {"satellites": []}
        with patch.object(mqtt, "_broadcast_rtcm_skyview_calculated", calculated), \
             patch.object(mqtt.rtcm_signal_decoder, "decode_json", return_value=decoded), \
             patch.object(mqtt, "_cache_rtcm_signal_snapshot") as cache, \
             patch.object(mqtt.manager, "broadcast", AsyncMock()) as broadcast, \
             patch.object(mqtt, "_handle_raw_nmea", raw_nmea), \
             patch.object(mqtt, "_handle_raw_rtcm", raw_rtcm):
            await mqtt._handle_raw_data_message("S1", b'{"type":"rtcm_skyview_calculated"}')
            await mqtt._handle_raw_data_message("S1", b'{"type":"rtcm_skyview"}')
            await mqtt._handle_raw_data_message("S1", b"{malformed")
            await mqtt._handle_raw_data_message("S1", b"$GPGGA")
            await mqtt._handle_raw_data_message("S1", b"\xd3frame")

        calculated.assert_awaited_once_with("S1", {"type": "rtcm_skyview_calculated"})
        cache.assert_called_once_with("S1", decoded)
        self.assertEqual(broadcast.await_count, 1)
        raw_nmea.assert_awaited_once_with("S1", b"$GPGGA")
        self.assertEqual(raw_rtcm.await_args_list[0].args, ("S1", b"{malformed"))
        self.assertEqual(raw_rtcm.await_args_list[1].args, ("S1", b"\xd3frame"))


class MqttStatusPayloadTests(unittest.TestCase):
    def test_status_payload_rejects_invalid_identity_and_redacts_config(self):
        topic = "pi/devices/S1/status"
        self.assertIsNone(mqtt._decode_status_payload(topic, "S1", b"[]"))
        self.assertIsNone(mqtt._decode_status_payload(topic, "S1", b'{"serial":"S2"}'))
        self.assertIsNone(mqtt._decode_status_payload(topic, "S1", b"not-json"))
        self.assertIsNone(mqtt._decode_status_payload(topic, "S1", b"\xff"))

        status = mqtt._decode_status_payload(topic, "S1", b'{"status":"online","base_config":{"lat":1},"service_config":{"password":"hidden"}}')
        self.assertEqual(status["serial"], "S1")
        self.assertEqual(status["rtk_fix_status"], "DGPS")
        self.assertTrue(status["base_mode_active"])
        self.assertNotIn("hidden", repr(status))
        offline = mqtt._decode_status_payload(topic, "S1", b'{"status":"offline"}')
        self.assertEqual(offline["rtk_fix_status"], "NO_FIX")
        self.assertFalse(offline["base_mode_active"])

    def test_prepare_status_sync_detects_versions_sources_and_stream_rates(self):
        cache = {"S1": False, "S1_errors": ["existing"]}
        with patch.object(mqtt, "device_sync_cache", cache), \
             patch.object(mqtt, "cache_agent_sync_inputs") as update_cache, \
             patch.object(mqtt.settings, "APP_VERSION", "2.0"):
            result = mqtt._prepare_status_sync("S1", {
                "version": "1.0", "ntrip_stats": {"server1_bps": "3", "server2_bps": 4, "other_bps": 9},
                "command_source": {"mode": "fixed"},
            })
            unchanged = mqtt._prepare_status_sync("S1", {"command_source": {"mode": "fixed"}})
        self.assertEqual(result[0], False)
        self.assertTrue(any("Agent version" in error for error in result[1]))
        self.assertTrue(result[2])
        self.assertEqual(unchanged[2], False)
        update_cache.assert_any_call("S1", {"version": "1.0", "ntrip_stats": {"server1_bps": "3", "server2_bps": 4, "other_bps": 9}, "command_source": {"mode": "fixed"}, "bps": 7, "system_info": {"command_source": {"mode": "fixed"}}})

    def test_disabled_service_inputs_are_ignored_only_when_both_sides_disable_them(self):
        disabled = {
            "rtcm_enabled": False, "server1_enabled": "false", "serverhost1": "",
            "rtcmserver1": "", "ncomport": "", "stream_on_demand": "off",
        }
        ignored = mqtt._ignored_service_config_fields(disabled, disabled)
        self.assertIn("server1_enabled", ignored)
        self.assertIn("serverhost1", ignored)
        self.assertIn("rtcmserver1", ignored)
        self.assertIn("ncomport", ignored)
        partial = mqtt._ignored_service_config_fields({"rtcm_enabled": True}, {"rtcm_enabled": False})
        self.assertNotIn("rtcm_enabled", partial)
        self.assertNotIn("rtcmserver1", partial)

    def test_rtcm_satellite_cache_normalizes_timestamps_and_evicts_stale_or_over_limit_data(self):
        live_cache = {"S1": {"rtcm_satellites": []}}
        decoded = {
            "satellites": {
                "old": {"id": "old", "lastSeen": 1},
                "fresh": {"id": "fresh", "lastSeen": 999},
                "invalid-time": {"id": "invalid-time", "lastSeen": "invalid"},
                "future": {"id": "future", "lastSeen": 2_000_000},
                "not-a-satellite": "invalid",
            },
            "base_coords": {"lat": 21},
            "packets": {"1077": 2},
        }
        with patch.object(mqtt, "device_telemetry_cache", live_cache), \
             patch.object(mqtt.time, "time", return_value=1_000), \
             patch.object(mqtt, "RTCM_MAX_CACHED_SATELLITES_PER_SERIAL", 3):
            mqtt._cache_rtcm_signal_snapshot("S1", decoded)

        snapshot = live_cache["S1"]
        satellites = {item["id"]: item for item in snapshot["rtcm_signal_data"]["satellites"]}
        self.assertEqual(set(satellites), {"fresh", "invalid-time", "future"})
        self.assertEqual(satellites["fresh"]["lastSeen"], 999_000)
        self.assertEqual(satellites["invalid-time"]["lastSeen"], 1_000_000)
        self.assertEqual(satellites["future"]["lastSeen"], 1_000_000)
        self.assertEqual(snapshot["satellite_count"], 3)
        self.assertEqual(snapshot["base_coords"], {"lat": 21})
        self.assertEqual(snapshot["rtcm_stats"], {"1077": 2})
        self.assertIsNone(mqtt._normalize_rtcm_satellite("invalid", 4, 1_000_000))

        with patch.object(mqtt.time, "time", return_value=1_000):
            mqtt._cache_rtcm_signal_snapshot("S1", {"satellites": "invalid"})
            self.assertEqual(len(live_cache["S1"]["rtcm_signal_data"]["satellites"]), 3)
            self.assertIsNone(mqtt._cache_rtcm_signal_snapshot("S1", []))

    def test_agent_license_sync_hides_unverified_device_telemetry(self):
        token = "dt_" + "T" * 43
        token_fp = mqtt._fingerprint_token(token)
        ignored = {"status": "online", "bps": 12}
        self.assertTrue(mqtt._apply_agent_license_state(
            "INVALID", ignored, {"exists": False, "device_token": token}, None, True, []
        ))
        self.assertNotIn("auth_status", ignored.get("system_info", {}))

        verified = {"status": "online", "bps": 12, "system_info": {}}
        verified_errors = []
        self.assertTrue(mqtt._apply_agent_license_state(
            "S1", verified, {"exists": True, "device_token": token, "name": "Base"},
            token_fp, True, verified_errors,
        ))
        self.assertEqual(verified["name"], "Base")
        self.assertEqual(verified["status"], "online")
        self.assertTrue(verified["system_info"]["auth_status"]["token_synced"])
        self.assertFalse(verified["system_info"]["auth_status"]["token_deployment_pending"])
        self.assertFalse(verified_errors)

        unverified = {
            "status": "online", "bps": 120, "ntrip_connected": True,
            "ntrip_status": {"server1": {"connected": True}}, "ntrip_stats": {"bps": 120},
        }
        errors = []
        self.assertFalse(mqtt._apply_agent_license_state(
            "S1", unverified, {"exists": True, "device_token": token}, "wrong-fingerprint", True, errors
        ))
        self.assertEqual(unverified["status"], "awaiting_license")
        self.assertEqual(unverified["bps"], 0)
        self.assertFalse(unverified["ntrip_connected"])
        self.assertEqual(unverified["ntrip_status"], {})
        self.assertEqual(unverified["ntrip_stats"], {})
        self.assertIn("does not match", errors[0])

        missing_token = {"status": "online", "bps": 10}
        missing_errors = []
        self.assertFalse(mqtt._apply_agent_license_state(
            "S1", missing_token, {"exists": True}, None, True, missing_errors
        ))
        self.assertEqual(missing_token["status"], "awaiting_license")
        self.assertIn("has not been issued", missing_errors[0])

        bypassed = {"status": "online", "system_info": {}}
        self.assertTrue(mqtt._apply_agent_license_state(
            "S1", bypassed, {"exists": True, "license_bypass": True}, None, True, []
        ))
        self.assertEqual(bypassed["status"], "online")
        self.assertTrue(bypassed["system_info"]["auth_license_bypass"])

    def test_offline_since_preserves_existing_time_and_clamps_long_outages(self):
        data = {"status": "offline"}
        mqtt._set_offline_since(data, {"status": "offline", "offline_since": 900}, 1_000)
        self.assertEqual(data["offline_since"], 900)

        mqtt._set_offline_since(data, {"status": "online", "timestamp": 100}, 1_000)
        self.assertEqual(data["offline_since"], 280)
        mqtt._set_offline_since(data, {"status": "online", "timestamp": 900}, 1_000)
        self.assertEqual(data["offline_since"], 1_000)
        mqtt._set_offline_since(data, {"status": "online", "timestamp": "invalid"}, 1_000)
        self.assertEqual(data["offline_since"], 1_000)

        data["status"] = "online"
        mqtt._set_offline_since(data, {"status": "online"}, 1_000)
        self.assertIsNone(data["offline_since"])
        unknown = {"status": "unknown", "offline_since": 700}
        mqtt._set_offline_since(unknown, {"status": "offline"}, 1_000)
        self.assertIsNone(unknown["offline_since"])


class MqttStatusPersistenceTests(unittest.IsolatedAsyncioTestCase):
    async def test_status_persistence_skips_unneeded_deleted_and_retained_ghost_writes(self):
        flags = {"should_write": False, "new_status": "online"}
        with patch.object(mqtt, "_write_device_status", AsyncMock()) as write:
            await mqtt._persist_device_status("S1", {"status": "online"}, 100, True, flags, False)
        write.assert_not_awaited()

        flags["should_write"] = True
        with patch.object(mqtt, "device_was_deleted", return_value=True), \
             patch.object(mqtt, "_write_device_status", AsyncMock()) as write:
            await mqtt._persist_device_status("S1", {"status": "online"}, 100, True, flags, False)
        write.assert_not_awaited()

        with patch.object(mqtt, "device_was_deleted", return_value=False), \
             patch.object(mqtt, "device_metadata_cache", {"S1": {"exists": False}}), \
             patch.object(mqtt, "_write_device_status", AsyncMock()) as write:
            await mqtt._persist_device_status("S1", {"status": "online"}, 100, True, flags, True)
        write.assert_not_awaited()

    async def test_status_persistence_retries_database_errors_and_stops_after_third_failure(self):
        flags = {"should_write": True, "new_status": "offline"}
        status = {"status": "offline", "base_config": {"private": True}, "bps": 500, "sync_errors": []}
        with patch.object(mqtt, "device_was_deleted", return_value=False), \
             patch.object(mqtt, "_mqtt_status_write_needed", return_value=True), \
             patch.object(mqtt, "_write_device_status", AsyncMock(side_effect=[RuntimeError("db"), None])) as write, \
             patch.object(mqtt.asyncio, "sleep", AsyncMock()) as sleep:
            await mqtt._persist_device_status("S1", status, 100, False, flags, False)
        self.assertEqual(write.await_count, 2)
        self.assertEqual(write.await_args.args, ("S1", {"status": "offline", "timestamp": 100, "is_synced": False}))
        sleep.assert_awaited_once_with(0.5)

        with patch.object(mqtt, "device_was_deleted", return_value=False), \
             patch.object(mqtt, "_mqtt_status_write_needed", return_value=True), \
             patch.object(mqtt, "_write_device_status", AsyncMock(side_effect=RuntimeError("db"))) as write, \
             patch.object(mqtt.asyncio, "sleep", AsyncMock()) as sleep, \
             patch.object(mqtt.logging, "exception") as log_error:
            await mqtt._persist_device_status("S1", status, 100, False, flags, False)
        self.assertEqual(write.await_count, 3)
        self.assertEqual([call.args for call in sleep.await_args_list], [(0.5,), (1.0,)])
        log_error.assert_called_once()


if __name__ == "__main__":
    unittest.main()
