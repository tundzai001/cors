"""Route ownership must separate relay inputs from managed outputs."""
import asyncio
from contextlib import asynccontextmanager
import unittest
from unittest.mock import AsyncMock, MagicMock, patch
from app import models, ntrip_control as control


def rows(items):
    result = MagicMock()
    result.all.return_value = items
    return result


class RouteOwnershipTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.state = patch.multiple(control, mountpoint_serial_cache={}, command_mountpoints_cache=set(),
                                    mountpoint_cache_last_updated=0)
        self.state.start()
        self.addCleanup(self.state.stop)

    async def test_repeated_station_client_lease_upsert_refreshes_existing_session(self):
        existing = MagicMock(
            session_id="existing-session",
            expires_at=1,
            last_heartbeat_at=1,
            caster_host="old-caster.test",
        )
        result = MagicMock()
        result.scalar_one_or_none.return_value = existing
        db = MagicMock()
        db.execute = AsyncMock(side_effect=[result, result, result, result])

        first = await control._upsert_rtcm_session(
            db,
            session_id="new-first",
            serial="station",
            mountpoint="Base01",
            client_id="ntrip-mqtt:client",
            expires_at=190,
            now=100,
            caster_host="caster.test",
        )
        second = await control._upsert_rtcm_session(
            db,
            session_id="new-second",
            serial="station",
            mountpoint="BASE01",
            client_id="ntrip-mqtt:client",
            expires_at=280,
            now=190,
            caster_host="caster.test",
        )

        self.assertEqual(first, "existing-session")
        self.assertEqual(second, "existing-session")
        self.assertEqual(existing.expires_at, 280)
        self.assertEqual(existing.last_heartbeat_at, 190)
        self.assertEqual(existing.caster_host, "caster.test")
        self.assertEqual(db.execute.await_count, 4)
        db.add.assert_not_called()

    async def test_stop_does_not_deactivate_without_matching_lease(self):
        for entries, should_stop in (([], False), ([('session', 'other', 'caster.test')], False),
                                     ([('session', 'active', 'caster.test')], True)):
            with self.subTest(entries=entries):
                db = AsyncMock()
                db.execute.return_value = rows(entries)
                with patch.object(control, 'device_session_scope') as scope, \
                     patch.object(control.crud, 'get_device_by_serial', AsyncMock(return_value=object())), \
                     patch.object(control, '_extract_active_mountpoint', return_value='active'), \
                     patch.object(control, '_count_active_mountpoint_sessions', AsyncMock(return_value=0)), \
                     patch.object(control, '_set_station_stream', AsyncMock()) as stop:
                    scope.return_value.__aenter__.return_value = db
                    await control._ntrip_mqtt_stop('station', 'client', caster_host='caster.test')
                self.assertEqual(stop.await_count, int(should_stop))

    async def test_enabled_owner_wins_over_disabled_duplicate_in_either_row_order(self):
        old = ('old', {'mountpoint1': 'SinQuyen2', 'server1_enabled': False}, {})
        live = ('live', {'mountpoint1': 'SinQuyen2', 'server1_enabled': True}, {})
        for entries in ([old, live], [live, old]):
            control.mountpoint_cache_last_updated = 0
            db = AsyncMock()
            db.execute.return_value = rows(entries)
            self.assertEqual(await control._resolve_station_serial_by_mountpoint(db, 'SinQuyen2'), 'live')

    async def test_streaming_backup_owns_lease_without_waking_old_station(self):
        old = models.Device(serial='old', status='offline', service_config={'mountpoint1': 'SinQuyen1', 'server1_enabled': True})
        live = models.Device(serial='live', status='online', service_config={'mountpoint2': 'SinQuyen1', 'server2_enabled': True},
                             ntrip_status={'server2': {'connected': True}})
        db = AsyncMock()
        result = MagicMock()
        result.scalars.return_value.all.return_value = [old, live]
        db.execute.return_value = result
        with patch.object(control, '_check_rover_blocked', AsyncMock(return_value=None)), \
             patch.object(control, 'device_session_scope') as scope, \
             patch.object(control.crud, 'get_device_by_serial', AsyncMock(return_value=live)), \
             patch.object(control, '_ntrip_mqtt_start', AsyncMock(return_value={'wake_status': 'joined-existing', 'connected': True})) as start:
            scope.return_value.__aenter__.return_value = db
            response = await control._do_ntrip_wake('SinQuyen1', 'rover', 90, source_streaming=True)
        self.assertIn('STREAM_HINT: streaming', response.body.decode())
        self.assertIn('OK đã ghép vào phiên đang hoạt động', response.body.decode())
        self.assertNotIn('bật trạm thành công', response.body.decode())
        self.assertEqual(start.await_args.kwargs['serial'], 'live')
        self.assertTrue(start.await_args.kwargs['source_streaming'])

    async def test_streaming_source_without_confirmed_owner_is_passive(self):
        db = AsyncMock()
        result = MagicMock()
        result.scalars.return_value.all.return_value = []
        db.execute.return_value = result
        with patch.object(control, '_check_rover_blocked', AsyncMock(return_value=None)), \
             patch.object(control, 'device_session_scope') as scope, \
             patch.object(control, '_ntrip_mqtt_start', AsyncMock()) as start:
            scope.return_value.__aenter__.return_value = db
            response = await control._do_ntrip_wake('SinQuyen1', 'rover', 90, source_streaming=True)
        self.assertIn('CONTROL_MODE: passive', response.body.decode())
        start.assert_not_awaited()

    async def test_streaming_source_registers_lease_without_command_or_mountpoint_conflict(self):
        device = models.Device(serial='live', status='online', ntrip_connected=True,
                               service_config={'server1_enabled': True, 'mountpoint1': 'SinQuyen2',
                                               'server2_enabled': True, 'mountpoint2': 'SinQuyen1',
                                               'active_mountpoint': 'SinQuyen2'})
        db = AsyncMock()
        with patch.object(control, 'device_session_scope') as scope, \
             patch.object(control.crud, 'get_device_by_serial', AsyncMock(return_value=device)), \
             patch.object(control, '_count_active_mountpoint_sessions', AsyncMock(return_value=0)), \
             patch.object(control, '_count_active_station_sessions', AsyncMock(return_value=1)), \
             patch.object(control, '_upsert_rtcm_session', AsyncMock(return_value='lease')) as lease, \
             patch.object(control, '_set_station_stream', AsyncMock()) as send:
            scope.return_value.__aenter__.return_value = db
            result = await control._ntrip_mqtt_start('live', 'SinQuyen1', 'rover', source_streaming=True)
        self.assertEqual(result['wake_status'], 'joined-existing')
        lease.assert_awaited_once()
        send.assert_not_awaited()

    async def test_wake_refreshes_stale_owner_before_offline_gate(self):
        old = models.Device(serial='old', status='offline', service_config={'mountpoint1': 'SinQuyen2', 'server1_enabled': False})
        live = models.Device(serial='live', status='online', service_config={'mountpoint1': 'SinQuyen2', 'server1_enabled': True})
        with patch.object(control, '_check_rover_blocked', AsyncMock(return_value=None)), \
             patch.object(control, 'device_session_scope'), \
             patch.object(control, '_resolve_station_serial_by_mountpoint', AsyncMock(side_effect=['old', 'live'])) as resolve, \
             patch.object(control.crud, 'get_device_by_serial', AsyncMock(side_effect=[old, live])), \
             patch.object(control, '_ntrip_mqtt_start', AsyncMock(return_value={'wake_status': 'joined-existing', 'connected': True})) as start:
            response = await control._do_ntrip_wake('SinQuyen2', 'rover', 90)
        self.assertIn('WAKE_STATUS: joined-existing', response.body.decode())
        self.assertEqual(start.await_args.kwargs['serial'], 'live')
        self.assertTrue(resolve.await_args.kwargs['force_refresh'])

    async def test_registered_relay_input_is_passive_even_when_relay_is_offline(self):
        entry = ('RELAY_ATG_DT', {'server1_enabled': True, 'mountpoint1': 'ATG_DT',
                                'relay_source': {'mountpoint': 'ATGDT', 'host': 'caster.test'}}, {})
        db = AsyncMock()
        db.execute.return_value = rows([entry])
        with patch.object(control, '_check_rover_blocked', AsyncMock(return_value=None)), \
             patch.object(control, 'device_session_scope') as scope, \
             patch.object(control, '_ntrip_mqtt_start', AsyncMock()) as start, \
             patch.object(control, '_set_station_stream', AsyncMock()) as send:
            scope.return_value.__aenter__.return_value = db
            response = await control._do_ntrip_wake('ATGDT', 'atg', 90, 'caster.test')
            self.assertIn('CONTROL_MODE: passive', response.body.decode())
            self.assertIn('WAKE_STATUS: ok', response.body.decode())
            response = await control._do_ntrip_stop('ATGDT', 'atg', requested_address='caster.test')
            self.assertIn('CONTROL_MODE: passive', response.body.decode())
        start.assert_not_awaited()
        send.assert_not_awaited()

    async def test_unknown_mp_is_not_silently_accepted(self):
        db = AsyncMock()
        db.execute.return_value = rows([])
        with patch.object(control, '_check_rover_blocked', AsyncMock(return_value=None)), \
             patch.object(control, 'device_session_scope') as scope:
            scope.return_value.__aenter__.return_value = db
            response = await control._do_ntrip_wake('UNKNOWN', 'rover', 90)
        self.assertIn('WAKE_STATUS: error', response.body.decode())

    async def test_relay_input_does_not_override_managed_output_owner(self):
        for entries in (
            [('RELAY_A', {'relay_source': {'mountpoint': 'ATGDT'}}, {}),
             ('station', {'mountpoint1': 'ATGDT', 'server1_enabled': True}, {})],
            [('A', {'mountpoint1': 'ATGDT', 'server1_enabled': True}, {}),
             ('RELAY_Z', {'relay_source': {'mountpoint': 'ATGDT'}}, {})],
        ):
            db = AsyncMock()
            db.execute.return_value = rows(entries)
            serial = await control._resolve_station_serial_by_mountpoint(db, 'ATGDT', force_refresh=True)
            self.assertIn(serial, ('station', 'A'))

    async def test_disabled_output_is_still_rejected_after_refresh(self):
        device = models.Device(serial='station', status='online',
                               service_config={'mountpoint1': 'OTHER', 'server1_enabled': True,
                                               'mountpoint2': 'SinQuyen2', 'server2_enabled': False})
        with patch.object(control, '_check_rover_blocked', AsyncMock(return_value=None)), \
             patch.object(control, 'device_session_scope'), \
             patch.object(control, '_resolve_station_serial_by_mountpoint', AsyncMock(return_value='station')), \
             patch.object(control.crud, 'get_device_by_serial', AsyncMock(return_value=device)), \
             patch.object(control, '_set_station_stream', AsyncMock()) as send:
            response = await control._do_ntrip_wake('SinQuyen2', 'rover', 90)
        self.assertIn('WAKE_STATUS: error', response.body.decode())
        self.assertIn('not enabled', response.body.decode())
        send.assert_not_awaited()

    async def test_esp_decoder_wake_and_stop_do_not_gate_or_control_source(self):
        device = models.Device(serial='esp_TEST', status='offline',
                               service_config={'mountpoint1': 'esp_mp', 'server1_enabled': True})
        with patch.object(control, '_check_rover_blocked', AsyncMock(return_value=None)), \
             patch.object(control, 'device_session_scope'), \
             patch.object(control, '_resolve_station_serial_by_mountpoint', AsyncMock(return_value=device.serial)), \
             patch.object(control.crud, 'get_device_by_serial', AsyncMock(return_value=device)), \
             patch.object(control, '_ntrip_mqtt_start', AsyncMock()) as start, \
             patch.object(control, '_set_station_stream', AsyncMock()) as send:
            response = await control._do_ntrip_wake('esp_mp', 'ESP_MP', 90)
            self.assertIn('WAKE_STATUS: ok', response.body.decode())
            self.assertIn('CONTROL_MODE: passive', response.body.decode())
            response = await control._do_ntrip_stop('esp_mp', 'esp_mp')
            self.assertIn('CONTROL_MODE: passive', response.body.decode())
            # Ordinary Rover clients still follow the physical station's offline gate.
            response = await control._do_ntrip_wake('esp_mp', 'field_rover', 90)
            self.assertIn('WAKE_STATUS: offline', response.body.decode())
        start.assert_not_awaited()
        send.assert_not_awaited()

    async def test_relay_source_wake_still_checks_blocklist(self):
        with patch.object(control, '_check_rover_blocked', AsyncMock(return_value='blocked')), \
             patch.object(control, 'device_session_scope') as scope:
            response = await control._do_ntrip_wake('ATGDT', 'atg', 90)
        self.assertIn('WAKE_STATUS: blocked', response.body.decode())
        scope.assert_not_called()

    async def test_stream_server_id_requires_valid_id_or_resolves_current_station_config(self):
        self.assertEqual(await control._resolve_stream_server_id('station', 2, 'BASE', None, True), 2)
        self.assertIsNone(await control._resolve_stream_server_id('station', 0, 'BASE', None, False))

        device = models.Device(
            serial='station',
            service_config={'server1_enabled': True, 'mountpoint1': 'BASE'},
        )
        db = AsyncMock()
        with patch.object(control, 'device_session_scope') as scope, \
             patch.object(control.crud, 'get_device_by_serial', AsyncMock(return_value=device)):
            scope.return_value.__aenter__.return_value = db
            self.assertEqual(
                await control._resolve_stream_server_id('station', 'invalid', 'BASE', None, True),
                1,
            )

        with patch.object(control, 'device_session_scope', side_effect=RuntimeError('database unavailable')):
            self.assertIsNone(await control._resolve_stream_server_id('station', None, 'BASE', None, True))

    async def test_station_caster_host_handles_dict_json_invalid_json_and_fallback(self):
        config = {'server1_enabled': True, 'mountpoint1': 'BASE', 'serverhost1': ' caster.example '}
        self.assertEqual(control._resolve_station_caster_host(
            models.Device(service_config=config), 'BASE', 'fallback.example'), 'caster.example')
        self.assertEqual(control._resolve_station_caster_host(
            models.Device(service_config=__import__('json').dumps(config)), 'BASE', None), 'caster.example')
        self.assertEqual(control._resolve_station_caster_host(
            models.Device(service_config='not-json'), 'BASE', 'fallback.example'), 'fallback.example')
        self.assertEqual(control._resolve_station_caster_host(
            models.Device(service_config=[]), 'BASE', 'fallback.example'), 'fallback.example')

    async def test_force_stop_deletes_only_sessions_for_requested_caster(self):
        db = AsyncMock()
        db.execute.side_effect = [
            rows([('match', ' caster.example:2101 '), ('other', 'different.example'), ('empty', None)]),
            MagicMock(),
        ]
        with patch.object(control, '_set_station_stream', AsyncMock()) as set_stream:
            await control._force_stop_station_stream(db, 'station', 'Caster.Example')
        self.assertEqual(db.execute.await_count, 2)
        db.commit.assert_awaited_once()
        set_stream.assert_awaited_once_with('station', active=False, requested_address='Caster.Example')

        db = AsyncMock()
        with patch.object(control, '_set_station_stream', AsyncMock()) as set_stream:
            await control._force_stop_station_stream(db, 'station', None)
        db.execute.assert_awaited_once()
        db.commit.assert_awaited_once()
        set_stream.assert_awaited_once_with('station', active=False, requested_address=None)

    async def test_reaper_collects_expired_and_orphaned_streams(self):
        db = AsyncMock()
        expired = [('station', 2, 'base')]

        @asynccontextmanager
        async def session_scope():
            yield db

        async def mark_expired(_db, _pairs, _now, candidates):
            candidates.add(('station', 2, 'base'))

        async def mark_orphaned(_db, _now, candidates):
            candidates.add(('other-station', 1, 'backup'))

        with patch.object(control, 'rtcm_session_lock', asyncio.Lock()), \
             patch.object(control, 'device_session_scope', session_scope), \
             patch.object(control, '_expired_session_pairs', AsyncMock(return_value=expired)), \
             patch.object(control, '_mark_expired_streams_for_reaping', side_effect=mark_expired) as expired_mark, \
             patch.object(control, '_mark_orphaned_streams_for_reaping', side_effect=mark_orphaned) as orphaned_mark:
            candidates = await control._collect_reaper_candidates(100)

        self.assertEqual(candidates, {('station', 2, 'base'), ('other-station', 1, 'backup')})
        db.execute.assert_awaited_once()
        db.commit.assert_awaited_once()
        expired_mark.assert_awaited_once()
        orphaned_mark.assert_awaited_once()

    async def test_reaper_skips_delete_when_no_expired_sessions_exist(self):
        db = AsyncMock()

        @asynccontextmanager
        async def session_scope():
            yield db

        with patch.object(control, 'rtcm_session_lock', asyncio.Lock()), \
             patch.object(control, 'device_session_scope', session_scope), \
             patch.object(control, '_expired_session_pairs', AsyncMock(return_value=[])), \
             patch.object(control, '_mark_expired_streams_for_reaping', AsyncMock()) as expired_mark, \
             patch.object(control, '_mark_orphaned_streams_for_reaping', AsyncMock()) as orphaned_mark:
            candidates = await control._collect_reaper_candidates(100)

        self.assertEqual(candidates, set())
        db.execute.assert_not_awaited()
        db.commit.assert_not_awaited()
        expired_mark.assert_not_awaited()
        orphaned_mark.assert_awaited_once()
