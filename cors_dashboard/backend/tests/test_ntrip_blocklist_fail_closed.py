from contextlib import asynccontextmanager
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock
from unittest.mock import patch

from app import ntrip_control


class NtripBlocklistFailClosedTests(unittest.IsolatedAsyncioTestCase):
    async def test_database_failure_denies_wake(self):
        @asynccontextmanager
        async def failed_session():
            yield SimpleNamespace(execute=AsyncMock(side_effect=RuntimeError('database unavailable')))

        with patch.object(ntrip_control, 'auth_session_scope', failed_session):
            reason = await ntrip_control._check_rover_blocked('rover', 'BASE')

        self.assertEqual(reason, 'Blocklist unavailable; request denied')

    async def test_global_block_is_enforced_and_other_mountpoint_is_not_blocked(self):
        async def check(blocks, mountpoint):
            result = SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: blocks))

            @asynccontextmanager
            async def session():
                yield SimpleNamespace(execute=AsyncMock(return_value=result))

            with patch.object(ntrip_control, 'auth_session_scope', session):
                return await ntrip_control._check_rover_blocked('rover', mountpoint)

        self.assertEqual(
            await check([SimpleNamespace(mountpoint=None, reason='global block')], 'BASE'),
            'global block',
        )
        self.assertIsNone(
            await check([SimpleNamespace(mountpoint='OTHER', reason='scoped block')], 'BASE')
        )


if __name__ == '__main__':
    unittest.main()
