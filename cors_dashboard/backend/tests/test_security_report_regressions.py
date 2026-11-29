import unittest

from app.command_builder import build_base_survey_in_command
from app.license_manager import generate_device_token, is_device_token
from app.zalo_bot_service import ZaloBotService


class SecurityReportRegressionTests(unittest.TestCase):
    def test_unicore_survey_duration_rejects_command_injection(self):
        with self.assertRaises(ValueError):
            build_base_survey_in_command("Unicorecomm", "60\r\nunlogall", 1.0)

    def test_new_device_credentials_are_distinct(self):
        tokens = {generate_device_token() for _ in range(100)}
        self.assertEqual(len(tokens), 100)
        self.assertTrue(all(is_device_token(token) for token in tokens))

    def test_zalo_diagnostics_redacts_password_aliases(self):
        for alias in ("pass", "passwd", "mk", "pass1", "password2"):
            with self.subTest(alias=alias):
                result = ZaloBotService._safe_debug_value({"nested": {alias: "synthetic-secret"}})
                self.assertEqual(result["nested"][alias], "<redacted>")

    def test_zalo_commands_redact_space_and_equals_forms(self):
        for command in ("/configset station pass synthetic-secret", "/roverupdate rover mk=synthetic-secret"):
            with self.subTest(command=command):
                self.assertNotIn("synthetic-secret", ZaloBotService._redact_command_secret(command))
