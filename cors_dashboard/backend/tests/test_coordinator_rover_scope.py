import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from app import crud


class CoordinatorRoverScopeTests(unittest.IsolatedAsyncioTestCase):
    async def test_shared_rover_outside_owned_station_scope_cannot_be_managed(self):
        coordinator = SimpleNamespace(
            id=7, role='coordinator', can_view_rovers=True, can_create_rovers=True,
            extra_mountpoints=None,
        )
        shared_rover = SimpleNamespace(
            created_by_user_id=8, is_shared_with_managers=True,
            base_serial='VIEW-ONLY', mountpoints='VIEW.MP',
        )
        result = SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: []))
        devices_db = SimpleNamespace(execute=AsyncMock(return_value=result))

        allowed = await crud.check_rover_management_permission(
            shared_rover, coordinator, devices_db, object()
        )

        self.assertFalse(allowed)
        sql = str(devices_db.execute.await_args.args[0].compile(compile_kwargs={'literal_binds': True}))
        self.assertIn('devices.user_id = 7', sql)


if __name__ == '__main__':
    unittest.main()
