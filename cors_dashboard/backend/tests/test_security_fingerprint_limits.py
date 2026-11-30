from types import SimpleNamespace
import unittest
from unittest.mock import patch

from app import security


class FingerprintLimitTests(unittest.TestCase):
    def setUp(self):
        self.limiter = security.AdvancedRateLimiter(5, 5, 5, 10)

    def record(self, agent, ip, now):
        request = SimpleNamespace(headers={'User-Agent': agent})
        fingerprint = self.limiter._record_request_activity(request, now, ip)
        return fingerprint, self.limiter._score_fingerprint_rotation(ip, fingerprint)

    def test_memory_is_bounded_and_oldest_links_are_removed(self):
        with patch.object(security, 'MAX_TRACKED_FINGERPRINTS', 3), \
             patch.object(security.time, 'time', return_value=1000):
            first, _ = self.record('one', '192.0.2.1', 1000)
            self.record('two', '192.0.2.2', 1000)
            self.record('three', '192.0.2.3', 1000)
            self.record('four', '192.0.2.4', 1000)
        self.assertEqual(len(self.limiter.fingerprint_history), 3)
        self.assertNotIn(first, self.limiter.fingerprint_to_ips)
        self.assertNotIn('192.0.2.1', self.limiter.ip_fingerprints)

    def test_thresholds_remain_effective_and_user_agent_is_truncated(self):
        with patch.object(security.logger, 'critical'):
            for index in range(70):
                fingerprint, score = self.record('agent' * 1000, f'192.0.2.{index}', 1000)
        self.assertGreaterEqual(score, 50)
        self.assertEqual(len(self.limiter.fingerprint_to_ips[fingerprint]), security.MAX_TRACKED_LINKS)
        self.assertEqual(len(self.limiter.ip_fingerprints), security.MAX_TRACKED_LINKS)
        self.assertEqual(len(self.limiter.fingerprint_history[fingerprint]['ua']), 100)

    def test_cleanup_uses_last_seen_and_removes_reverse_links(self):
        with patch.object(security.time, 'time', return_value=1000):
            old, _ = self.record('old', '192.0.2.1', 1000)
            active, _ = self.record('active', '192.0.2.2', 1000)
            self.record('active', '192.0.2.2', 4500)
        with patch.object(security.time, 'time', return_value=4700):
            self.limiter.cleanup_stale_data()
        self.assertNotIn(old, self.limiter.fingerprint_history)
        self.assertIn(active, self.limiter.fingerprint_history)
        self.assertNotIn('192.0.2.1', self.limiter.ip_fingerprints)
