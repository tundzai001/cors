"""Security counters follow HTTP traffic and all enforcement sources."""
import ast
import asyncio
import hashlib
import logging
from collections import defaultdict, deque
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
import unittest
from unittest.mock import AsyncMock
from fastapi import HTTPException, status

APP = Path(__file__).resolve().parents[1] / 'app'


def methods(filename, classname, names, scope):
    tree = ast.parse((APP / filename).read_text(encoding='utf-8-sig'))
    cls = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == classname)
    extra = ({'__init__', '_score_request_pattern', '_record_request_activity',
              '_check_global_attack_pattern', '_record_traffic_tick', '_add_tracking_link',
              '_generate_fingerprint', '_score_fingerprint_rotation', '_forget_fingerprint',
              '_get_block_duration', '_cleanup_old_attempts', '_clear_tracking', '_cached_stats',
              '_vpn_suspect_stats', '_traffic_history_stats', '_build_security_stats',
              '_apply_attempt_policy', 'cleanup_stale_data'} if classname == 'AdvancedRateLimiter' else set())
    cls.body = [node for node in cls.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
                and node.name in names | extra]
    cls.bases = []
    exec(compile(ast.Module(body=[cls], type_ignores=[]), str(APP / filename), 'exec'), scope)
    return scope[classname]


class SecurityObservabilityTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.clock = SimpleNamespace(time=lambda: 1000.0, monotonic=lambda: 1000.0)
        scope = {'time': self.clock, 'asyncio': asyncio, 'defaultdict': defaultdict, 'deque': deque,
                 'hashlib': hashlib, 'MAX_TRACKED_FINGERPRINTS': 10000, 'MAX_TRACKED_LINKS': 64,
                 'FINGERPRINT_RETENTION_SECONDS': 3600, 'logger': logging.getLogger(__name__),
                 'Request': object, 'AsyncSession': object, 'Optional': Optional,
                 'HTTPException': HTTPException, 'status': status}
        cls = methods('security.py', 'AdvancedRateLimiter', {'record_http_request','record_block_event','merge_runtime_stats'}, scope)
        self.limiter = cls(max_attempts=5, window_minutes=5, block_duration_minutes=1,
                           permanent_block_threshold=6)
        self.limiter.http_counts = {}
        self.limiter.http_ip_last_seen = {}
        self.limiter.runtime_blocks = {}
        self.limiter.recent_blocks = deque(maxlen=200)
        self.limiter._stats_cache = {}

    def test_burst_detector_retains_more_than_its_detection_threshold(self):
        request = SimpleNamespace(headers={'User-Agent': 'browser'})
        scores = [self.limiter._score_request_pattern('192.0.2.10', request, 1000 + i / 10)
                  for i in range(11)]
        self.assertEqual(self.limiter.request_intervals['192.0.2.10'].maxlen, 11)
        self.assertEqual(scores[9], 20, 'ten rapid requests do not exceed the configured threshold')
        self.assertEqual(scores[10], 45, 'the eleventh rapid request activates burst scoring')

    def test_global_attack_rate_counts_each_request_once(self):
        request = SimpleNamespace(headers={})
        self.limiter._record_request_activity(request, 1000, '192.0.2.20')
        self.limiter._check_global_attack_pattern(1000)
        self.assertEqual(list(self.limiter.global_request_rate), [1000])
        self.limiter.global_request_rate.clear()
        self.limiter.GLOBAL_RATE_THRESHOLD = 2
        self.limiter.ATTACK_MODE_DURATION = 10
        for now in (1000, 1001, 1002):
            self.limiter._check_global_attack_pattern(now)
        self.assertTrue(self.limiter.attack_mode)
        self.limiter._check_global_attack_pattern(1013)
        self.assertFalse(self.limiter.attack_mode)

    def test_fingerprint_rotation_scores_and_tracking_links_stay_bounded(self):
        self.limiter.MAX_IPS_PER_FINGERPRINT = 2
        self.limiter.MAX_FINGERPRINTS_PER_IP = 1
        self.assertEqual(self.limiter._score_fingerprint_rotation('192.0.2.1', 'same'), 0)
        self.assertEqual(self.limiter._score_fingerprint_rotation('192.0.2.2', 'same'), 0)
        self.assertEqual(self.limiter._score_fingerprint_rotation('192.0.2.3', 'same'), 50)
        self.assertEqual(self.limiter._score_fingerprint_rotation('192.0.2.3', 'other'), 25)
        self.assertEqual(self.limiter._score_fingerprint_rotation('192.0.2.3', 'third'), 25)
        links = set()
        for index in range(80):
            self.limiter._add_tracking_link(links, str(index))
        self.assertEqual(len(links), 64)

    def test_cleanup_removes_stale_attempts_and_fingerprint_links(self):
        self.clock.time = lambda: 10000
        self.limiter.ip_attempts.update({'stale': deque([100]), 'fresh': deque([9950])})
        self.limiter.ip_fingerprints['stale'].add('old-fingerprint')
        self.limiter.fingerprint_to_ips['old-fingerprint'].add('stale')
        self.limiter.fingerprint_history['old-fingerprint'] = {
            'ips': {'stale'}, 'first_seen': 100, 'last_seen': 100,
        }
        self.limiter.fingerprint_to_ips['empty'] = set()
        self.limiter.cleanup_stale_data()
        self.assertNotIn('stale', self.limiter.ip_attempts)
        self.assertIn('fresh', self.limiter.ip_attempts)
        self.assertNotIn('old-fingerprint', self.limiter.fingerprint_history)
        self.assertNotIn('stale', self.limiter.ip_fingerprints)
        self.assertNotIn('empty', self.limiter.fingerprint_to_ips)

    def test_security_stats_cache_suspects_and_traffic_are_bounded(self):
        self.limiter._stats_cache['stats'] = {
            'value': {'count': 3}, 'ts': 998, 'attack_mode': False,
        }
        self.assertEqual(self.limiter._cached_stats('stats', 1000, 5)['_cache_age_seconds'], 2)
        self.assertIsNone(self.limiter._cached_stats('stats', 1003, 5))
        self.limiter.fingerprint_history.update({
            'low': {'ips': {'1', '2'}, 'recent_count': 10},
            'medium': {'ips': {'1', '2', '3'}, 'recent_count': 0},
            'high': {'ips': {'1', '2', '3', '4', '5'}, 'recent_count': 0},
            'critical': {'ips': {'1', '2', '3', '4'}, 'recent_count': 40},
        })
        suspects = self.limiter._vpn_suspect_stats()
        self.assertEqual([item['fingerprint'] for item in suspects], ['critical', 'high', 'medium'])
        self.assertEqual([item['risk_level'] for item in suspects], ['CRITICAL', 'HIGH', 'MEDIUM'])
        self.assertEqual([item['suggested_mitigation'] for item in suspects], ['challenge', 'challenge', 'monitor'])
        self.limiter.traffic_history = deque([1, 2, 3], maxlen=60)
        self.assertEqual(self.limiter._traffic_history_stats()[-3:], [1, 2, 3])
        self.assertEqual(len(self.limiter._traffic_history_stats()), 60)
        self.limiter.suspicious_patterns = {'low': 20, 'high': 21}
        stats = self.limiter._build_security_stats(1000, [], [])
        self.assertEqual(stats['suspicious_ips'], [{'ip': 'high', 'score': 21}])

    def test_block_duration_escalation_and_old_attempt_cleanup(self):
        self.limiter.BLOCK_DURATION_SECONDS = 60
        self.limiter.block_escalation.update({'first': 0, 'second': 2, 'last': 99})
        self.assertEqual(self.limiter._get_block_duration('first'), 60)
        self.assertEqual(self.limiter._get_block_duration('second'), 720)
        self.assertEqual(self.limiter._get_block_duration('last'), 2880)
        self.limiter.WINDOW_SECONDS = 300
        self.limiter.ip_attempts['ip'] = deque([600, 800, 950])
        self.limiter._cleanup_old_attempts('ip', 1000)
        self.assertEqual(list(self.limiter.ip_attempts['ip']), [800, 950])
        self.limiter._clear_tracking('ip')
        self.assertNotIn('ip', self.limiter.ip_attempts)

    async def test_login_policy_clears_success_and_enforces_threat_and_attempt_limits(self):
        self.limiter.ip_attempts['success'].append(900)
        await self.limiter._apply_attempt_policy(None, 'success', 'admin', 1000, 0, True)
        self.assertNotIn('success', self.limiter.ip_attempts)

        self.limiter.SUSPICIOUS_SCORE_THRESHOLD = 40
        self.limiter.attack_mode = True
        self.limiter.block_ip = AsyncMock()
        with self.assertRaises(HTTPException) as threat:
            await self.limiter._apply_attempt_policy(None, 'threat', 'user', 1000, 30, False)
        self.assertEqual(threat.exception.status_code, status.HTTP_403_FORBIDDEN)
        self.limiter.block_ip.assert_awaited_once()
        self.assertIn('45', self.limiter.block_ip.await_args.kwargs['reason'])

        self.limiter.attack_mode = False
        self.limiter.block_ip = AsyncMock()
        self.limiter.MAX_ATTEMPTS = 5
        self.limiter.PERMANENT_THRESHOLD = 2
        await self.limiter._apply_attempt_policy(None, 'permanent', 'user', 1000, 0, False)
        with self.assertRaises(HTTPException) as permanent:
            await self.limiter._apply_attempt_policy(None, 'permanent', 'user', 1001, 0, False)
        self.assertEqual(permanent.exception.status_code, status.HTTP_403_FORBIDDEN)
        self.limiter.block_ip.assert_awaited_once()

        self.limiter.MAX_ATTEMPTS = 2
        self.limiter.PERMANENT_THRESHOLD = 5
        self.limiter._apply_temporary_block = AsyncMock()
        await self.limiter._apply_attempt_policy(None, 'temporary', 'user', 1000, 0, False)
        with self.assertRaises(HTTPException) as temporary:
            await self.limiter._apply_attempt_policy(None, 'temporary', 'user', 1001, 0, False)
        self.assertEqual(temporary.exception.status_code, status.HTTP_429_TOO_MANY_REQUESTS)
        self.limiter._apply_temporary_block.assert_awaited_once()

    def test_http_counts_are_per_second_and_decay_to_zero(self):
        for _ in range(4): self.limiter.record_http_request('192.0.2.1', 999)
        self.assertEqual(self.limiter.merge_runtime_stats({}, [])['traffic_history'][-1], 4)
        self.clock.time = lambda: 1002
        self.assertEqual(self.limiter.merge_runtime_stats({}, [])['traffic_history'][-1], 0)
        self.clock.time = lambda: 1400
        self.assertEqual(self.limiter.merge_runtime_stats({}, [])['total_ips_tracked'], 0)
        self.assertEqual(sum(self.limiter.merge_runtime_stats({}, [])['traffic_history']), 0)

    def test_short_block_expires_but_history_remains(self):
        self.limiter.record_block_event('192.0.2.1', 'HTTP limit', 'http_rate_limit', blocked_until=1002)
        self.limiter.record_block_event('192.0.2.1', 'HTTP limit', 'http_rate_limit', blocked_until=1002)
        stats = self.limiter.merge_runtime_stats({}, [])
        self.assertEqual(stats['blocked_ips_count'], 1)
        self.assertEqual(stats['recent_blocks'][0]['count'], 2)
        self.clock.time = lambda: 1003
        stats = self.limiter.merge_runtime_stats({}, [])
        self.assertEqual(stats['blocked_ips_count'], 0)
        self.assertEqual(len(stats['recent_blocks']), 1)

    def test_redis_bans_are_visible_and_deduplicated(self):
        stats = self.limiter.merge_runtime_stats({'blacklisted_ips':[{'ip':'192.0.2.1'}],
            'temporary_blocked_ips':[{'ip':'192.0.2.1','blocked_until':1010},{'ip':'192.0.2.3','blocked_until':999}]}, ['192.0.2.1','192.0.2.2'])
        self.assertEqual(stats['permanent_blacklist_count'], 2)
        self.assertEqual(stats['blocked_ips_count'], 0)

    async def test_middleware_counts_and_records_short_rejections(self):
        redis = SimpleNamespace(check_rate_limit=AsyncMock(return_value=False), rate_limit_retry_after=AsyncMock(return_value=2))
        self.limiter._get_client_ip = lambda request: request.client.host
        scope = dict(time=self.clock, Request=object, rate_limiter=self.limiter, redis_client=redis,
                     health_monitor=SimpleNamespace(record_error=lambda *args: None),
                     status=SimpleNamespace(HTTP_429_TOO_MANY_REQUESTS=429), JSONResponse=lambda **kwargs: kwargs)
        middleware = methods('main.py','MonitoringMiddleware',{'dispatch'}, scope)()
        next_handler = AsyncMock()
        response = await middleware.dispatch(SimpleNamespace(client=SimpleNamespace(host='192.0.2.1')), next_handler)
        self.assertEqual(response['status_code'], 429)
        self.assertEqual(response['headers']['Retry-After'], '2')
        self.assertEqual(self.limiter.http_counts[1000], 1)
        self.assertEqual(self.limiter.merge_runtime_stats({}, [])['blocked_ips_count'], 1)
        next_handler.assert_not_awaited()

    async def test_unblock_clears_fallback_http_limit(self):
        cls = methods('redis_client.py','RedisClient',{'rate_limit_retry_after','clear_rate_limit'}, {'time':self.clock})
        redis = cls()
        redis._redis = None
        redis._fallback_limits = {'rate_limit:192.0.2.1':(1000, 1002)}
        self.assertEqual(await redis.rate_limit_retry_after('rate_limit:192.0.2.1'), 3)
        await redis.clear_rate_limit('rate_limit:192.0.2.1')
        self.assertNotIn('rate_limit:192.0.2.1', redis._fallback_limits)

if __name__ == '__main__': unittest.main()
