import json
import unittest
from unittest.mock import MagicMock, patch

from app.caster_status import _send_status_to_caster


class CasterStatusNotifyTests(unittest.IsolatedAsyncioTestCase):
    async def test_ntrip_port_receives_https_status(self):
        payload = {"mountpoint": "HN01", "state": "streaming", "enabled": True}
        response = MagicMock()
        with patch("urllib.request.urlopen") as send:
            send.return_value.__enter__.return_value = response
            await _send_status_to_caster("aitogy.com.vn:2101", payload, "S1", "test")
        request = send.call_args.args[0]
        self.assertEqual(request.full_url, "https://aitogy.com.vn:2101/api/station-status")
        self.assertEqual(json.loads(request.data), payload)

    async def test_plain_http_status_url_is_rejected(self):
        with patch("urllib.request.urlopen") as send:
            await _send_status_to_caster("http://aitogy.com.vn:2101", {}, "S1", "test")
        send.assert_not_called()

    async def test_untrusted_host_is_not_contacted(self):
        with patch("urllib.request.urlopen") as send:
            await _send_status_to_caster("aitogy.com.vn.example:2101", {}, "S1", "test")
        send.assert_not_called()
