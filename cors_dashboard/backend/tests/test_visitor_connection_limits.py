import asyncio
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock

from app.websocket import VisitorManager


class VisitorConnectionLimitTests(unittest.IsolatedAsyncioTestCase):
    async def test_pending_accepts_are_counted_and_cancelled_slots_release(self):
        manager = VisitorManager(max_connections=2, max_per_ip=1)
        started = asyncio.Event()
        release = asyncio.Event()

        async def wait_to_accept():
            started.set()
            await release.wait()

        first = SimpleNamespace(client=SimpleNamespace(host='192.0.2.1'),
                                accept=AsyncMock(side_effect=wait_to_accept), close=AsyncMock())
        pending = asyncio.create_task(manager.connect(first, '192.0.2.1'))
        await started.wait()
        same_ip = SimpleNamespace(client=first.client, accept=AsyncMock(), close=AsyncMock())
        self.assertFalse(await manager.connect(same_ip, '192.0.2.1'))
        same_ip.accept.assert_not_awaited()
        second = SimpleNamespace(client=SimpleNamespace(host='192.0.2.2'), accept=AsyncMock(), close=AsyncMock())
        self.assertTrue(await manager.connect(second, '192.0.2.2'))
        third = SimpleNamespace(client=SimpleNamespace(host='192.0.2.3'), accept=AsyncMock(), close=AsyncMock())
        self.assertFalse(await manager.connect(third, '192.0.2.3'))
        pending.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await pending
        self.assertEqual(manager.pending_connections, 0)
        self.assertEqual(manager.pending_by_ip, {})
        self.assertTrue(await manager.connect(third, '192.0.2.3'))
        self.assertEqual(manager.get_count(), 2)

    async def test_failed_accept_does_not_leak_capacity(self):
        manager = VisitorManager(max_connections=1, max_per_ip=1)
        broken = SimpleNamespace(client=SimpleNamespace(host='192.0.2.1'),
                                 accept=AsyncMock(side_effect=RuntimeError('closed')), close=AsyncMock())
        with self.assertRaises(RuntimeError):
            await manager.connect(broken, '192.0.2.1')
        self.assertEqual(manager.pending_connections, 0)
        self.assertEqual(manager.pending_by_ip, {})
        self.assertEqual(manager.get_count(), 0)
