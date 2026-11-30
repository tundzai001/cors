import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from app.operations_routes import _ops_events_query


class OperationsEventScopeTests(unittest.IsolatedAsyncioTestCase):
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
