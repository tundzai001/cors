import unittest
from unittest.mock import patch

from app import caster_helpers


class CasterHostAllowlistTests(unittest.TestCase):
    def test_only_configured_hosts_are_returned_in_canonical_form(self):
        with patch.object(
            caster_helpers, 'configured_caster_hosts',
            return_value=['caster.example', 'backup.example'],
        ):
            self.assertEqual(
                caster_helpers.validate_caster_hosts(
                    ['CASTER.EXAMPLE.', 'backup.example', 'caster.example']
                ),
                ['caster.example', 'backup.example'],
            )
            for host in ('evil.example', '127.0.0.1', 'https://caster.example', 'caster.example\r\nX: y'):
                with self.subTest(host=host), self.assertRaises(ValueError):
                    caster_helpers.validate_caster_hosts([host])

    def test_missing_configuration_and_empty_targets_fail_closed(self):
        with patch.object(caster_helpers, 'configured_caster_hosts', return_value=[]):
            with self.assertRaises(ValueError):
                caster_helpers.validate_caster_hosts(['caster.example'])

        with patch.object(caster_helpers, 'configured_caster_hosts', return_value=['caster.example']):
            with self.assertRaises(ValueError):
                caster_helpers.validate_caster_hosts([])


if __name__ == '__main__':
    unittest.main()
