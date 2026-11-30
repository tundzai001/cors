import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from app.map_routes import _public_map_item
from app.operations_routes import _ops_events_query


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
        self.assertEqual(result['mountpoint'], 'MOUNT-1')
        self.assertIsNone(result['ntrip_status']['password'])
        self.assertIsNone(result['ntrip_status']['server1']['pwd'])
        self.assertNotIn('service-secret', repr(result))
        self.assertNotIn('caster-secret', repr(result))
        self.assertNotIn('stream-secret', repr(result))
        self.assertNotIn('status-secret', repr(result))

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

    async def test_empty_visible_scope_without_actor_returns_no_events(self):
        db = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(
            scalars=lambda: SimpleNamespace(all=lambda: [])
        )))

        await _ops_events_query(db, allowed_serials=set())

        sql = str(db.execute.await_args.args[0].compile(compile_kwargs={'literal_binds': True}))
        self.assertIn('WHERE false', sql)


if __name__ == '__main__':
    unittest.main()
