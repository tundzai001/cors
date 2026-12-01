import json
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import MagicMock, patch

from app.caster_status import _RejectCasterRedirects, _caster_status_target, _send_status_to_caster


class CasterStatusNotifyTests(unittest.IsolatedAsyncioTestCase):
    def test_production_caster_domains_always_use_http(self):
        self.assertEqual(_caster_status_target("https://aitogy.com.vn", 2101), "http://aitogy.com.vn:2101")
        self.assertEqual(_caster_status_target("aitogy.click", 2101), "http://aitogy.click:2101")
        self.assertEqual(_caster_status_target("https://aitogy.com.vn:8443", 2101), "http://aitogy.com.vn:8443")

    async def test_ntrip_ports_receive_http_status(self):
        payload = {"mountpoint": "HN01", "state": "streaming", "enabled": True}
        response = MagicMock()
        for host in ("aitogy.com.vn", "aitogy.click"):
            with self.subTest(host=host), patch("urllib.request.build_opener") as build:
                send = build.return_value.open
                send.return_value.__enter__.return_value = response
                await _send_status_to_caster(f"{host}:2101", payload, "S1", "test")
                request = send.call_args.args[0]
                self.assertEqual(request.full_url, f"http://{host}:2101/api/station-status")
                self.assertEqual(json.loads(request.data), payload)

    async def test_https_caster_config_uses_http_status_endpoint(self):
        with patch("urllib.request.build_opener") as build:
            await _send_status_to_caster("https://aitogy.com.vn:2101", {}, "S1", "test")
        send = build.return_value.open
        self.assertEqual(send.call_args.args[0].full_url, "http://aitogy.com.vn:2101/api/station-status")

    async def test_explicit_http_is_preserved(self):
        with patch("urllib.request.build_opener") as build:
            await _send_status_to_caster("http://aitogy.click:2101", {}, "S2", "test")
        send = build.return_value.open
        self.assertEqual(send.call_args.args[0].full_url, "http://aitogy.click:2101/api/station-status")

    async def test_untrusted_host_is_not_contacted(self):
        with patch("urllib.request.build_opener") as build:
            await _send_status_to_caster("aitogy.com.vn.example:2101", {}, "S1", "test")
            await _send_status_to_caster("http://user@aitogy.com.vn:2101", {}, "S1", "test")
        build.assert_not_called()

    def test_redirect_is_not_followed(self):
        calls = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                calls.append(self.path)
                self.send_response(302)
                self.send_header('Location', '/redirect-target')
                self.end_headers()
            def log_message(self, *_args):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            opener = urllib.request.build_opener(_RejectCasterRedirects())
            with self.assertRaises(urllib.error.HTTPError) as error:
                opener.open(f'http://127.0.0.1:{server.server_port}/first', timeout=3)
            error.exception.close()
            self.assertEqual(calls, ['/first'])
        finally:
            server.shutdown()
            thread.join()
            server.server_close()
