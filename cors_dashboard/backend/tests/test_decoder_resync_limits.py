from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from app import esp_base_manager, mqtt


class DecoderResyncLimitTests(unittest.IsolatedAsyncioTestCase):
    async def test_flood_is_coalesced_and_inflight_request_gets_one_followup(self):
        loop = SimpleNamespace(is_running=lambda: True, call_soon_threadsafe=Mock())
        calls = []

        async def resync():
            calls.append(1)
            if len(calls) == 1:
                for _ in range(500):
                    mqtt._enqueue_decoder_resync()

        with patch.multiple(mqtt, main_loop=loop, decoder_resync_scheduled=False,
                            decoder_resync_again=False, IS_SHUTTING_DOWN=False), \
             patch.object(esp_base_manager, 'resync_decoder_workers', AsyncMock(side_effect=resync)), \
             patch.object(mqtt.asyncio, 'sleep', AsyncMock()):
            for _ in range(500):
                mqtt._enqueue_decoder_resync()
            self.assertEqual(loop.call_soon_threadsafe.call_count, 1)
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
