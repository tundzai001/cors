import ast
from pathlib import Path
import socket
import time
import unittest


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
