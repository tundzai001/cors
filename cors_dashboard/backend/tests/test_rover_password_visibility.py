from contextlib import asynccontextmanager
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from app import auth, caster_routes, models, rover_accounts_routes, schemas
from app.routers import devices


class RoverPasswordVisibilityTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.rover = models.RoverAccount(
            id=1, username='rover', password='secret', base_serial='BASE',
            mountpoints='MP', created_at=1, is_active=True,
            max_connections=1, show_position=True, rtcm_cycle_enabled=False,
            rtcm_disconnect_interval_seconds=300, rtcm_disconnect_duration_seconds=10,
            is_shared_with_managers=False, auto_save_sessions=True,
            auto_save_fixed_points=False,
        )
        self.viewer = SimpleNamespace(role=auth.Role.VIEWER)
        self.admin = SimpleNamespace(role=auth.Role.ADMIN)

    async def test_database_rover_lists_hide_password_for_viewer(self):
        self.assertEqual(devices._rover_response_list([self.rover], self.viewer)[0]['password'], '')
        self.assertEqual(devices._rover_response_list([self.rover], self.admin)[0]['password'], 'secret')
        db = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(
            scalars=lambda: SimpleNamespace(all=lambda: []))))
        with patch.object(auth, 'has_permission', return_value=True), \
             patch.object(rover_accounts_routes.crud, 'get_visible_rovers_for_user', AsyncMock(return_value=[self.rover])):
            result = await rover_accounts_routes.get_all_rovers_global(object(), db, self.viewer)
        self.assertEqual(result[0]['password'], '')
        self.assertEqual(self.rover.password, 'secret')

    async def test_caster_user_list_hides_password_for_viewer(self):
        db = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(all=lambda: [])))
        @asynccontextmanager
        async def session():
            yield db
        user = {'username': 'rover', 'password': 'secret', 'server': 'example', 'mountpoints': []}
        with patch.object(caster_routes, '_collect_caster_users', AsyncMock(return_value=[user])), \
             patch.object(caster_routes, '_visible_caster_users', AsyncMock(side_effect=lambda users, *args: users)), \
             patch.object(caster_routes, '_caster_user_lookup_maps', AsyncMock(return_value=({}, {}))), \
             patch.object(caster_routes, '_active_caster_sessions', AsyncMock(return_value={})), \
             patch.object(caster_routes, 'device_session_scope', session):
            viewer_result = await caster_routes.get_caster_users(object(), object(), self.viewer)
            admin_result = await caster_routes.get_caster_users(object(), object(), self.admin)
        self.assertEqual(viewer_result.items[0].password, '')
        self.assertEqual(admin_result.items[0].password, 'secret')
        self.assertEqual(user['password'], 'secret')

    def test_mutation_response_redacts_without_changing_stored_password(self):
        response = schemas.rover_result_for_user(self.rover, self.viewer)
        self.assertEqual(response['password'], '')
        self.assertEqual(self.rover.password, 'secret')
        self.assertIs(schemas.rover_result_for_user(self.rover, self.admin), self.rover)

    async def test_viewer_update_without_password_keeps_caster_password(self):
        request = schemas.RoverUpdate(show_position=False)
        with patch.object(devices.crud, 'get_rover_by_id', AsyncMock(return_value=self.rover)), \
             patch.object(devices.crud, 'check_rover_management_permission', AsyncMock(return_value=True)), \
             patch.object(devices, '_validate_rover_update_scope', AsyncMock()), \
             patch.object(devices, '_sync_rover_casters', AsyncMock(return_value=['caster'])) as sync, \
             patch.object(devices.crud, 'update_rover_account', AsyncMock(return_value=self.rover)) as update:
            result = await devices.update_rover(1, request, object(), object(), self.viewer)
        self.assertEqual(result['password'], '')
        self.assertEqual(sync.await_args.args[-1]['password'], 'secret')
        self.assertEqual(update.await_args.args[-1]['password'], 'secret')
        self.assertEqual(self.rover.password, 'secret')
