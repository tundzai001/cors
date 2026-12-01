import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException

from app import crud
from app.routers.devices import _validate_rover_update_scope


class CoordinatorRoverScopeTests(unittest.IsolatedAsyncioTestCase):
    def test_shared_rover_requires_all_stations_and_mountpoints_in_scope(self):
        rover = SimpleNamespace(base_serial='OWN,OTHER', mountpoints='OWN.MP;OTHER.MP')
        self.assertFalse(crud._rover_matches_station_scope(rover, {'OWN'}, {'own.mp'}))
        self.assertFalse(crud._rover_matches_station_scope(rover, {'OWN', 'OTHER'}, {'own.mp'}))
        self.assertFalse(crud._rover_matches_station_scope(rover, {'OWN'}, {'own.mp', 'other.mp'}))
        self.assertTrue(crud._rover_matches_station_scope(rover, {'OWN', 'OTHER'}, {'own.mp', 'other.mp'}))

    async def test_mountpoint_update_cannot_use_existing_out_of_scope_serial(self):
        coordinator = SimpleNamespace(role='coordinator')
        rover = SimpleNamespace(base_serial='OTHER')
        request = SimpleNamespace(auto_save_sessions=None, auto_save_fixed_points=None,
                                  selected_serials=None, mountpoints='OTHER.MP')
        with patch.object(crud, 'get_rover_manageable_base_serials', AsyncMock(return_value={'OWN'})), \
             patch.object(crud, 'rover_mountpoints_within_scope', AsyncMock()) as validate_mountpoints:
            with self.assertRaises(HTTPException) as error:
                await _validate_rover_update_scope(rover, request, object(), object(), coordinator)
        self.assertEqual(error.exception.status_code, 403)
        validate_mountpoints.assert_not_awaited()

    async def test_mountpoint_update_accepts_existing_in_scope_serial(self):
        coordinator = SimpleNamespace(role='coordinator')
        rover = SimpleNamespace(base_serial='own')
        request = SimpleNamespace(auto_save_sessions=None, auto_save_fixed_points=None,
                                  selected_serials=None, mountpoints='OWN.MP')
        with patch.object(crud, 'get_rover_manageable_base_serials', AsyncMock(return_value={'OWN'})), \
             patch.object(crud, 'rover_mountpoints_within_scope', AsyncMock(return_value=True)) as validate_mountpoints:
            await _validate_rover_update_scope(rover, request, object(), object(), coordinator)
        self.assertEqual(validate_mountpoints.await_args.args[2:], (['own'], 'OWN.MP'))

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
