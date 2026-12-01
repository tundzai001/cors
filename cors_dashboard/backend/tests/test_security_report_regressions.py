import unittest
import json
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from fastapi.exceptions import RequestValidationError

from app.command_builder import build_base_survey_in_command
from app.license_manager import generate_device_token, is_device_token
from app.mqtt import _decode_status_payload
from app.zalo_bot_service import ZaloBotService
from app.schemas import redact_config_secrets, strip_status_config_secrets


class SecurityReportRegressionTests(unittest.TestCase):
    def test_unicore_survey_duration_rejects_command_injection(self):
        with self.assertRaises(ValueError):
            build_base_survey_in_command("Unicorecomm", "60\r\nunlogall", 1.0)

    def test_new_device_credentials_are_distinct(self):
        tokens = {generate_device_token() for _ in range(100)}
        self.assertEqual(len(tokens), 100)
        self.assertTrue(all(is_device_token(token) for token in tokens))

    def test_zalo_diagnostics_redacts_password_aliases(self):
        for alias in ("pass", "passwd", "mk", "pass1", "password2", "mqtt_pass1", "s2_mk"):
            with self.subTest(alias=alias):
                result = ZaloBotService._safe_debug_value({"nested": {alias: "synthetic-secret"}})
                self.assertEqual(result["nested"][alias], "<redacted>")

    def test_zalo_commands_redact_space_and_equals_forms(self):
        for command in ("/configset station pass synthetic-secret", "/roverupdate rover mk=synthetic-secret",
                        "/configset station pass1 synthetic-secret", "/configset station mqtt_pass1=synthetic-secret"):
            with self.subTest(command=command):
                self.assertNotIn("synthetic-secret", ZaloBotService._redact_command_secret(command))

    def test_numbered_credential_aliases_are_redacted(self):
        config = {"pass1": "secret", "pwd2": "secret", "mk3": "secret", "username1": "user", "bypass1": True}
        visible = redact_config_secrets(config)
        for key in ("pass1", "pwd2", "mk3", "username1"):
            self.assertIsNone(visible[key])
        self.assertTrue(visible["bypass1"])
        telemetry = strip_status_config_secrets(config)
        for key in ("pass1", "pwd2", "mk3"):
            self.assertNotIn(key, telemetry)
        self.assertTrue(telemetry["bypass1"])

    def test_mqtt_status_rejects_serial_mismatch_and_fills_missing_serial(self):
        topic = "pi/devices/LP_001122334455/status"
        self.assertIsNone(_decode_status_payload(
            topic,
            "LP_001122334455",
            json.dumps({"serial": "LP_FFEEDDCCBBAA", "status": "online"}).encode(),
        ))

        decoded = _decode_status_payload(
            topic,
            "LP_001122334455",
            json.dumps({"status": "online"}).encode(),
        )
        self.assertEqual(decoded["serial"], "LP_001122334455")


class ValidationSecretTests(unittest.IsolatedAsyncioTestCase):
    async def test_coordinator_cannot_self_grant_rover_or_station_capabilities(self):
        from app.routers.users import _validate_user_update_permissions

        coordinator = SimpleNamespace(id=7, role='coordinator', can_view_mobile_bases=False)
        for update in (
            {'can_create_rovers': True},
            {'extra_mountpoints': ['BASE']},
            {'allowed_bases': ['BASE']},
        ):
            with self.subTest(update=update), self.assertRaises(HTTPException) as error:
                await _validate_user_update_permissions(coordinator, coordinator, update, object())
            self.assertEqual(error.exception.status_code, 403)

    async def test_redis_rate_limit_uses_single_atomic_operation(self):
        from app.redis_client import RedisClient
        redis = AsyncMock()
        redis.eval.side_effect = range(1, 12)
        client = RedisClient()
        client._redis = redis
        results = await asyncio.gather(*(client.check_rate_limit('test-ip', 10, 60) for _ in range(11)))
        self.assertEqual(sum(results), 10)
        self.assertEqual(redis.eval.await_count, 11)
        redis.get.assert_not_awaited()
        redis.pipeline.assert_not_called()

    async def test_validation_error_does_not_log_or_echo_submitted_secrets(self):
        from app.main import validation_exception_handler
        secret = 'synthetic-secret'
        error = RequestValidationError([{
            'type': 'value_error', 'loc': ('body', 'password'),
            'msg': f'Invalid {secret}', 'input': secret,
        }], body={'password': secret})
        request = AsyncMock()
        with patch('app.main.logging.warning') as warning:
            response = await validation_exception_handler(request, error)
        self.assertEqual(response.status_code, 422)
        self.assertNotIn(secret, response.body.decode())
        self.assertNotIn(secret, str(warning.call_args))
        self.assertEqual(json.loads(response.body)['detail'][0]['loc'], ['body', 'password'])
        request.body.assert_not_awaited()
