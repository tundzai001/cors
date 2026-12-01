import asyncio
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from app.websocket import VisitorManager


class VisitorConnectionLimitTests(unittest.IsolatedAsyncioTestCase):
    async def test_connection_attempt_rate_is_limited_per_ip(self):
        manager = VisitorManager(max_connections=3, max_per_ip=3, max_attempts_per_minute=1)
        first = SimpleNamespace(client=SimpleNamespace(host='192.0.2.1'),
                                accept=AsyncMock(), close=AsyncMock())
        second = SimpleNamespace(client=SimpleNamespace(host='192.0.2.1'),
                                 accept=AsyncMock(), close=AsyncMock())
        self.assertTrue(await manager.connect(first, '192.0.2.1'))
        self.assertFalse(await manager.connect(second, '192.0.2.1'))
        second.close.assert_awaited_once()
        second.accept.assert_not_awaited()

    async def test_cancelled_visitor_releases_capacity_after_accept(self):
        from app import main
        manager = VisitorManager(max_connections=1, max_per_ip=1)
        socket = SimpleNamespace(client=SimpleNamespace(host='192.0.2.1'),
                                 accept=AsyncMock(), close=AsyncMock(),
                                 receive_text=AsyncMock(side_effect=asyncio.CancelledError()))
        with patch.object(main, 'visitor_manager', manager), \
             patch.object(main, '_schedule_visitor_update'), \
             patch.object(main, 'ui_manager', SimpleNamespace(broadcast=AsyncMock())):
            with self.assertRaises(asyncio.CancelledError):
                await main.track_visitors_endpoint(socket)
        self.assertEqual(manager.get_count(), 0)
        self.assertEqual(manager.active_sockets, [])
        self.assertEqual(manager.pending_connections, 0)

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

    async def test_visitor_updates_are_coalesced_and_only_include_count(self):
        from app import main
        started, release = asyncio.Event(), asyncio.Event()

        async def broadcast(message):
            started.set()
            await release.wait()

        sender = AsyncMock(side_effect=broadcast)
        loop = asyncio.get_running_loop()
        with patch.object(main, '_visitor_update_task', None), \
             patch.object(main, '_last_visitor_update_at', loop.time() - 2), \
             patch.object(main, 'visitor_manager', SimpleNamespace(get_count=lambda: 3)), \
             patch.object(main, 'ui_manager', SimpleNamespace(broadcast=sender)):
            main._schedule_visitor_update()
            task = main._visitor_update_task
            await started.wait()
            main._schedule_visitor_update()
            main._schedule_visitor_update()
            self.assertIs(main._visitor_update_task, task)
            release.set()
            await task
        sender.assert_awaited_once_with({'type': 'visitor_update', 'count': 3})

    async def test_failed_accept_does_not_leak_capacity(self):
        manager = VisitorManager(max_connections=1, max_per_ip=1)
        broken = SimpleNamespace(client=SimpleNamespace(host='192.0.2.1'),
                                 accept=AsyncMock(side_effect=RuntimeError('closed')), close=AsyncMock())
        with self.assertRaises(RuntimeError):
            await manager.connect(broken, '192.0.2.1')
        self.assertEqual(manager.pending_connections, 0)
        self.assertEqual(manager.pending_by_ip, {})
        self.assertEqual(manager.get_count(), 0)
