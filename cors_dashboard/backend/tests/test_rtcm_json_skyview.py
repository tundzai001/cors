import unittest
import time

from app.mqtt import _bound_rtcm_skyview_calculated
from app.rtcm_signal_decoder import RTCMSignalDecoder, _rtcm_msm_prn
from app.utils import NMEAParser


class RtcmJsonSkyviewTests(unittest.TestCase):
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
