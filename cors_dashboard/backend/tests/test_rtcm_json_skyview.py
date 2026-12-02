import unittest
import time
import threading
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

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


if __name__ == "__main__":
    unittest.main()
