import asyncio
import importlib.util
import logging
from pathlib import Path
import unittest
from unittest.mock import AsyncMock, patch


MODULE_PATH = Path(__file__).resolve().parents[2] / "tools/diagnostics/debug_rtcm_flow.py"
SPEC = importlib.util.spec_from_file_location("debug_rtcm_flow", MODULE_PATH)
debug = importlib.util.module_from_spec(SPEC)
with patch.object(logging, "FileHandler", side_effect=lambda *args, **kwargs: logging.NullHandler()), patch.object(
    logging, "basicConfig"
):
    SPEC.loader.exec_module(debug)


def make_frame(payload=b"\x3e\xd0\x00\x01"):
    body = b"\xd3" + bytes((0, len(payload))) + payload
    return body + debug.crc24q(body).to_bytes(3, "big")


class FakeReader:
    def __init__(self, chunks):
        self.chunks = list(chunks)

    async def read(self, size):
        return self.chunks.pop(0) if self.chunks else b""


class FakeWriter:
    def __init__(self):
        self.data = bytearray()
        self.closed = False

    def write(self, data):
        self.data.extend(data)

    async def drain(self):
        return None

    def close(self):
        self.closed = True

    async def wait_closed(self):
        return None


class DebugRtcmFlowTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        for key in ("mqtt", "ntrip"):
            debug.stats[key].update({
                "connected": False, "total_bytes": 0, "rtcm_bytes": 0,
                "last_sec_bytes": 0.0, "last_sec_rtcm": 0.0,
                "history": [], "rtcm_history": [], "last_recv_time": 0.0,
            })
        debug.stats["ntrip"]["reconnect_count"] = 0
        debug.last_seen["mqtt"].clear()
        debug.last_seen["ntrip"].clear()
        debug.mqtt_buffer.clear()
        debug.ntrip_buffer.clear()

    def test_rtcm_crc_and_extraction_resynchronize_partial_and_invalid_frames(self):
        self.assertEqual(debug.crc24q(b"123456789"), 0xCDE703)
        frame = make_frame()
        buffer = bytearray(b"noise" + frame[:5])
        self.assertEqual(debug.extract_rtcm3_frames(buffer), [])
        buffer.extend(frame[5:])
        self.assertEqual(debug.extract_rtcm3_frames(buffer), [frame])
        self.assertEqual(buffer, bytearray())

        bad_header = b"\xd3\xfc\x00\x00\x00\x00"
        bad_crc = bytearray(frame)
        bad_crc[-1] ^= 0x01
        buffer.extend(bad_header + bad_crc + frame)
        self.assertEqual(debug.extract_rtcm3_frames(buffer), [frame])

    def test_mqtt_callbacks_track_connection_nmea_and_valid_rtcm(self):
        client = unittest.mock.Mock()
        debug.on_connect(client, None, None, 0)
        self.assertTrue(debug.stats["mqtt"]["connected"])
        client.subscribe.assert_called_once()

        payload = b"$GPGGA,one\r\n" + make_frame()
        with patch.object(debug.time, "time", return_value=100.5), patch.object(debug.logging, "info"):
            debug.on_message(client, None, unittest.mock.Mock(payload=payload))
        self.assertEqual(debug.stats["mqtt"]["total_bytes"], len(payload))
        self.assertEqual(debug.stats["mqtt"]["rtcm_bytes"], len(make_frame()))
        self.assertEqual(debug.last_seen["mqtt"]["NMEA"], 100.5)

        debug.on_connect(client, None, None, 5)
        self.assertFalse(debug.stats["mqtt"]["connected"])
        debug.on_disconnect(client, None, 0)
        self.assertFalse(debug.stats["mqtt"]["connected"])

    async def test_ntrip_header_handles_split_header_and_binary_tail(self):
        frame = make_frame()
        header, binary = await debug._read_ntrip_response_header(
            FakeReader([b"ICY 200 OK\r\nServer: caster\r\n", b"\r\n" + frame])
        )
        self.assertEqual(header, b"ICY 200 OK\r\nServer: caster")
        self.assertEqual(binary, frame)
        self.assertEqual(await debug._read_ntrip_response_header(FakeReader([])), (None, None))

    async def test_ntrip_sessions_reject_errors_and_forward_accepted_stream(self):
        writer = FakeWriter()
        with patch.object(debug, "_read_ntrip_response_header", new=AsyncMock(return_value=(None, None))), patch.object(
            debug.asyncio, "sleep", new=AsyncMock()
        ):
            self.assertFalse(await debug._run_ntrip_session(FakeReader([]), writer, "test"))
        self.assertTrue(writer.closed)
        self.assertIn(b"Authorization: Basic test", writer.data)

        rejected = FakeWriter()
        with patch.object(debug, "_read_ntrip_response_header", new=AsyncMock(return_value=(b"HTTP/1.1 401 Unauthorized", b""))), patch.object(
            debug.asyncio, "sleep", new=AsyncMock()
        ):
            self.assertFalse(await debug._run_ntrip_session(FakeReader([]), rejected, "test"))
        self.assertTrue(rejected.closed)

        accepted = FakeWriter()
        with patch.object(debug, "_read_ntrip_response_header", new=AsyncMock(return_value=(b"ICY 200 OK", make_frame()))), patch.object(
            debug, "_receive_ntrip_stream", new=AsyncMock()
        ):
            self.assertTrue(await debug._run_ntrip_session(FakeReader([]), accepted, "test"))
        self.assertTrue(debug.stats["ntrip"]["connected"])

    async def test_stream_receiver_and_accounting_keep_only_recent_rates(self):
        frame = make_frame()
        with patch.object(debug.logging, "warning"), patch.object(debug.time, "time", return_value=10.0):
            await debug._receive_ntrip_stream(FakeReader([frame, b""]), b"")
        self.assertEqual(debug.stats["ntrip"]["rtcm_bytes"], len(frame))
        self.assertEqual(debug.stats["ntrip"]["total_bytes"], len(frame))

        debug.stats["mqtt"]["history"] = [(-1, 100), (55, 40), (59, 20)]
        debug.stats["mqtt"]["rtcm_history"] = [(-1, 80), (55, 20), (59, 10)]
        debug.stats["ntrip"]["history"] = [(59, 30)]
        debug.stats["ntrip"]["rtcm_history"] = [(59, 20)]
        debug._refresh_recent_statistics(60)
        self.assertEqual(debug.stats["mqtt"]["history"], [(55, 40), (59, 20)])
        self.assertEqual(debug.stats["mqtt"]["last_sec_bytes"], 6.0)
        self.assertEqual(debug.stats["mqtt"]["last_sec_rtcm"], 3.0)

    async def test_monitor_retries_transport_failure_and_statistics_report_warnings(self):
        class StopLoop(Exception):
            pass

        with patch.object(debug.asyncio, "open_connection", new=AsyncMock(side_effect=OSError("offline"))), patch.object(
            debug.asyncio, "sleep", new=AsyncMock(side_effect=StopLoop)
        ), patch.object(debug.logging, "exception"):
            with self.assertRaises(StopLoop):
                await debug.start_ntrip_monitor()
        self.assertEqual(debug.stats["ntrip"]["reconnect_count"], 1)
        self.assertFalse(debug.stats["ntrip"]["connected"])

        with patch.object(debug.logging, "warning") as warning, patch.object(debug.logging, "critical") as critical:
            debug._log_flow_warning(21, 1, 0)
            warning.assert_called_once()
            debug._log_flow_warning(0, 40, 10)
            critical.assert_called_once()
        with patch.object(debug.logging, "info") as info, patch.object(debug, "_log_flow_warning"):
            debug._log_flow_statistics(60, 60)
            info.assert_called()

    async def test_periodic_statistics_stop_cleanly_when_cancelled(self):
        class StopLoop(Exception):
            pass

        with patch.object(debug.asyncio, "sleep", new=AsyncMock(side_effect=StopLoop)), patch.object(debug.logging, "info"):
            with self.assertRaises(StopLoop):
                await debug.print_statistics()

    async def test_main_uses_mqtt_v2_and_cleans_up_after_interrupt(self):
        client = unittest.mock.Mock()
        tasks = []

        def register_task(coroutine):
            coroutine.close()
            task = object()
            tasks.append(task)
            return task

        async def interrupt_gather(*scheduled):
            self.assertEqual(scheduled, tuple(tasks))
            raise KeyboardInterrupt

        with patch.object(debug.mqtt, "Client", return_value=client) as mqtt_client, patch.object(
            debug.asyncio, "create_task", side_effect=register_task
        ), patch.object(debug.asyncio, "gather", side_effect=interrupt_gather), patch.object(
            debug.logging, "info"
        ):
            await debug.main()

        mqtt_client.assert_called_once()
        client.username_pw_set.assert_called_once()
        client.connect.assert_called_once()
        client.loop_start.assert_called_once()
        client.loop_stop.assert_called_once()
        client.disconnect.assert_called_once()

    async def test_main_falls_back_to_legacy_client_and_returns_on_connect_error(self):
        client = unittest.mock.Mock()
        client.connect.side_effect = OSError("offline")
        with patch.dict("sys.modules", {"paho.mqtt.enums": None}), patch.object(
            debug.mqtt, "Client", return_value=client
        ) as mqtt_client, patch.object(debug.logging, "critical"):
            await debug.main()

        mqtt_client.assert_called_once_with()
        client.username_pw_set.assert_called_once()
        client.connect.assert_called_once()
        client.loop_start.assert_not_called()


if __name__ == "__main__":
    unittest.main()
