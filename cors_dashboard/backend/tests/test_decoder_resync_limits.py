import asyncio
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from app import esp_base_manager, mqtt


class DecoderResyncLimitTests(unittest.IsolatedAsyncioTestCase):
    async def test_external_commands_are_bounded_and_rescheduled_after_loop_failure(self):
        loop = SimpleNamespace(is_running=Mock(return_value=False), call_soon_threadsafe=Mock())
        with patch.multiple(mqtt, main_loop=loop, external_command_pending={},
                            external_command_drain_scheduled=False, EXTERNAL_COMMAND_MAX_PENDING=2,
                            EXTERNAL_COMMAND_MAX_BYTES=10, EXTERNAL_COMMAND_CONCURRENCY=1,
                            IS_SHUTTING_DOWN=False):
            mqtt._enqueue_external_command('ntrip/test', b'first')
            self.assertFalse(mqtt.external_command_drain_scheduled)
            loop.is_running.return_value = True
            mqtt._enqueue_external_command('ntrip/test', b'first')
            loop.call_soon_threadsafe.assert_called_once()
            mqtt._enqueue_external_command('ntrip/test', b'second')
            mqtt._enqueue_external_command('ntrip/test', b'third')
            mqtt._enqueue_external_command('ntrip/test', b'x' * 11)
            self.assertEqual(len(mqtt.external_command_pending), 2)
            handled = []
            async def handler(topic, payload):
                handled.append((topic, payload))
            with patch.object(mqtt, 'external_command_handler', handler):
                await mqtt._drain_external_commands()
            self.assertCountEqual(handled, [('ntrip/test', b'first'), ('ntrip/test', b'second')])
            self.assertFalse(mqtt.external_command_drain_scheduled)

    async def test_external_command_handler_concurrency_is_bounded(self):
        active = 0
        maximum = 0
        async def handler(_topic, _payload):
            nonlocal active, maximum
            active += 1
            maximum = max(maximum, active)
            await asyncio.sleep(0)
            active -= 1
        pending = {(str(i), b'key'): ('ntrip/test', str(i).encode()) for i in range(9)}
        with patch.multiple(mqtt, external_command_pending=pending, external_command_drain_scheduled=True,
                            external_command_handler=handler, EXTERNAL_COMMAND_CONCURRENCY=2,
                            IS_SHUTTING_DOWN=False):
            await mqtt._drain_external_commands()
            self.assertEqual(maximum, 2)
            self.assertFalse(mqtt.external_command_pending)

    async def test_resync_cooldown_wait_is_woken_by_event(self):
        event = asyncio.Event()

        def stop_wait():
            mqtt.IS_SHUTTING_DOWN = True
            event.set()

        with patch.multiple(mqtt, decoder_resync_event=event, IS_SHUTTING_DOWN=False):
            asyncio.get_running_loop().call_later(0.01, stop_wait)
            await mqtt._wait_for_decoder_resync_cooldown()

    async def test_flood_is_coalesced_and_inflight_request_gets_one_followup(self):
        loop = SimpleNamespace(is_running=lambda: True, call_soon_threadsafe=Mock())
        calls = []

        async def resync():
            calls.append(1)
            if len(calls) == 1:
                for _ in range(500):
                    mqtt._enqueue_decoder_resync()

        with patch.multiple(mqtt, main_loop=loop, decoder_resync_scheduled=False,
                            decoder_resync_again=False, decoder_resync_wake_scheduled=False,
                            decoder_resync_event=asyncio.Event(),
                            IS_SHUTTING_DOWN=False), \
             patch.object(esp_base_manager, 'resync_decoder_workers', AsyncMock(side_effect=resync)), \
             patch.object(mqtt, '_wait_for_decoder_resync_cooldown', AsyncMock()):
            for _ in range(500):
                mqtt._enqueue_decoder_resync()
            # One worker start plus a single coalesced event wake.
            self.assertEqual(loop.call_soon_threadsafe.call_count, 2)
            await mqtt._drain_decoder_resync()
            self.assertEqual(len(calls), 2)
            self.assertFalse(mqtt.decoder_resync_scheduled)
            self.assertFalse(mqtt.decoder_resync_again)

    def test_stopped_loop_does_not_leave_resync_stuck(self):
        loop = SimpleNamespace(is_running=lambda: False)
        with patch.multiple(mqtt, main_loop=loop, decoder_resync_scheduled=False,
                            decoder_resync_again=False):
            mqtt._enqueue_decoder_resync()
            self.assertFalse(mqtt.decoder_resync_scheduled)
            self.assertFalse(mqtt.decoder_resync_again)
