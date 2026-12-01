import json
import unittest
from unittest.mock import MagicMock, patch

from app.caster_status import _send_status_to_caster


class CasterStatusNotifyTests(unittest.IsolatedAsyncioTestCase):
    async def test_ntrip_ports_receive_http_status(self):
        payload = {"mountpoint": "HN01", "state": "streaming", "enabled": True}
        response = MagicMock()
        for host in ("aitogy.com.vn", "aitogy.click"):
            with self.subTest(host=host), patch("urllib.request.urlopen") as send:
                send.return_value.__enter__.return_value = response
                await _send_status_to_caster(f"{host}:2101", payload, "S1", "test")
                request = send.call_args.args[0]
                self.assertEqual(request.full_url, f"http://{host}:2101/api/station-status")
                self.assertEqual(json.loads(request.data), payload)

    async def test_explicit_https_is_preserved(self):
        with patch("urllib.request.urlopen") as send:
            await _send_status_to_caster("https://aitogy.com.vn:443", {}, "S1", "test")
        self.assertEqual(send.call_args.args[0].full_url, "https://aitogy.com.vn:443/api/station-status")

    async def test_explicit_http_is_preserved(self):
        with patch("urllib.request.urlopen") as send:
            await _send_status_to_caster("http://aitogy.click:2101", {}, "S2", "test")
        self.assertEqual(send.call_args.args[0].full_url, "http://aitogy.click:2101/api/station-status")

    async def test_untrusted_host_is_not_contacted(self):
        with patch("urllib.request.urlopen") as send:
            await _send_status_to_caster("aitogy.com.vn.example:2101", {}, "S1", "test")
            await _send_status_to_caster("http://user@aitogy.com.vn:2101", {}, "S1", "test")
        send.assert_not_called()
