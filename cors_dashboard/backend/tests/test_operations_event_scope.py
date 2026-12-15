import asyncio
import unittest
from unittest.mock import patch
from types import SimpleNamespace
from unittest.mock import AsyncMock
from fastapi import Response

from app import main
from app.map_routes import _public_map_item, get_public_map_stations
from app.operations_routes import _build_ops_alerts, _ops_events_query, get_ops_events


class OperationsEventScopeTests(unittest.IsolatedAsyncioTestCase):
    def test_public_map_never_returns_service_config_or_password_values(self):
        device = SimpleNamespace(
            serial='BASE-1', name='Station', status='online', timestamp=100,
            offline_since=None, base_config={'lat': 21.0, 'lon': 105.0, 'alt': 12},
            base_coords=None,
            service_config={
                'active_mountpoint': 'MOUNT-1', 'password': 'service-secret',
                'server1_pass': 'caster-secret', 'mountpoint1': 'MOUNT-1',
            },
            ntrip_status={'password': 'stream-secret', 'server1': {'bps': 12, 'pwd': 'status-secret'}},
            is_provisioned=True, ntrip_connected=True, bps=0,
        )

        result = _public_map_item(device)

        self.assertNotIn('service_config', result)
        self.assertIs(result['is_mobile'], False)
        self.assertEqual(result['mountpoint'], 'MOUNT-1')
        self.assertIsNone(result['ntrip_status']['password'])
        self.assertIsNone(result['ntrip_status']['server1']['pwd'])
        self.assertNotIn('service-secret', repr(result))
        self.assertNotIn('caster-secret', repr(result))
        self.assertNotIn('stream-secret', repr(result))
        self.assertNotIn('status-secret', repr(result))

        for serial, mountpoint in (('ESP_TEST', 'BASE'), ('MONITOR_71234', 'BASE'), ('LTE_TEST', '71234')):
            with self.subTest(serial=serial):
                device.serial = serial
                device.service_config = {'mountpoint1': mountpoint}
                self.assertIs(_public_map_item(device)['is_mobile'], True)

    async def test_public_map_returns_station_type_without_caster_config(self):
        items = [
            {'serial': 'FIXED', 'is_mobile': False, 'mountpoint': 'BASE'},
            {'serial': 'MOBILE', 'is_mobile': True, 'service_config': {'password': 'fixture'}},
        ]
        with patch("app.map_routes._get_map_station_items", AsyncMock(return_value=items)):
            result = await get_public_map_stations(Response(), object())
        self.assertEqual(result, [
            {'serial': 'FIXED', 'is_mobile': False}, {'serial': 'MOBILE', 'is_mobile': True},
        ])

    async def test_global_caster_alerts_are_admin_only(self):
        auth_db, devices_db = object(), object()
        with patch("app.operations_routes._admin_caster_alerts", AsyncMock(return_value=[{"id": "global"}])) as caster_alerts, \
             patch("app.operations_routes._admin_rover_block_alerts", AsyncMock(return_value=[])), \
             patch("app.operations_routes._ops_alert_states", AsyncMock(return_value={})), \
             patch("app.operations_routes.time.time", return_value=100):
            for role in ("viewer", "coordinator"):
                alerts = await _build_ops_alerts(auth_db, devices_db, SimpleNamespace(role=role), [], [])
                self.assertEqual(alerts, [])
            caster_alerts.assert_not_awaited()
            alerts = await _build_ops_alerts(auth_db, devices_db, SimpleNamespace(role="admin"), [], [])
        self.assertEqual([alert["id"] for alert in alerts], ["global"])
        caster_alerts.assert_awaited_once_with(100)

    async def test_requested_serial_stays_inside_visible_scope(self):
        db = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(
            scalars=lambda: SimpleNamespace(all=lambda: [])
        )))

        await _ops_events_query(
            db, device_serial='OTHER', allowed_serials={'VISIBLE'}, actor_user_id=7
        )

        sql = str(db.execute.await_args.args[0].compile(compile_kwargs={'literal_binds': True}))
        self.assertIn("upper(activity_logs.device_serial) IN ('VISIBLE')", sql)
        self.assertIn("activity_logs.device_serial = 'OTHER'", sql)
        self.assertIn('activity_logs.user_id = 7', sql)
        self.assertIn('activity_logs.device_serial IS NULL', sql)

    async def test_active_rtcm_sessions_are_filtered_before_client_ids_are_read(self):
        db = SimpleNamespace(
            execute=AsyncMock(side_effect=[
                SimpleNamespace(),
                SimpleNamespace(all=lambda: [("OWN",), ("OTHER",)]),
            ]),
            commit=AsyncMock(),
        )
        auth_db = object()
        user = SimpleNamespace(role="viewer")
        with (patch.object(main, "rtcm_session_lock", asyncio.Lock()),
              patch.object(main, "_rtcm_visible_serials", AsyncMock(return_value={"OWN"})) as visible,
              patch.object(main, "_count_active_station_sessions", AsyncMock(return_value=2)),
              patch.object(main, "_fetch_active_station_client_ids", AsyncMock(return_value=["client-1"])) as clients):
            result = await main.get_active_rtcm_stations(db, auth_db, user)
        self.assertEqual([item.serial for item in result], ["OWN"])
        self.assertEqual(result[0].client_ids, ["client-1"])
        visible.assert_awaited_once_with(auth_db, db, user)
        clients.assert_awaited_once_with(db, "OWN", unittest.mock.ANY)

    async def test_empty_visible_scope_without_actor_returns_no_events(self):
        db = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(
            scalars=lambda: SimpleNamespace(all=lambda: [])
        )))

        await _ops_events_query(db, allowed_serials=set())

        sql = str(db.execute.await_args.args[0].compile(compile_kwargs={'literal_binds': True}))
        self.assertIn('WHERE false', sql)

    async def test_events_route_passes_coordinator_station_and_actor_scope(self):
        db, auth_db = object(), object()
        user = SimpleNamespace(role="coordinator", id=17)
        visible_device = SimpleNamespace(serial="OWNED-1")
        with patch("app.operations_routes._ops_visible_devices", AsyncMock(return_value=[visible_device])) as visible, \
             patch("app.operations_routes._ops_events_query", AsyncMock(return_value=[])) as query:
            result = await get_ops_events(
                limit=25, severity="warning", device_serial="OTHER", q="probe",
                db=db, auth_db=auth_db, current_user=user,
            )

        self.assertEqual(result, {"items": []})
        visible.assert_awaited_once_with(db, auth_db, user)
        query.assert_awaited_once_with(
            db, limit=25, severity="warning", device_serial="OTHER", q="probe",
            allowed_serials={"OWNED-1"}, actor_user_id=17,
        )

    async def test_events_route_leaves_scope_unrestricted_only_for_admin(self):
        db, auth_db = object(), object()
        user = SimpleNamespace(role="admin", id=1)
        with patch("app.operations_routes._ops_visible_devices", AsyncMock(return_value=[])) as visible, \
             patch("app.operations_routes._ops_events_query", AsyncMock(return_value=[])) as query:
            await get_ops_events(
                limit=50, severity=None, device_serial=None, q=None,
                db=db, auth_db=auth_db, current_user=user,
            )

        visible.assert_awaited_once_with(db, auth_db, user)
        query.assert_awaited_once_with(
            db, limit=50, severity=None, device_serial=None, q=None,
            allowed_serials=None, actor_user_id=None,
        )


if __name__ == '__main__':
    unittest.main()
