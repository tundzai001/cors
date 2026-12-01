import unittest

from app.status_reconciler import StatusReconciler, normalize_station_snapshot


class StatusReconcilerTests(unittest.IsolatedAsyncioTestCase):
    now = 1793268500

    def payload(self, boot, sequence, timestamp, status='online'):
        return dict(serial='esp_204340DD2568', status=status,
                    status_boot_id=boot, status_sequence=sequence,
                    agent_timestamp=timestamp, timestamp=timestamp)

    async def test_reboot_with_reset_uptime_recovers_online(self):
        reconciler = StatusReconciler()
        await reconciler.accept(self.payload('old', 100, 1036, 'offline'),
                                source='mqtt', received_at=self.now - 5)
        decision = await reconciler.accept(self.payload('new', 66, 430),
                                           source='mqtt', received_at=self.now)
        self.assertTrue(decision.accepted, decision.reason)
        self.assertEqual(decision.payload['status'], 'online')
        self.assertEqual(decision.payload['timestamp'], self.now)
        self.assertIsNone(decision.payload['agent_timestamp'])
        self.assertTrue(await reconciler.is_fresh('esp_204340DD2568', 180, now=self.now))
        old_boot = await reconciler.accept(self.payload('old', 101, 1040),
                                           source='mqtt', received_at=self.now + 1)
        self.assertEqual(old_boot.reason, 'retired_boot')

    async def test_synced_clock_can_reboot_before_time_sync(self):
        reconciler = StatusReconciler()
        await reconciler.accept(self.payload('old', 100, self.now - 5),
                                source='mqtt', received_at=self.now - 5)
        decision = await reconciler.accept(self.payload('new', 1, 20),
                                           source='mqtt', received_at=self.now)
        self.assertTrue(decision.accepted, decision.reason)

    async def test_uptime_retained_online_cannot_revive_offline_station(self):
        reconciler = StatusReconciler()
        decision = await reconciler.accept(self.payload('new', 66, 430),
                                           source='mqtt', retained=True, received_at=self.now)
        self.assertEqual(decision.reason, 'stale_retained_online')

    async def test_same_boot_still_rejects_duplicate_and_older_sequences(self):
        reconciler = StatusReconciler()
        await reconciler.accept(self.payload('new', 66, 430),
                                source='mqtt', received_at=self.now)
        for seq, reason in [(66, 'duplicate_sequence'), (65, 'out_of_order_sequence')]:
            decision = await reconciler.accept(self.payload('new', seq, 435),
                                               source='mqtt', received_at=self.now + 5)
            self.assertEqual(decision.reason, reason)

    async def test_unix_clock_still_rejects_older_boot_and_future_time(self):
        reconciler = StatusReconciler()
        await reconciler.accept(self.payload('current', 66, self.now),
                                source='mqtt', received_at=self.now)
        for boot, timestamp, reason in [
            ('older', self.now - 60, 'older_boot_timestamp'),
            ('future', self.now + 300, 'future_agent_timestamp'),
        ]:
            decision = await reconciler.accept(self.payload(boot, 1, timestamp),
                                               source='mqtt', received_at=self.now + 1)
            self.assertEqual(decision.reason, reason)

    async def test_fresh_epoch_retained_snapshot_still_accepted(self):
        reconciler = StatusReconciler()
        decision = await reconciler.accept(self.payload('new', 66, self.now - 5),
                                           source='mqtt', retained=True, received_at=self.now)
        self.assertTrue(decision.accepted, decision.reason)
        self.assertEqual(decision.payload['agent_timestamp'], self.now - 5)

    async def test_oversized_boot_id_cannot_replace_current_station_state(self):
        reconciler = StatusReconciler()
        first = await reconciler.accept(self.payload('current', 1, self.now),
                                        source='mqtt', received_at=self.now)
        self.assertTrue(first.accepted)
        rejected = await reconciler.accept(self.payload('x' * 129, 2, self.now + 1),
                                           source='mqtt', received_at=self.now + 1)
        self.assertEqual(rejected.reason, 'invalid_boot_id')
        subsequent = await reconciler.accept(self.payload('current', 2, self.now + 2),
                                             source='mqtt', received_at=self.now + 2)
        self.assertTrue(subsequent.accepted, subsequent.reason)

    async def test_oversized_status_and_event_do_not_replace_station_state(self):
        reconciler = StatusReconciler()
        first = await reconciler.accept(self.payload('current', 1, self.now),
                                        source='mqtt', received_at=self.now)
        self.assertTrue(first.accepted)
        for oversized in ({'status': 'x' * 129}, {'status_event': 'x' * 129}):
            decision = await reconciler.accept({**self.payload('current', 2, self.now + 1), **oversized},
                                               source='mqtt', received_at=self.now + 1)
            self.assertEqual(decision.reason, 'invalid_status')
        subsequent = await reconciler.accept(self.payload('current', 2, self.now + 2),
                                             source='mqtt', received_at=self.now + 2)
        self.assertTrue(subsequent.accepted, subsequent.reason)

    async def test_non_finite_status_numbers_do_not_interrupt_valid_updates(self):
        reconciler = StatusReconciler()
        for value in (float('inf'), float('nan'), 10 ** 1000):
            decision = await reconciler.accept(self.payload('current', value, value),
                                               source='mqtt', received_at=self.now)
            self.assertTrue(decision.accepted, decision.reason)
            self.assertIsNone(decision.payload['agent_timestamp'])
        valid = await reconciler.accept(self.payload('current', 1, self.now),
                                        source='mqtt', received_at=self.now + 1)
        self.assertTrue(valid.accepted, valid.reason)
        self.assertEqual(normalize_station_snapshot({'status': 'online', 'timestamp': float('inf')},
                                                    now=self.now)['status'], 'online')

    async def test_invalid_sequence_does_not_clear_previous_sequence(self):
        reconciler = StatusReconciler()
        await reconciler.accept(self.payload('current', 10, self.now), source='mqtt', received_at=self.now)
        await reconciler.accept(self.payload('current', float('inf'), self.now + 1),
                                source='mqtt', received_at=self.now + 1)
        stale = await reconciler.accept(self.payload('current', 9, self.now + 2),
                                        source='mqtt', received_at=self.now + 2)
        self.assertEqual(stale.reason, 'out_of_order_sequence')

    async def test_attacker_selected_serial_state_is_lru_bounded(self):
        reconciler = StatusReconciler(max_states=100)
        for index in range(101):
            serial = f'BASE-{index:03d}'
            decision = await reconciler.accept(
                {'serial': serial, 'status': 'online', 'status_boot_id': f'boot-{index}',
                 'status_sequence': 1, 'agent_timestamp': self.now + index},
                source='mqtt', received_at=self.now + index,
            )
            self.assertTrue(decision.accepted, decision.reason)

        self.assertEqual(len(reconciler._states), 100)
        self.assertIsNone(await reconciler.current_status('BASE-000'))
        self.assertEqual(await reconciler.current_status('BASE-100'), 'online')


if __name__ == '__main__':
    unittest.main()
