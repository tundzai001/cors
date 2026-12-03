import ast
import asyncio
import base64
import importlib.util
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch


SOURCE = Path(__file__).resolve().parents[1] / 'geotek_daithanh_aitogy.py'
tree = ast.parse(SOURCE.read_text())
functions = [node for node in tree.body if isinstance(node, ast.FunctionDef)
             and node.name in {'_split_ntrip_header', 'read_http_header'}]
scope = {'socket': socket, 'time': time, 'NTRIP_ICY_SUCCESS': b'ICY 200'}
exec(compile(ast.Module(body=functions, type_ignores=[]), str(SOURCE), 'exec'), scope)


class FakeSocket:
    def __init__(self, chunks):
        self.chunks = iter(chunks)
        self.timeouts = []

    def settimeout(self, value):
        self.timeouts.append(value)

    def recv(self, _size):
        return next(self.chunks)


class NtripHeaderLimitsTests(unittest.TestCase):
    def test_http_and_icy_headers_keep_rtcm_bytes(self):
        for header in (b'HTTP/1.1 200 OK\r\nX: y\r\n\r\n', b'ICY 200 OK\r\n'):
            sock = FakeSocket([header + b'\xd3\x00\x04'])
            parsed, leftover = scope['read_http_header'](sock, timeout=5)
            self.assertEqual(parsed, header)
            self.assertEqual(leftover, b'\xd3\x00\x04')
            self.assertEqual(sock.timeouts[-1], 5)

    def test_oversized_header_and_expired_timeout_are_rejected(self):
        oversized_socket = FakeSocket([b'x' * 1024] * 17)
        with self.assertRaises(ConnectionError):
            scope['read_http_header'](oversized_socket)
        expired_socket = FakeSocket([])
        with self.assertRaises(TimeoutError):
            scope['read_http_header'](expired_socket, timeout=0)


RECORDER_PATH = Path(__file__).resolve().parents[1] / 'rtcm_raw_recorder.py'
RECORDER_SPEC = importlib.util.spec_from_file_location('rtcm_raw_recorder_for_tests', RECORDER_PATH)
RECORDER = importlib.util.module_from_spec(RECORDER_SPEC)
sys.modules[RECORDER_SPEC.name] = RECORDER
RECORDER_SPEC.loader.exec_module(RECORDER)


class RawRecorderTests(unittest.IsolatedAsyncioTestCase):
    async def test_sourcetable_fetch_closes_connection_and_normalizes_mountpoints(self):
        reader = asyncio.StreamReader()
        reader.feed_data(
            b'HTTP/1.0 200 OK\r\n'
            b'STR;MountA;Network A;RTCM 3;1004(1);2;GPS;N/A;none;B;N;0;0;VN\r\n'
            b'STR;Network B;MountB;RTCM 3;1004(1);2;GPS;yes;none;B;N;0;0;VN\r\n'
            b'STR;MountA;Duplicate;RTCM 3;1004(1);2;GPS;N/A;none;B;N;0;0;VN\r\n'
            b'ENDSOURCETABLE\r\n'
        )
        reader.feed_eof()
        writer = SimpleNamespace(write=Mock(), drain=AsyncMock(), close=Mock(), wait_closed=AsyncMock())
        with patch.object(RECORDER.asyncio, 'open_connection', new=AsyncMock(return_value=(reader, writer))) as connect:
            result = await RECORDER.fetch_sourcetable('caster.test', 2101, 'test-agent')

        self.assertEqual(result, ['MountA', 'MountB'])
        connect.assert_awaited_once_with('caster.test', 2101)
        writer.close.assert_called_once()
        writer.wait_closed.assert_awaited_once()
        self.assertIn(b'User-Agent: test-agent', writer.write.call_args.args[0])

    async def test_response_header_parsing_handles_http_icy_errors_and_empty_streams(self):
        reader = asyncio.StreamReader()
        reader.feed_data(b'HTTP/1.1 200 OK\r\nX-Test: yes\r\n\r\n\xd3\x00\x02')
        reader.feed_eof()
        header, pending = await RECORDER.read_ntrip_response_header(reader)
        self.assertTrue(header.startswith(b'HTTP/1.1 200 OK'))
        self.assertEqual(pending, b'\xd3\x00\x02')

        self.assertEqual(RECORDER._split_ntrip_response_header(bytearray(b'ICY 200 OK\r\n\xd3\x00')),
                         (b'ICY 200 OK\r\n', b'\xd3\x00'))
        self.assertEqual(RECORDER._split_ntrip_response_header(bytearray(b'HTTP/1.1 403 Forbidden\r\nbody')),
                         (b'HTTP/1.1 403 Forbidden\r\n', b'body'))
        self.assertIsNone(RECORDER._split_ntrip_response_header(bytearray(b'HTTP/1.1 200 OK\r\nX: y\r\n')))

        empty = asyncio.StreamReader()
        empty.feed_eof()
        with self.assertRaisesRegex(RuntimeError, 'empty NTRIP response'):
            await RECORDER.read_ntrip_response_header(empty)

    async def test_writer_paths_metadata_and_reconnect_delay_are_bounded(self):
        with tempfile.TemporaryDirectory() as directory:
            writer = RECORDER.StationRawWriter(Path(directory), '../../outside station')
            self.assertTrue(writer.path.is_relative_to(Path(directory).resolve()))
            writer.write(b'\xd3\x00\x00')
            writer.flush()
            writer.close()
            writer.close()
            self.assertEqual(writer.path.read_bytes(), b'\xd3\x00\x00')
            events = [json.loads(line) for line in writer.event_path.read_text(encoding='utf-8').splitlines()]
            self.assertEqual([event['event'] for event in events], ['file_open', 'file_close'])
            RECORDER.write_run_metadata(Path(directory), {'host': 'caster.test'})
            self.assertEqual(json.loads((Path(directory) / 'run.json').read_text()), {'host': 'caster.test'})

        self.assertEqual(RECORDER.auth_header('user', 'password'),
                         'Authorization: Basic ' + base64.b64encode(b'user:password').decode() + '\r\n')
        args = SimpleNamespace(unavailable_retry_seconds=600, reconnect_seconds=5, max_reconnect_seconds=20)
        self.assertEqual(RECORDER.reconnect_delay(args, RECORDER.RecorderStats(), 'sourcetable unavailable'), 600)
        delay = RECORDER.reconnect_delay(args, RECORDER.RecorderStats(consecutive_failures=9), 'socket reset')
        self.assertGreaterEqual(delay, 20)
        self.assertLess(delay, 22.22)
        self.assertEqual(RECORDER.describe_exception(TimeoutError()), 'read timeout')
        self.assertEqual(RECORDER.describe_exception(RuntimeError()), 'RuntimeError')

    def test_recorder_cli_confines_output_and_mountpoint_files_to_workspace(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'RTCM_RECORDER_ROOT': directory}):
            with patch.object(sys, 'argv', ['recorder', '--host', 'caster.test', '--output', 'capture', '--mountpoint', 'A']):
                args = RECORDER.parse_args()
            self.assertEqual(args.output, Path(directory).resolve() / 'capture')
            self.assertEqual(args.mountpoint, ['A'])

            with patch.object(sys, 'argv', ['recorder', '--host', 'caster.test', '--output', '../outside']):
                with self.assertRaises(SystemExit):
                    RECORDER.parse_args()
