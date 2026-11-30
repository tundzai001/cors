import importlib.util
import ssl
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock


PATH = Path(__file__).resolve().parents[2] / 'tools/diagnostics/probe_mqtt_credentials.py'
SPEC = importlib.util.spec_from_file_location('mqtt_credentials_probe', PATH)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class CredentialProbeTests(unittest.TestCase):
    def test_authentication_does_not_touch_station_topics(self):
        for accepted in (True, False):
            client = Mock()
            client.loop_start.side_effect = lambda: client.on_connect(
                client, None, None, SimpleNamespace(is_failure=not accepted), None)
            result = MODULE.probe_mqtt_auth(client, 'broker.example', 8883, 'user', 'password')
            self.assertEqual(result, accepted)
            client.tls_set.assert_called_once_with(cert_reqs=ssl.CERT_REQUIRED)
            client.publish.assert_not_called()
            client.subscribe.assert_not_called()
            client.will_set.assert_not_called()
            client.disconnect.assert_called_once()
            client.loop_stop.assert_called_once()

    def test_timeout_cleans_up_probe(self):
        client = Mock()
        with self.assertRaises(TimeoutError):
            MODULE.probe_mqtt_auth(client, 'broker.example', 8883, 'user', 'password', timeout=0.001)
        client.disconnect.assert_called_once()
        client.loop_stop.assert_called_once()
