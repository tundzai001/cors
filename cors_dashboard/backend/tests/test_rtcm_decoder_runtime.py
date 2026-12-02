import asyncio
import math
import unittest
from unittest.mock import patch

from app import rtcm_signal_decoder as decoder_module
from app.rtcm_signal_decoder import BitReader, RTCMSignalDecoder, crc24q


def bits_to_bytes(bits):
    padded = bits + [0] * (-len(bits) % 8)
    return bytes(
        sum(padded[offset + bit] << (7 - bit) for bit in range(8))
        for offset in range(0, len(padded), 8)
    )


def payload(message_type, fields):
    bits = []
    for value, width, signed in [(message_type, 12, False), *fields]:
        if signed and value < 0:
            value += 1 << width
        bits.extend((value >> shift) & 1 for shift in range(width - 1, -1, -1))
    return bits_to_bytes(bits)


def frame(data):
    header = b"\xd3" + len(data).to_bytes(2, "big")
    content = header + data
    return content + crc24q(content).to_bytes(3, "big")


def kepler_fields(prn, sqrt_a=5153 * (1 << 19), eccentricity=80_000_000, toe=100):
    return [
        (prn, 6, False), (0, 10, False), (0, 4, False), (0, 2, False),
        (0, 14, True), (0, 8, False), (0, 16, False), (0, 8, True),
        (0, 16, True), (0, 22, True), (0, 10, False), (0, 16, True),
        (0, 16, True), (0, 32, True), (0, 16, True), (eccentricity, 32, False),
        (0, 16, True), (sqrt_a, 32, False), (toe, 16, False), (0, 16, True),
        (0, 32, True), (0, 16, True), (0, 32, True), (0, 16, True),
        (0, 32, True), (0, 24, True),
    ]


