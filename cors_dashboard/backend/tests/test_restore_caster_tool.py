import unittest
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import restore_caster


class RestoreCasterTests(unittest.IsolatedAsyncioTestCase):
    async def test_source_validation_and_recheck(self):
        source = SimpleNamespace(mountpoint='71451', password='', source_data={'latitude': 21, 'longitude': 105})
        caster = SimpleNamespace(create_source=AsyncMock())
        self.assertEqual(await restore_caster.restore_source(caster, 'host', source, set(), True), 1)
        source.password = 'test'
        source.source_data = {'latitude': float('nan'), 'longitude': 105}
        self.assertEqual(await restore_caster.restore_source(caster, 'host', source, set(), True), 1)
        source.source_data = {'latitude': 21, 'longitude': 105}
        with patch.object(restore_caster, 'read_sources', new_callable=AsyncMock, return_value=[{'mountpoint': '71451'}]):
            self.assertEqual(await restore_caster.restore_source(caster, 'host', source, set(), True), 0)
        caster.create_source.assert_not_awaited()

    async def test_rover_failure_stops_after_three_unconfirmed_attempts(self):
        rover = SimpleNamespace(username='71511', password='test', mountpoints='71451',
            target_casters='host', max_connections=1, show_position=True, rtcm_cycle_enabled=False,
            rtcm_disconnect_interval_seconds=300, rtcm_disconnect_duration_seconds=10)
        caster = SimpleNamespace(get_users=AsyncMock(return_value=[]), create_user=AsyncMock())
        with patch.object(restore_caster, 'saved_rover_duration', return_value=60), \
             patch.object(restore_caster, 'wait_for_user', new_callable=AsyncMock, return_value=False):
            result = await restore_caster.restore_rover(caster, 'host', rover, set(), set(), True)
        self.assertEqual(result, (1, True))
        self.assertEqual(caster.create_user.await_count, 3)

    async def test_waits_for_user_to_appear(self):
        caster = SimpleNamespace(get_users=AsyncMock(side_effect=[[], [{'username': '71511'}]]))
        with patch.object(restore_caster.asyncio, 'sleep', new_callable=AsyncMock):
            self.assertTrue(await restore_caster.wait_for_user(caster, '71511'))
        self.assertEqual(caster.get_users.await_count, 2)

    async def test_preview_does_not_write_and_apply_restores_only_missing(self):
        source = SimpleNamespace(mountpoint='71451', password='test', source_data={'latitude': 21, 'longitude': 105})
        rover = SimpleNamespace(username='71511', password='test', mountpoints='71451',
            target_casters='aitogy.com.vn', is_active=True, expires_at=None,
            max_connections=1, show_position=True, rtcm_cycle_enabled=False,
            rtcm_disconnect_interval_seconds=300, rtcm_disconnect_duration_seconds=10)
        class Result:
            def __init__(self, items): self.items = items
            def scalars(self): return self
            def all(self): return self.items
        db = SimpleNamespace(execute=AsyncMock(side_effect=[Result([source]), Result([rover]), Result([])]))
        @asynccontextmanager
        async def session(): yield db
        caster = SimpleNamespace(get_users=AsyncMock(return_value=[]),
            _send_command=AsyncMock(return_value='SOURCETABLE 200 OK\r\nENDSOURCETABLE'),
            _parse_sourcetable=lambda _: [], get_sources=AsyncMock(return_value=[]),
            create_source=AsyncMock(return_value=True), create_user=AsyncMock(return_value=True))
        with patch.object(restore_caster, 'validate_caster_hosts', side_effect=lambda hosts: hosts), \
             patch.object(restore_caster, '_read_caster_config_from_env', return_value=([], {'port': 2101})), \
             patch.object(restore_caster, 'AsyncAuthSession', session), \
             patch.object(restore_caster, 'wait_for_user', new_callable=AsyncMock, return_value=True), \
             patch.object(restore_caster, 'CasterClient', return_value=caster):
            self.assertEqual(await restore_caster.restore('aitogy.com.vn'), 0)
            caster.create_source.assert_not_awaited(); caster.create_user.assert_not_awaited()
            db.execute.side_effect = [Result([source]), Result([rover]), Result([])]
            self.assertEqual(await restore_caster.restore('aitogy.com.vn', apply=True), 0)
            caster.create_source.assert_awaited_once(); caster.create_user.assert_awaited_once()


if __name__ == '__main__':
    unittest.main()