class RtcmDecoderRuntimeTests(unittest.TestCase):
    def test_bit_reader_signed_reads_and_crc_vector(self):
        reader = BitReader(b"\xb0\x80")
        self.assertEqual(reader.read_uint(3), 5)
        self.assertEqual(reader.read_int(4), -8)
        reader.skip(1)
        self.assertEqual(reader.read_uint(1), 1)
        self.assertEqual(crc24q(b"123456789"), 0xCDE703)

    def test_serial_validation_pruning_and_satellite_state_bounds(self):
        decoder = RTCMSignalDecoder()
        for invalid in (None, "", "  ", "x" * 129, "bad\nserial"):
            self.assertIsNone(decoder._touch_serial(invalid))
        decoder._ephemeris_data["S1"] = {str(i): {} for i in range(260)}
        decoder._azel_cache["S1"] = {str(i): (0, 0, 0) for i in range(260)}
        decoder._prune_satellite_caches("S1")
        self.assertEqual(len(decoder._ephemeris_data["S1"]), 256)
        self.assertEqual(len(decoder._azel_cache["S1"]), 256)
        self.assertNotIn("0", decoder._ephemeris_data["S1"])

    def test_kepler_ephemeris_validation_and_positions(self):
        for sqrt_a, eccentricity, toe in (
            (3999, 0.01, 10), (math.nan, 0.01, 10), (5153, math.inf, 10),
            (5153, 0.2, 10), (5153, -0.01, 10), (5153, 0.01, 604801),
        ):
            self.assertFalse(RTCMSignalDecoder._valid_kepler_ephemeris(sqrt_a, eccentricity, toe))
        eph = {
            "A": 26_560_000.0**2, "e": 0.01, "M0": 0.2, "deln": 1e-9,
            "toe": 100.0, "OMG0": 0.5, "OMGd": -1e-9, "omg": 0.4,
            "i0": 0.94, "idot": 1e-10, "cuc": 0.0, "cus": 0.0,
            "crc": 0.0, "crs": 0.0, "cic": 0.0, "cis": 0.0,
        }
        for system in ("GPS", "GALILEO", "BEIDOU"):
            position = RTCMSignalDecoder._eph2pos(eph, 200.0, system)
            self.assertTrue(all(math.isfinite(value) for value in position))
        beidou_geo = {**eph, "is_geo": True}
        self.assertTrue(all(math.isfinite(value) for value in RTCMSignalDecoder._eph2pos(beidou_geo, 200, "BEIDOU")))
        self.assertIsNone(RTCMSignalDecoder._eph2pos({**eph, "A": 0}, 200, "GPS"))
        self.assertIsNotNone(RTCMSignalDecoder._eph2pos(eph, 604900, "GPS"))
        self.assertIsNotNone(RTCMSignalDecoder._eph2pos(eph, -604900, "GPS"))

    def test_ecef_llh_and_azimuth_edges(self):
        north_pole = RTCMSignalDecoder._ecef2pos(0.0, 0.0, 6_356_752.0)
        south_pole = RTCMSignalDecoder._ecef2pos(0.0, 0.0, -6_356_752.0)
        self.assertGreater(north_pole[0], 0)
        self.assertLess(south_pole[0], 0)
        ecef = RTCMSignalDecoder._llh2ecef(21.0, 105.0, 10.0)
        lat, lon, _ = RTCMSignalDecoder._ecef2pos(*ecef)
        self.assertAlmostEqual(math.degrees(lat), 21.0, places=4)
        self.assertAlmostEqual(math.degrees(lon), 105.0, places=4)
        self.assertEqual(RTCMSignalDecoder._satazel(ecef, ecef), (0.0, 0.0))
        self.assertGreaterEqual(RTCMSignalDecoder._satazel((ecef[0], ecef[1], ecef[2] + 1e6), ecef)[0], 0.0)

    def test_decode_1005_requires_complete_ecef_and_valid_radius(self):
        decoder = RTCMSignalDecoder()
        fields = [
            (1, 12, False), (0, 6, False), (0, 4, False),
            (63_781_370_000, 38, True), (0, 1, False), (0, 1, False),
            (0, 38, True), (0, 2, False), (0, 38, True),
        ]
        decoder._decode_1005(payload(1005, fields), "S1")
        self.assertAlmostEqual(decoder._base_positions["S1"][0], 6_378_137.0)
        decoder._decode_1005(b"\x00", "S2")
        invalid = [*fields]
        invalid[3] = (1, 38, True)
        decoder._decode_1005(payload(1005, invalid), "S3")
        self.assertNotIn("S2", decoder._base_positions)
        self.assertNotIn("S3", decoder._base_positions)

    def test_kepler_ephemeris_messages_parse_valid_and_reject_invalid_prns(self):
        decoders = ((1019, 3, 3), (1042, 3, 3), (1044, 1, 193), (1045, 3, 3))
        for message_type, encoded_prn, expected_prn in decoders:
            with self.subTest(message_type=message_type):
                decoder = RTCMSignalDecoder()
                fields = kepler_fields(encoded_prn)
                if message_type == 1042:
                    # BeiDou uses wider clock/orbit fields and eight-second epochs.
                    fields = [
                        (encoded_prn, 6, False), (0, 13, False), (0, 4, False),
                        (0, 14, True), (0, 5, False), (0, 17, False), (0, 11, True),
                        (0, 22, True), (0, 24, True), (0, 5, False), (0, 18, True),
                        (0, 16, True), (0, 32, True), (0, 18, True),
                        (80_000_000, 32, False), (0, 18, True), (5153 * (1 << 19), 32, False),
                        (100, 17, False), (0, 18, True), (0, 32, True), (0, 18, True),
                        (0, 32, True), (0, 18, True), (0, 32, True), (0, 18, True), (0, 32, True),
                        (0, 24, True),
                    ]
                elif message_type == 1044:
                    fields = [(1, 4, False)] + [
                        (0, 16, False), (0, 8, True), (0, 16, True), (0, 22, True),
                        (0, 8, False), (0, 16, True), (0, 16, True), (0, 32, True),
                        (0, 16, True), (80_000_000, 32, False), (0, 16, True),
                        (5153 * (1 << 19), 32, False), (100, 16, False), (0, 16, True),
                        (0, 32, True), (0, 16, True), (0, 32, True), (0, 16, True),
                        (0, 32, True), (0, 24, True), (0, 14, True),
                    ]
                elif message_type == 1045:
                    fields = [
                        (encoded_prn, 6, False), (0, 30, False), (0, 14, True),
                        (0, 14, False), (0, 6, True), (0, 21, True), (0, 31, True),
                        (0, 16, True), (0, 16, True), (0, 32, True), (0, 16, True),
                        (80_000_000, 32, False), (0, 16, True), (5153 * (1 << 19), 32, False),
                        (100, 14, False), (0, 16, True), (0, 32, True), (0, 16, True),
                        (0, 32, True), (0, 16, True), (0, 32, True), (0, 24, True),
                    ]
                trailing_bits = {1019: 16, 1044: 41, 1045: 20}.get(message_type, 0)
                if trailing_bits:
                    fields.append((0, trailing_bits, False))
                decoder._decode_rtcm_packet(frame(payload(message_type, fields)), "S1")
                self.assertIn(f"RTCM:{'jp' if message_type == 1044 else 'cn' if message_type == 1042 else 'eu' if message_type == 1045 else 'us'}:{expected_prn}", decoder._ephemeris_data["S1"])

        decoder = RTCMSignalDecoder()
        decoder._decode_1019(payload(1019, kepler_fields(0)), "BAD")
        decoder._decode_1045(payload(1045, [(0, 6, False), *kepler_fields(1)[1:]]), "BAD")
        decoder._decode_1042(b"\x00", "SHORT")
        self.assertNotIn("BAD", decoder._ephemeris_data)

    def test_glonass_propagation_and_invalid_state(self):
        eph = {"pos": (25_000_000.0, 0.0, 0.0), "vel": (0.0, 3_000.0, 0.0),
               "acc": (0.0, 0.0, 0.0), "tb": 43_190.0}
        with patch("time.time", return_value=43_200.0):
            position = RTCMSignalDecoder._glonass_eph2pos(eph, 0.0)
        self.assertAlmostEqual(position[0], eph["pos"][0], delta=10.0)
        self.assertAlmostEqual(position[1], 30_000.0, delta=10.0)

    def test_msm_masks_and_signal_quality_for_each_level(self):
        for level in range(1, 8):
            with self.subTest(level=level):
                message_type = 1070 + level
                fields = [
                    (1, 12, False), (1000, 30, False), (0, 1, False), (0, 3, False),
                    (0, 7, False), (0, 2, False), (0, 2, False), (0, 1, False), (0, 3, False),
                    (1 << 61, 64, False), (1 << 30, 32, False), (1, 1, False),
                ]
                fields.append((0, {1: 10, 2: 10, 3: 10, 4: 18, 5: 22, 6: 32, 7: 36}[level], False))
                if level in (4, 6):
                    fields.extend(((0, 42, False), (42, 6, False)))
                elif level in (5, 7):
                    fields.extend(((0, 55 if level == 7 else 42, False), (640, 10, False), (0, 15, False)))
                decoder = RTCMSignalDecoder()
                result = decoder._decode_msm_payload(message_type, payload(message_type, fields), "S1")
                self.assertEqual(result["msmLevel"], level)
                if level <= 3:
                    self.assertEqual(result["satellites"], [])
                else:
                    self.assertEqual(result["satellites"][0]["prn"], 3)
                    self.assertTrue(result["satellites"][0]["isTracking"])

    def test_stream_parser_handles_split_bad_unknown_and_short_packets(self):
        decoder = RTCMSignalDecoder()
        packet = frame(payload(999, []))
        self.assertIsNone(decoder.decode_sync("S1", packet[:4]))
        self.assertEqual(decoder._buffers["S1"], packet[:4])
        decoded = decoder.decode_sync("S1", packet[4:])
        self.assertEqual(decoded["packets"][0]["messageType"], 999)
        self.assertEqual(decoded["errors"], 0)

        bad_crc = packet[:-1] + bytes([packet[-1] ^ 1])
        decoded = decoder.decode_sync("S2", b"noise" + bad_crc + packet)
        self.assertEqual(decoded["errors"], 1)
        self.assertEqual(len(decoded["packets"]), 1)
        self.assertIsNone(decoder.decode_sync("bad\nserial", packet))
        self.assertIsNone(decoder.decode_sync("S3", b"noise"))
        self.assertLessEqual(len(decoder._buffers["S3"]), decoder_module.MAX_BUFFER_BYTES)

    def test_decode_async_fast_rejects_and_decodes_rtcm(self):
        decoder = RTCMSignalDecoder()
        self.assertIsNone(asyncio.run(decoder.decode("S1", b"not rtcm")))
        packet = frame(payload(999, []))
        self.assertEqual(asyncio.run(decoder.decode("S1", packet))["packets"][0]["messageType"], 999)

    def test_orbit_geometry_cache_and_glonass_ephemeris_packet(self):
        decoder = RTCMSignalDecoder()
        info = decoder_module.MSM_TYPES[0]
        key = "RTCM:us:3"
        decoder._azel_cache["S1"] = {key: (1.0, 20.0, 30.0)}
        with patch.object(decoder_module.time, "time", return_value=2.0):
            self.assertEqual(decoder._msm_satellite_geometry("S1", key, info, 1000), (20.0, 30.0, True))
            self.assertEqual(decoder._json_satellite_geometry("S1", "G", 3, 2.0), (20.0, 30.0, True))

        decoder._base_positions["S2"] = (6_378_137.0, 0.0, 0.0)
        decoder._ephemeris_data["S2"] = {key: {"A": 26_560_000.0**2, "e": 0.01, "M0": 0.2,
            "deln": 0.0, "toe": 0.0, "OMG0": 0.5, "OMGd": 0.0, "omg": 0.4,
            "i0": 0.94, "idot": 0.0, "cuc": 0.0, "cus": 0.0, "crc": 0.0,
            "crs": 0.0, "cic": 0.0, "cis": 0.0}}
        with patch.object(decoder_module.time, "time", return_value=2.0):
            result = decoder._msm_satellite_geometry("S2", key, info, 1_000)
        self.assertTrue(result[2])
        self.assertIn(key, decoder._azel_cache["S2"])


if __name__ == "__main__":
    unittest.main()
