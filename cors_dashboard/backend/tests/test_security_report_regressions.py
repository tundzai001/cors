import unittest
import json
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import HTTPException
from fastapi.exceptions import RequestValidationError
from httpx import ASGITransport, AsyncClient

from app.command_builder import build_base_survey_in_command
from app.database import settings
from app.license_manager import generate_device_token, is_device_token
from app.mqtt import _decode_status_payload
from app import auth, device_command_routes, lifecycle
from app.routers import devices
from app import caster_routes, crud, main, models, schemas, station_runtime
from app.zalo_bot_service import ZaloBotService
from app.schemas import redact_config_secrets, strip_status_config_secrets
from app.security import AdvancedRateLimiter


class SecurityReportRegressionTests(unittest.TestCase):
    def test_coordinator_device_list_redacts_owning_device_credentials(self):
        device = SimpleNamespace(serial="OWNED-BASE")
        config = {"serverhost1": "caster.test", "username1": "source", "password1": "synthetic-secret"}
        serialized = {"base_config": {}, "service_config": config, "system_info": {}}
        user = SimpleNamespace(role="coordinator")
        with patch.object(crud, "is_blocked_device_serial", return_value=False), \
             patch.object(devices, "_with_runtime_sync_flags", side_effect=lambda items: items), \
             patch.object(schemas.Device, "from_orm", return_value=SimpleNamespace(model_dump=lambda: serialized)):
            result = devices._device_response_list([device], user)

        self.assertIsNone(result[0]["service_config"]["password1"])
        self.assertNotIn("synthetic-secret", repr(result))


    def test_forwarded_client_ip_requires_trusted_proxy_chain(self):
        limiter = AdvancedRateLimiter(max_attempts=10, window_minutes=1, block_duration_minutes=1, permanent_block_threshold=3)
        def request(peer, forwarded):
            return SimpleNamespace(client=SimpleNamespace(host=peer), headers={'X-Forwarded-For': forwarded})
        with patch.dict('os.environ', {'TRUSTED_PROXY_IPS': '10.0.0.0/8'}):
            self.assertEqual(limiter._get_client_ip(request('192.0.2.1', '198.51.100.9')), '192.0.2.1')
            self.assertEqual(limiter._get_client_ip(request('10.0.0.2', '198.51.100.9, 192.0.2.1, 10.0.0.3')), '192.0.2.1')
            self.assertEqual(limiter._get_client_ip(request('10.0.0.2', 'invalid, 198.51.100.9')), '198.51.100.9')

    def test_unicore_survey_duration_rejects_command_injection(self):
        with self.assertRaises(ValueError):
            build_base_survey_in_command("Unicorecomm", "60\r\nunlogall", 1.0)

    def test_new_device_credentials_are_distinct(self):
        tokens = {generate_device_token() for _ in range(100)}
        self.assertEqual(len(tokens), 100)
        self.assertTrue(all(is_device_token(token) for token in tokens))

    def test_zalo_diagnostics_redacts_password_aliases(self):
        for alias in ("pass", "passwd", "mk", "pass1", "password2", "mqtt_pass1", "s2_mk"):
            with self.subTest(alias=alias):
                result = ZaloBotService._safe_debug_value({"nested": {alias: "synthetic-secret"}})
                self.assertEqual(result["nested"][alias], "<redacted>")

    def test_zalo_commands_redact_space_and_equals_forms(self):
        for command in ("/configset station pass synthetic-secret", "/roverupdate rover mk=synthetic-secret",
                        "/configset station pass1 synthetic-secret", "/configset station mqtt_pass1=synthetic-secret"):
            with self.subTest(command=command):
                self.assertNotIn("synthetic-secret", ZaloBotService._redact_command_secret(command))

    def test_zalo_numeric_password_fields_are_redacted(self):
        for command in (
            "/configset station 7=secret-one 15 secret-two 23=secret-three 4=2101",
            "/roverupdate rover 1=secret-one 4=2",
            "sửa rover rover 1 secret-one 4=2",
            "7=secret-one",
            "/configset station 7=\"secret four\" 4=2101",
        ):
            with self.subTest(command=command):
                redacted = ZaloBotService._redact_command_secret(command)
                self.assertNotIn("secret-one", redacted)
                self.assertNotIn("secret-two", redacted)
                self.assertNotIn("secret-three", redacted)
                self.assertNotIn("secret four", redacted)
                if "4=" in command:
                    self.assertIn("4=", redacted)
                debug = ZaloBotService._safe_debug_value({"edited_message": {"text": command}})
                self.assertNotIn("secret-one", str(debug))

    def test_numbered_credential_aliases_are_redacted(self):
        config = {"pass1": "secret", "pwd2": "secret", "mk3": "secret", "username1": "user", "bypass1": True}
        visible = redact_config_secrets(config)
        for key in ("pass1", "pwd2", "mk3", "username1"):
            self.assertIsNone(visible[key])
        self.assertTrue(visible["bypass1"])
        telemetry = strip_status_config_secrets(config)
        for key in ("pass1", "pwd2", "mk3"):
            self.assertNotIn(key, telemetry)
        self.assertTrue(telemetry["bypass1"])

    def test_mqtt_status_rejects_serial_mismatch_and_fills_missing_serial(self):
        topic = "pi/devices/LP_001122334455/status"
        self.assertIsNone(_decode_status_payload(
            topic,
            "LP_001122334455",
            json.dumps({"serial": "LP_FFEEDDCCBBAA", "status": "online"}).encode(),
        ))

        decoded = _decode_status_payload(
            topic,
            "LP_001122334455",
            json.dumps({"status": "online"}).encode(),
        )
        self.assertEqual(decoded["serial"], "LP_001122334455")


class ZaloAdminAuthorizationTests(unittest.IsolatedAsyncioTestCase):
    def test_selected_zalo_scope_keeps_only_owned_stations_and_rovers(self):
        devices = [
            SimpleNamespace(serial="OWN", service_config={"mountpoint1": "OWN.MP"}),
            SimpleNamespace(serial="OTHER", service_config={"mountpoint1": "OTHER.MP"}),
        ]
        rovers = [
            SimpleNamespace(username="owned-by-base", base_serial="OWN", mountpoints="OUTSIDE"),
            SimpleNamespace(username="owned-by-mountpoint", base_serial="OTHER", mountpoints="OUTSIDE, OWN.MP"),
            SimpleNamespace(username="outside", base_serial="OTHER", mountpoints="OTHER.MP"),
        ]

        visible_devices, visible_rovers = lifecycle._zalo_visible_scope(
            None,
            {"station_scope_mode": "selected", "allowed_bases": ["OWN"]},
            devices,
            rovers,
        )

        self.assertEqual([item.serial for item in visible_devices], ["OWN"])
        self.assertEqual([item.username for item in visible_rovers], ["owned-by-base", "owned-by-mountpoint"])

    def test_zalo_scope_none_and_linked_actor_scope(self):
        devices = [SimpleNamespace(serial="OWN", service_config={"mountpoint1": "OWN.MP"})]
        rovers = [SimpleNamespace(username="own", base_serial="OWN", mountpoints="OWN.MP")]

        self.assertEqual(
            lifecycle._zalo_visible_scope(None, {"station_scope_mode": "none"}, devices, rovers),
            ([], []),
        )
        self.assertEqual(
            lifecycle._zalo_visible_scope(
                SimpleNamespace(id=7),
                {"station_scope_mode": "selected", "allowed_bases": []},
                devices,
                rovers,
            ),
            (devices, rovers),
        )

    def test_zalo_action_rechecks_permission_and_write_switch(self):
        read_payload = {"permissions": [auth.Permission.VIEW_DEVICES]}
        with patch.object(lifecycle.settings, "ZALO_ENABLE_WRITE_ACTIONS", False):
            required, granted = lifecycle._zalo_validate_action_permissions("stations", read_payload)
            self.assertEqual(required, auth.Permission.VIEW_DEVICES)
            self.assertEqual(granted, {auth.Permission.VIEW_DEVICES})
            with self.assertRaises(PermissionError):
                lifecycle._zalo_validate_action_permissions(
                    "station_delete", {"permissions": [auth.Permission.DELETE_DEVICE]}
                )

        with patch.object(lifecycle.settings, "ZALO_ENABLE_WRITE_ACTIONS", True):
            with self.assertRaises(PermissionError):
                lifecycle._zalo_validate_action_permissions("station_delete", {"permissions": []})
            self.assertEqual(
                lifecycle._zalo_validate_action_permissions(
                    "station_delete", {"permissions": [auth.Permission.DELETE_DEVICE]}
                )[0],
                auth.Permission.DELETE_DEVICE,
            )

    async def test_zalo_admin_context_uses_fresh_user_permissions_and_bot_rover_grant(self):
        actor = SimpleNamespace(id=7, role=auth.Role.COORDINATOR, is_active=True)
        visible_devices = [SimpleNamespace(serial="OWN")]
        visible_rovers = [SimpleNamespace(username="ROVER-1")]
        auth_db = SimpleNamespace(get=AsyncMock(return_value=actor))

        with patch.object(
            lifecycle.auth,
            "get_user_permissions",
            return_value={auth.Permission.VIEW_DEVICES, auth.Permission.MANAGE_CASTER},
        ), patch.object(
            lifecycle,
            "_ops_visible_devices",
            AsyncMock(return_value=visible_devices),
        ), patch.object(
            lifecycle,
            "_ops_visible_rovers",
            AsyncMock(return_value=visible_rovers),
        ):
            context = await lifecycle._zalo_admin_context(
                auth_db,
                object(),
                SimpleNamespace(role=auth.Role.ADMIN),
                {"actor_user_id": 7},
                auth.Permission.VIEW_DEVICES,
                {auth.Permission.VIEW_DEVICES},
            )

        self.assertEqual(context.visible_devices, visible_devices)
        self.assertEqual(context.visible_rovers, [])
        self.assertFalse(context.can_view_rovers)

    async def test_zalo_admin_context_rejects_inactive_or_revoked_actor_before_queries(self):
        service_admin = SimpleNamespace(role=auth.Role.ADMIN)
        with patch.object(lifecycle, "_ops_visible_devices", AsyncMock()) as visible_devices:
            with self.assertRaises(PermissionError):
                await lifecycle._zalo_admin_context(
                    SimpleNamespace(get=AsyncMock(return_value=SimpleNamespace(is_active=False))),
                    object(),
                    service_admin,
                    {"actor_user_id": 7},
                    auth.Permission.VIEW_DEVICES,
                    {auth.Permission.VIEW_DEVICES},
                )
            visible_devices.assert_not_awaited()

        auth_db = SimpleNamespace(
            get=AsyncMock(return_value=SimpleNamespace(is_active=True, role=auth.Role.VIEWER))
        )
        with patch.object(lifecycle.auth, "get_user_permissions", return_value=set()), \
             patch.object(lifecycle, "_ops_visible_devices", AsyncMock()) as visible_devices:
            with self.assertRaises(PermissionError):
                await lifecycle._zalo_admin_context(
                    auth_db,
                    object(),
                    service_admin,
                    {"actor_user_id": 7},
                    auth.Permission.VIEW_DEVICES,
                    {auth.Permission.VIEW_DEVICES},
                )
            visible_devices.assert_not_awaited()

    def test_zalo_smart_search_does_not_guess_tied_targets_or_expose_rovers(self):
        first = SimpleNamespace(serial="BASE-1")
        second = SimpleNamespace(serial="BASE-2")
        self.assertIsNone(
            lifecycle._zalo_smart_search_winner([(first, 10), (second, 10)], [])
        )
        message = lifecycle._zalo_smart_search_fallback("unknown", [], [], False)["message"]
        self.assertIn("trạm", message)
        self.assertNotIn("rover", message)


class DeviceListScopeRegressionTests(unittest.IsolatedAsyncioTestCase):
    async def test_unfiltered_device_list_uses_current_user(self):
        coordinator = SimpleNamespace(id=7, username='coord', role=auth.Role.COORDINATOR)
        with patch.object(crud, 'get_user_by_id', AsyncMock()) as get_user:
            self.assertEqual(
                await devices._resolve_device_user_scope(None, object(), coordinator),
                (7, auth.Role.COORDINATOR),
            )
        get_user.assert_not_awaited()

    async def test_coordinator_can_filter_only_a_child_user(self):
        coordinator = SimpleNamespace(id=7, username='coord', role=auth.Role.COORDINATOR)
        child = SimpleNamespace(parent_id=7, role=auth.Role.VIEWER)
        with patch.object(crud, 'get_user_by_id', AsyncMock(return_value=child)) as get_user:
            self.assertEqual(
                await devices._resolve_device_user_scope(8, object(), coordinator),
                (8, auth.Role.VIEWER),
            )
        get_user.assert_awaited_once()

    async def test_coordinator_cannot_filter_an_unrelated_user(self):
        coordinator = SimpleNamespace(id=7, username='coord', role=auth.Role.COORDINATOR)
        unrelated = SimpleNamespace(id=8, parent_id=99, role=auth.Role.VIEWER)
        with patch.object(crud, 'get_user_by_id', AsyncMock(return_value=unrelated)):
            with self.assertRaises(HTTPException) as error:
                await devices._resolve_device_user_scope(8, object(), coordinator)
        self.assertEqual(error.exception.status_code, 403)

    async def test_admin_can_filter_a_user_regardless_of_parent_scope(self):
        admin = SimpleNamespace(id=1, username='admin', role=auth.Role.ADMIN)
        target = SimpleNamespace(id=8, parent_id=99, role=auth.Role.VIEWER)
        with patch.object(crud, 'get_user_by_id', AsyncMock(return_value=target)):
            self.assertEqual(
                await devices._resolve_device_user_scope(8, object(), admin),
                (8, auth.Role.VIEWER),
            )

    async def test_device_list_routes_coordinator_to_scoped_query(self):
        coordinator = SimpleNamespace(id=7, username='coord', role=auth.Role.COORDINATOR)
        db, auth_db = object(), object()
        expected = [{'serial': 'OWN'}]
        with patch.object(devices, '_resolve_device_user_scope', AsyncMock(return_value=(7, auth.Role.COORDINATOR))), \
             patch.object(devices, '_coordinator_device_list', AsyncMock(return_value=expected)) as scoped_list, \
             patch.object(devices, '_viewer_device_list', AsyncMock()) as viewer_list, \
             patch.object(crud, 'get_all_devices', AsyncMock()) as all_devices:
            result = await devices.get_initial_devices(
                user_id=7, db=db, auth_db=auth_db, current_user=coordinator,
            )
        self.assertEqual(result, expected)
        scoped_list.assert_awaited_once_with(7, db, auth_db, coordinator)
        viewer_list.assert_not_awaited()
        all_devices.assert_not_awaited()

    async def test_device_list_routes_viewers_and_admins_without_crossing_scopes(self):
        db, auth_db = object(), object()
        viewer = SimpleNamespace(id=8, username='viewer', role=auth.Role.VIEWER)
        expected = [{'serial': 'VISIBLE'}]
        with patch.object(devices, '_resolve_device_user_scope', AsyncMock(return_value=(8, auth.Role.VIEWER))), \
             patch.object(devices, '_viewer_device_list', AsyncMock(return_value=expected)) as scoped_list, \
             patch.object(crud, 'get_all_devices', AsyncMock()) as all_devices:
            result = await devices.get_initial_devices(user_id=8, db=db, auth_db=auth_db, current_user=viewer)
        self.assertEqual(result, expected)
        scoped_list.assert_awaited_once_with(8, db, auth_db, viewer)
        all_devices.assert_not_awaited()

        admin = SimpleNamespace(id=1, username='admin', role=auth.Role.ADMIN)
        all_devices_result = [SimpleNamespace(serial='S1')]
        with patch.object(devices, '_resolve_device_user_scope', AsyncMock(return_value=(1, auth.Role.ADMIN))), \
             patch.object(crud, 'get_all_devices', AsyncMock(return_value=all_devices_result)) as get_all, \
             patch.object(devices, '_device_response_list', return_value=[{'serial': 'S1'}]) as serialize:
            result = await devices.get_initial_devices(user_id=None, db=db, auth_db=auth_db, current_user=admin)
        self.assertEqual(result, [{'serial': 'S1'}])
        get_all.assert_awaited_once_with(db)
        serialize.assert_called_once_with(all_devices_result, admin)


class AutoCorsConfigSecurityTests(unittest.TestCase):
    def valid_config(self):
        return {
            "auto_cors": {
                "ip": "caster.internal",
                "port": 2101,
                "user": "base-user",
                "password": "preserved-secret",
                "mountpoint": "BASE.MP",
            }
        }

    def test_valid_config_preserves_credentials_and_adds_safe_projection_defaults(self):
        result = devices._normalize_auto_cors_config(self.valid_config())

        self.assertEqual(result["password"], "preserved-secret")
        self.assertEqual(result["port"], 2101)
        self.assertTrue(result["enable_itrf_vn2000_transform"])
        self.assertNotIn("l0_deg", result)

    def test_required_connection_fields_reject_missing_or_line_breaks(self):
        for field, value in (("ip", "caster.internal\r\nmalicious"), ("user", "user\nnext"),
                             ("password", "secret\rnext"), ("mountpoint", "BASE\nOTHER")):
            with self.subTest(field=field):
                payload = self.valid_config()
                payload["auto_cors"][field] = value
                with self.assertRaisesRegex(ValueError, "invalid line breaks"):
                    devices._normalize_auto_cors_config(payload)

        payload = self.valid_config()
        payload["auto_cors"].pop("password")
        with self.assertRaisesRegex(ValueError, "are required"):
            devices._normalize_auto_cors_config(payload)

    def test_port_projection_pair_and_boolean_are_validated(self):
        for port in (0, 65536, "not-a-port", True):
            with self.subTest(port=port):
                payload = self.valid_config()
                payload["auto_cors"]["port"] = port
                with self.assertRaises(ValueError):
                    devices._normalize_auto_cors_config(payload)

        payload = self.valid_config()
        payload["auto_cors"]["l0_deg"] = 106.0
        with self.assertRaisesRegex(ValueError, "requires both"):
            devices._normalize_auto_cors_config(payload)

        payload = self.valid_config()
        payload["auto_cors"]["enable_itrf_vn2000_transform"] = 1
        with self.assertRaisesRegex(ValueError, "must be a boolean"):
            devices._normalize_auto_cors_config(payload)

    def test_manual_projection_rejects_nonfinite_and_out_of_range_values(self):
        for key, value in (("l0_deg", float("inf")), ("l0_deg", 99.0),
                           ("k0", 1.01), ("resE", float("nan")), ("resN", True)):
            with self.subTest(key=key, value=value):
                payload = self.valid_config()
                payload["auto_cors"]["l0_deg"] = 106.0
                payload["auto_cors"]["k0"] = 0.9996
                payload["auto_cors"][key] = value
                with self.assertRaisesRegex(ValueError, f"Invalid {key}"):
                    devices._normalize_auto_cors_config(payload)


class ServiceConfigRouteAuthorizationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.device = SimpleNamespace(
            serial="OWN",
            name="Owned base",
            user_id=7,
            version=settings.APP_VERSION,
            server_config_lock=None,
            service_config={
                "server1_enabled": True,
                "serverhost1": "caster.internal",
                "port1": 2101,
                "mountpoint1": "OLD.MP",
                "password1": "stored-credential",
                "stream_on_demand": False,
                "server1_stream_on_demand": False,
            },
        )
        self.coordinator = SimpleNamespace(
            id=7, username="coordinator", role=auth.Role.COORDINATOR
        )
        self.db = SimpleNamespace(commit=AsyncMock(), refresh=AsyncMock(), rollback=AsyncMock())
        self.send_command = AsyncMock(return_value={"channel": "mqtt"})

    async def call_endpoint(self, changes, permissions):
        def has_permission(_user, permission):
            return permission in permissions

        with patch.object(
            device_command_routes.crud,
            "get_device_for_update",
            AsyncMock(return_value=self.device),
        ), patch.object(
            device_command_routes.auth, "has_permission", side_effect=has_permission
        ), patch.object(
            device_command_routes.mqtt_handler, "invalidate_device_cache"
        ), patch.object(
            device_command_routes, "refresh_host_lock"
        ), patch.object(
            device_command_routes, "send_command_to_pi", self.send_command
        ), patch.object(
            device_command_routes.crud, "log_system_event", AsyncMock()
        ):
            return await device_command_routes.configure_service_endpoint(
                "OWN", schemas.ServiceConfig(**changes), self.db, self.coordinator
            )

    async def test_coordinator_cannot_change_station_mode_without_admin_permission(self):
        with self.assertRaises(HTTPException) as error:
            await self.call_endpoint(
                {"stream_on_demand": True}, {auth.Permission.EDIT_SERVICE_CONFIG}
            )

        self.assertEqual(error.exception.status_code, 403)
        self.db.commit.assert_not_awaited()
        self.send_command.assert_not_awaited()

    async def test_blank_password_keeps_stored_credential_and_sends_only_patch(self):
        result = await self.call_endpoint(
            {"mountpoint1": "NEW.MP", "password1": ""},
            {auth.Permission.EDIT_SERVICE_CONFIG},
        )

        self.assertEqual(result["service_config"]["password1"], "stored-credential")
        self.assertEqual(result["service_config"]["mountpoint1"], "NEW.MP")
        payload = self.send_command.await_args.args[1]["payload"]
        self.assertEqual(payload, {"mountpoint1": "NEW.MP"})
        self.assertNotIn("password1", payload)

    async def test_coordinator_cannot_edit_another_users_device(self):
        self.device.user_id = 8
        with self.assertRaises(HTTPException) as error:
            await self.call_endpoint(
                {"mountpoint1": "OUTSIDE.MP"}, {auth.Permission.EDIT_SERVICE_CONFIG}
            )

        self.assertEqual(error.exception.status_code, 403)
        self.db.commit.assert_not_awaited()
        self.send_command.assert_not_awaited()

    async def test_bulk_reset_requires_edit_permission_before_scope_lookup(self):
        request = schemas.DeviceBulkActionRequest(action="reset", serials=["OWN"])
        with patch.object(device_command_routes.auth, "has_permission", return_value=False), \
             patch.object(device_command_routes, "_ops_visible_devices", AsyncMock()) as visible:
            with self.assertRaises(HTTPException) as error:
                await device_command_routes.bulk_device_action(
                    request, object(), self.db, self.coordinator
                )

        self.assertEqual(error.exception.status_code, 403)
        visible.assert_not_awaited()
        self.db.commit.assert_not_awaited()

    async def test_bulk_reset_skips_station_owned_by_another_coordinator(self):
        self.device.user_id = 8
        request = schemas.DeviceBulkActionRequest(action="reset", serials=["OWN"])
        with patch.object(device_command_routes.auth, "has_permission", return_value=True), \
             patch.object(
                 device_command_routes, "_ops_visible_devices", AsyncMock(return_value=[self.device])
             ), patch.object(device_command_routes, "_run_bulk_device_action", AsyncMock()) as run_action, \
             patch.object(device_command_routes.crud, "log_system_event", AsyncMock()):
            result = await device_command_routes.bulk_device_action(
                request, object(), self.db, self.coordinator
            )

        self.assertEqual(result["results"], [{
            "serial": "OWN", "status": "skipped", "detail": "view only station"
        }])
        run_action.assert_not_awaited()
        self.db.commit.assert_not_awaited()

    async def test_coordinator_cannot_lock_stations_through_bulk_action(self):
        request = schemas.DeviceBulkActionRequest(action="lock", serials=["OWN"])
        with patch.object(device_command_routes.auth, "has_permission", return_value=True), \
             patch.object(device_command_routes, "_ops_visible_devices", AsyncMock()) as visible:
            with self.assertRaises(HTTPException) as error:
                await device_command_routes.bulk_device_action(
                    request, object(), self.db, self.coordinator
                )

        self.assertEqual(error.exception.status_code, 403)
        visible.assert_not_awaited()
        self.db.commit.assert_not_awaited()

    async def test_device_history_rejects_serial_outside_visible_scope_before_query(self):
        with patch.object(
            device_command_routes, "_ops_visible_devices", AsyncMock(return_value=[])
        ), patch.object(device_command_routes, "_ops_events_query", AsyncMock()) as events:
            with self.assertRaises(HTTPException) as error:
                await device_command_routes.get_device_history(
                    "OTHER", object(), self.db, self.coordinator
                )

        self.assertEqual(error.exception.status_code, 403)
        events.assert_not_awaited()

    async def test_coordinator_cannot_apply_another_users_config_template(self):
        foreign_template = {
            "id": "foreign", "created_by": "other-coordinator", "service_config": {}
        }
        with patch.object(
            device_command_routes.crud,
            "get_system_settings",
            AsyncMock(return_value={"device_config_templates": [foreign_template]}),
        ):
            with self.assertRaises(HTTPException) as error:
                await device_command_routes._get_owned_device_template(
                    object(), "foreign", self.coordinator
                )

        self.assertEqual(error.exception.status_code, 404)


class ValidationSecretTests(unittest.IsolatedAsyncioTestCase):
    async def test_failed_attempts_on_admin_username_still_hit_rate_limit(self):
        limiter = AdvancedRateLimiter(max_attempts=5, window_minutes=1,
                                      block_duration_minutes=1, permanent_block_threshold=10)
        ip = "192.0.2.19"
        with patch.object(limiter, "_apply_temporary_block", AsyncMock()) as block:
            for _ in range(4):
                await limiter._apply_attempt_policy(object(), ip, "admin", 1000, 0, False)
            with self.assertRaises(HTTPException) as error:
                await limiter._apply_attempt_policy(object(), ip, "admin", 1000, 0, False)

        self.assertEqual(error.exception.status_code, 429)
        block.assert_awaited_once()

    async def test_ui_websocket_rtcm_leases_are_scoped_to_authenticated_user(self):
        socket = SimpleNamespace(send_json=AsyncMock())
        start = {'action': 'start_rtcm', 'mountpoint': 'BASE', 'client_instance_id': 'phone'}
        stop = {'action': 'stop_rtcm', 'mountpoint': 'BASE', 'client_instance_id': 'phone'}
        response = SimpleNamespace(body=b'ok')
        with patch.object(station_runtime, '_ui_websocket_station_allowed', AsyncMock(return_value=True)), \
             patch.object(station_runtime, '_do_ntrip_wake', AsyncMock(return_value=response)) as wake, \
             patch.object(station_runtime, '_do_ntrip_stop', AsyncMock(return_value=response)) as end:
            await station_runtime._handle_ui_websocket_message(socket, {'user_id': 7, 'role': 'viewer'}, json.dumps(start))
            await station_runtime._handle_ui_websocket_message(socket, {'user_id': 70, 'role': 'viewer'}, json.dumps(stop))
        self.assertEqual(wake.await_args.args[1], 'ws-user-7-phone')
        self.assertEqual(end.await_args.args[1], 'ws-user-70-phone')

    async def test_ui_websocket_denies_outside_scope_and_nonadmin_force(self):
        socket = SimpleNamespace(send_json=AsyncMock())
        context = {'user_id': 7, 'role': 'viewer', 'allowed_serials': {'OWN'}}
        user = SimpleNamespace(id=7, role='viewer', is_active=True)
        with patch.object(station_runtime, 'auth_session_scope'), \
             patch.object(station_runtime, 'device_session_scope') as scope, \
             patch.object(station_runtime.crud, 'get_user_by_id', AsyncMock(return_value=user)), \
             patch.object(station_runtime.crud, 'get_viewer_visible_base_serials', AsyncMock(return_value={'OWN'})), \
             patch.object(station_runtime, '_resolve_station_serial_by_mountpoint', AsyncMock(return_value='OTHER')), \
             patch.object(station_runtime, '_do_ntrip_wake', AsyncMock()) as wake:
            scope.return_value.__aenter__.return_value = object()
            await station_runtime._handle_ui_websocket_message(socket, context, json.dumps({'action': 'start_rtcm', 'mountpoint': 'OUTSIDE'}))
        wake.assert_not_awaited()
        with patch.object(station_runtime, '_ui_websocket_station_allowed', AsyncMock(return_value=True)), \
             patch.object(station_runtime, '_do_ntrip_stop', AsyncMock()) as stop:
            await station_runtime._handle_ui_websocket_message(socket, context, json.dumps({'action': 'stop_rtcm', 'mountpoint': 'OWN', 'force': True}))
        stop.assert_not_awaited()

    async def test_ui_websocket_rechecks_revoked_user_and_role(self):
        socket = SimpleNamespace(send_json=AsyncMock())
        context = {'user_id': 7, 'role': 'admin', 'allowed_serials': None}
        with patch.object(station_runtime, 'auth_session_scope'), \
             patch.object(station_runtime.crud, 'get_user_by_id', AsyncMock(return_value=SimpleNamespace(is_active=False))):
            self.assertFalse(await station_runtime._ui_websocket_station_allowed(socket, context, 'OWN'))
        user = SimpleNamespace(id=7, role='viewer', is_active=True)
        with patch.object(station_runtime, 'auth_session_scope'), \
             patch.object(station_runtime, 'device_session_scope'), \
             patch.object(station_runtime.crud, 'get_user_by_id', AsyncMock(return_value=user)), \
             patch.object(station_runtime.crud, 'get_viewer_visible_base_serials', AsyncMock(return_value=set())), \
             patch.object(station_runtime, '_resolve_station_serial_by_mountpoint', AsyncMock(return_value='OWN')):
            self.assertFalse(await station_runtime._ui_websocket_station_allowed(socket, context, 'OWN'))
        self.assertEqual(context['role'], 'viewer')

    async def test_ui_websocket_allows_current_station_scope(self):
        socket = SimpleNamespace(send_json=AsyncMock())
        context = {'user_id': 7, 'role': 'viewer'}
        user = SimpleNamespace(id=7, role='viewer', is_active=True)
        with patch.object(station_runtime, 'auth_session_scope'), \
             patch.object(station_runtime, 'device_session_scope'), \
             patch.object(station_runtime.crud, 'get_user_by_id', AsyncMock(return_value=user)), \
             patch.object(station_runtime.crud, 'get_viewer_visible_base_serials', AsyncMock(return_value={'OWN'})), \
             patch.object(station_runtime, '_resolve_station_serial_by_mountpoint', AsyncMock(return_value='own')):
            self.assertTrue(await station_runtime._ui_websocket_station_allowed(socket, context, 'OWN.MP'))
        socket.send_json.assert_not_awaited()

    async def test_rtcm_ntrip_start_wrapper_delegates_to_scoped_activation(self):
        user = SimpleNamespace(id=7, role="viewer")
        request = schemas.RTCMNtripStartRequest(
            serial="OWN", client_instance_id="phone", ttl_seconds=45, mountpoint="BASE"
        )
        expected = {"status": "active"}
        with patch.object(main, "activate_rtcm_station", AsyncMock(return_value=expected)) as activate:
            result = await main.ntrip_start_forward(request, object(), object(), user)
        self.assertIs(result, expected)
        activate.assert_awaited_once()
        args = activate.await_args.kwargs
        self.assertEqual(args["serial"], "OWN")
        self.assertEqual(args["current_user"], user)
        self.assertEqual(args["req"].client_instance_id, "phone")
        self.assertEqual(args["req"].ttl_seconds, 45)
        self.assertEqual(args["req"].mountpoint, "BASE")

    async def test_rtcm_activation_rejects_station_outside_scope_before_mutation(self):
        user = SimpleNamespace(id=7, role='viewer')
        db = SimpleNamespace(execute=AsyncMock(), commit=AsyncMock())
        with patch.object(main.crud, 'get_device_by_serial', AsyncMock(return_value=object())), \
             patch.object(main, '_rtcm_visible_serials', AsyncMock(return_value={'OWN'})), \
             patch.object(main, '_set_station_stream', AsyncMock()) as set_stream:
            with self.assertRaises(HTTPException) as error:
                await main.activate_rtcm_station('OTHER', schemas.RTCMStationActivateRequest(), db, object(), user)
        self.assertEqual(error.exception.status_code, 403)
        db.execute.assert_not_awaited()
        set_stream.assert_not_awaited()

    async def test_rtcm_session_user_prefix_cannot_match_another_user(self):
        user = SimpleNamespace(id=7)
        for client_id in ('user:70', 'user:70:phone', 'user:7other'):
            with self.subTest(client_id=client_id):
                session = SimpleNamespace(client_id=client_id, expires_at=9999999999, serial='OTHER')
                db = SimpleNamespace(get=AsyncMock(return_value=session), execute=AsyncMock(), commit=AsyncMock())
                with self.assertRaises(HTTPException) as heartbeat_error:
                    await main.heartbeat_rtcm_session('session', schemas.RTCMSessionHeartbeatRequest(), db, object(), user)
                self.assertEqual(heartbeat_error.exception.status_code, 403)
                with self.assertRaises(HTTPException) as release_error:
                    await main.release_rtcm_session('session', db, user)
                self.assertEqual(release_error.exception.status_code, 403)
                db.execute.assert_not_awaited()
                db.commit.assert_not_awaited()

    async def test_ntrip_stop_only_deactivates_mountpoint_of_released_session(self):
        user = SimpleNamespace(id=7)
        request = schemas.RTCMNtripStopRequest(serial='STATION', client_instance_id='phone')
        for rows, should_stop in (([], False), ([('session', 'OTHER')], False), ([('session', 'ACTIVE')], True)):
            with self.subTest(rows=rows):
                result = MagicMock()
                result.all.return_value = rows
                db = SimpleNamespace(execute=AsyncMock(return_value=result), commit=AsyncMock())
                with patch.object(main, '_count_active_station_sessions', AsyncMock(return_value=0)), \
                     patch.object(main, '_count_active_mountpoint_sessions', AsyncMock(return_value=0)), \
                     patch.object(main.crud, 'get_device_by_serial', AsyncMock(return_value=object())), \
                     patch.object(main, '_extract_active_mountpoint', return_value='ACTIVE'), \
                     patch.object(main, '_set_station_stream', AsyncMock()) as stop:
                    await main.ntrip_stop_forward(request, db, user)
                self.assertEqual(stop.await_count, int(should_stop))

    async def test_device_status_cannot_override_managed_license_bypass(self):
        serial = 'LP_001122334455'
        forged = {'auth_license_bypass': True, 'auth_license_bypass_by': 'attacker',
                  'auth_license_bypass_at': 123, 'cpu': {'usage_percent': 80}}
        record = crud._build_batch_device_record({'serial': serial, 'system_info': forged.copy()})
        self.assertEqual(record['system_info'], {'cpu': {'usage_percent': 80}})
        device = models.Device(serial=serial, status='online', timestamp=1, is_synced=True,
                               is_locked=False, is_provisioned=True, detected_chip_type='UNKNOWN',
                               base_config={}, service_config={}, ntrip_status={},
                               system_info={'auth_license_bypass': False, 'auth_license_bypass_by': 'admin'})
        db = SimpleNamespace(execute=AsyncMock(), commit=AsyncMock(), refresh=AsyncMock())
        with patch.object(crud, 'get_device_for_update', AsyncMock(return_value=device)):
            await crud.update_or_create_device(db, {'serial': serial, 'status': 'online', 'system_info': forged})
        saved = db.execute.await_args.args[0].compile().params['system_info']
        self.assertFalse(saved['auth_license_bypass'])
        self.assertEqual(saved['auth_license_bypass_by'], 'admin')
        self.assertNotIn('auth_license_bypass_at', saved)

    def test_ntrip_control_alias_routes_keep_control_token_dependency(self):
        protected = {
            ("GET", "/api/ntrip/wake-listen"), ("GET", "/api/ntrip/wake-station"),
            ("POST", "/api/ntrip/wake-station"), ("GET", "/api/ntrip/stop-listen"),
            ("GET", "/api/ntrip/stop-station"), ("POST", "/api/ntrip/stop-station"),
        }
        routes = {
            (method, route.path): route
            for route in main.app.routes
            if hasattr(route, "dependant") and hasattr(route, "methods")
            for method in route.methods
        }
        for key in protected:
            with self.subTest(route=key):
                self.assertIn(key, routes)
                dependencies = {dependency.call for dependency in routes[key].dependant.dependencies}
                self.assertIn(main._require_ntrip_control_token, dependencies)

    async def test_stop_force_routes_reject_missing_control_token_before_dispatch(self):
        requests = (
            ("GET", "/api/ntrip/stop-listen?mountpoint=BASE&force=true", None),
            ("GET", "/api/ntrip/stop-station?mountpoint=BASE&force=true", None),
            ("POST", "/api/ntrip/stop-station", {"mountpoint": "BASE", "force": True}),
        )
        with patch.object(main.settings, "NTRIP_CONTROL_TOKEN", "test-control-token-" + "x" * 32), \
             patch.object(main, "_do_ntrip_stop", AsyncMock()) as stop:
            async with AsyncClient(transport=ASGITransport(app=main.app), base_url="http://test") as client:
                for method, path, payload in requests:
                    with self.subTest(method=method, path=path):
                        response = await client.request(method, path, json=payload)
                        self.assertEqual(response.status_code, 401)

        stop.assert_not_awaited()

    async def test_security_page_middleware_blocks_framing(self):
        from starlette.responses import Response

        request = SimpleNamespace(
            state=SimpleNamespace(), url=SimpleNamespace(path="/security"), method="GET"
        )
        response = await main.RequestIDMiddleware(object()).dispatch(request, AsyncMock(return_value=Response()))
        self.assertEqual(response.headers["x-frame-options"], "SAMEORIGIN")
        self.assertEqual(response.headers["content-security-policy"], "frame-ancestors 'self'")
        self.assertEqual(response.headers["x-content-type-options"], "nosniff")

    async def test_user_management_coordinator_cannot_read_admin_settings_or_logs(self):
        coordinator = SimpleNamespace(role="coordinator", username="coord", can_create_users=True)
        db = object()
        with patch.object(main.crud, "get_system_settings", AsyncMock()) as read_settings:
            for endpoint, args in (
                (main.get_system_settings, (db, coordinator)),
                (main.update_system_settings, ({"security": {}}, db, coordinator)),
            ):
                with self.subTest(endpoint=endpoint.__name__), self.assertRaises(HTTPException) as error:
                    await endpoint(*args)
                self.assertEqual(error.exception.status_code, 403)
        read_settings.assert_not_awaited()

        with self.assertRaises(HTTPException) as error:
            await main.get_server_logs(100, None, db, coordinator)
        self.assertEqual(error.exception.status_code, 403)

    async def test_coordinator_cannot_block_or_unblock_caster_user_missing_from_database(self):
        coordinator = SimpleNamespace(role="coordinator", username="coord")
        with patch.object(caster_routes.crud, "get_rover_by_username", AsyncMock(return_value=None)), \
             patch.object(caster_routes, "_create_caster_blocklist_entries", AsyncMock()) as create_blocks, \
             patch.object(caster_routes, "_block_caster_user_on_hosts", AsyncMock()) as block_hosts:
            with self.assertRaises(HTTPException) as block_error:
                await caster_routes.block_caster_user(
                    schemas.BlockRoverRequest(username="unknown"), object(), object(), coordinator
                )
        self.assertEqual(block_error.exception.status_code, 404)
        create_blocks.assert_not_awaited()
        block_hosts.assert_not_awaited()

        with patch.object(caster_routes.crud, "get_rover_by_username", AsyncMock(return_value=None)), \
             patch.object(caster_routes, "_delete_rover_block_entries", AsyncMock()) as delete_blocks:
            with self.assertRaises(HTTPException) as unblock_error:
                await caster_routes.unblock_caster_user(
                    schemas.UnblockRoverRequest(username="unknown"), object(), object(), coordinator
                )
        self.assertEqual(unblock_error.exception.status_code, 404)
        delete_blocks.assert_not_awaited()

    async def test_device_config_templates_are_scoped_by_role_and_creator(self):
        templates = [
            {"id": "admin", "created_by": "admin", "service_config": {"password": "admin-secret"}},
            {"id": "own", "created_by": "coordinator", "service_config": {"password": "own-secret"}},
            {"id": "other", "created_by": "another", "service_config": {"password": "other-secret"}},
        ]
        settings = {"device_config_templates": templates}
        with patch.object(device_command_routes.crud, "get_system_settings", AsyncMock(return_value=settings)):
            admin = await device_command_routes.get_device_config_templates(
                object(), SimpleNamespace(role="admin", username="admin")
            )
            coordinator = await device_command_routes.get_device_config_templates(
                object(), SimpleNamespace(role="coordinator", username="coordinator")
            )
            viewer = await device_command_routes.get_device_config_templates(
                object(), SimpleNamespace(role="viewer", username="viewer")
            )
        self.assertEqual([item["id"] for item in admin["items"]], ["admin", "own", "other"])
        self.assertEqual([item["id"] for item in coordinator["items"]], ["own"])
        self.assertEqual(viewer["items"], [])

    async def test_coordinator_cannot_self_grant_rover_or_station_capabilities(self):
        from app.routers.users import _validate_user_update_permissions

        coordinator = SimpleNamespace(id=7, role='coordinator', can_view_mobile_bases=False)
        for update in (
            {'can_create_rovers': True},
            {'extra_mountpoints': ['BASE']},
            {'allowed_bases': ['BASE']},
        ):
            with self.subTest(update=update), self.assertRaises(HTTPException) as error:
                await _validate_user_update_permissions(coordinator, coordinator, update, object())
            self.assertEqual(error.exception.status_code, 403)

    async def test_redis_rate_limit_uses_single_atomic_operation(self):
        from app.redis_client import RedisClient
        redis = AsyncMock()
        redis.eval.side_effect = range(1, 12)
        client = RedisClient()
        client._redis = redis
        results = await asyncio.gather(*(client.check_rate_limit('test-ip', 10, 60) for _ in range(11)))
        self.assertEqual(sum(results), 10)
        self.assertEqual(redis.eval.await_count, 11)
        redis.get.assert_not_awaited()
        redis.pipeline.assert_not_called()

    async def test_validation_error_does_not_log_or_echo_submitted_secrets(self):
        from app.main import validation_exception_handler
        secret = 'synthetic-secret'
        error = RequestValidationError([{
            'type': 'value_error', 'loc': ('body', 'password'),
            'msg': f'Invalid {secret}', 'input': secret,
        }], body={'password': secret})
        request = AsyncMock()
        with patch('app.main.logging.warning') as warning:
            response = await validation_exception_handler(request, error)
        self.assertEqual(response.status_code, 422)
        self.assertNotIn(secret, response.body.decode())
        self.assertNotIn(secret, str(warning.call_args))
        self.assertEqual(json.loads(response.body)['detail'][0]['loc'], ['body', 'password'])
        request.body.assert_not_awaited()


class ChipConfigurationHelperTests(unittest.IsolatedAsyncioTestCase):
    async def test_chip_config_requires_existing_device_and_coordinator_ownership(self):
        coordinator = SimpleNamespace(id=7, role=auth.Role.COORDINATOR)
        with patch.object(device_command_routes.crud, "get_device_by_serial", AsyncMock(return_value=None)):
            with self.assertRaises(HTTPException) as error:
                await device_command_routes._get_configure_chip_device(None, "MISSING", coordinator)
        self.assertEqual(error.exception.status_code, 404)

        device = SimpleNamespace(user_id=8)
        with patch.object(device_command_routes.crud, "get_device_by_serial", AsyncMock(return_value=device)):
            with self.assertRaises(HTTPException) as error:
                await device_command_routes._get_configure_chip_device(None, "OTHER", coordinator)
        self.assertEqual(error.exception.status_code, 403)

        device.user_id = coordinator.id
        with patch.object(device_command_routes.crud, "get_device_by_serial", AsyncMock(return_value=device)):
            self.assertIs(
                await device_command_routes._get_configure_chip_device(None, "OWN", coordinator),
                device,
            )

    async def test_receiver_profile_wait_is_limited_to_ublox_base_setup(self):
        device = SimpleNamespace(system_info={"model": "fallback"})
        with patch.object(
            device_command_routes.command_builder, "wait_for_ublox_profile", AsyncMock()
        ) as wait:
            self.assertIsNone(await device_command_routes._wait_for_chip_receiver_profile(
                "OWN", device, "Unicorecomm", "BASE", "FIXED_LLA"
            ))
            wait.assert_not_awaited()

        with patch.object(device_command_routes.mqtt_handler, "device_telemetry_cache", {
            "OWN": {"system_info": {"model": "live"}}
        }), patch.object(
            device_command_routes.command_builder,
            "wait_for_ublox_profile",
            AsyncMock(return_value="profile"),
        ) as wait:
            self.assertEqual(await device_command_routes._wait_for_chip_receiver_profile(
                "OWN", device, "Ublox", "BASE", "AUTO_CORS"
            ), "profile")
        self.assertEqual(wait.await_args.args[2], {"model": "live"})

        with patch.object(
            device_command_routes.command_builder,
            "wait_for_ublox_profile",
            AsyncMock(side_effect=ValueError("profile unavailable")),
        ):
            with self.assertRaises(HTTPException) as error:
                await device_command_routes._wait_for_chip_receiver_profile(
                    "OWN", device, "Ublox", "BASE", "SURVEY_IN"
                )
        self.assertEqual(error.exception.status_code, 409)

    def test_auto_cors_requires_review_support_and_normalizes_payload(self):
        payload = {"params": {"base_setup_method": "AUTO_CORS"}}
        device = SimpleNamespace(system_info={})
        self.assertIsNone(device_command_routes._prepare_auto_cors_config(
            payload, device, "BASE", "FIXED_LLA"
        ))

        with self.assertRaises(HTTPException) as error:
            device_command_routes._prepare_auto_cors_config(payload, device, "BASE", "AUTO_CORS")
        self.assertEqual(error.exception.status_code, 409)

        device.system_info = {"auto_base_review_supported": True}
        with patch.object(devices, "_normalize_auto_cors_config", return_value={"normalized": True}):
            self.assertEqual(device_command_routes._prepare_auto_cors_config(
                payload, device, "BASE", "AUTO_CORS"
            ), {"normalized": True})
        with patch.object(devices, "_normalize_auto_cors_config", side_effect=ValueError("invalid")):
            with self.assertRaises(HTTPException) as error:
                device_command_routes._prepare_auto_cors_config(payload, device, "BASE", "AUTO_CORS")
        self.assertEqual(error.exception.status_code, 400)

    async def test_prepare_chip_setup_preserves_saved_gnss_options(self):
        device = SimpleNamespace(base_config={"gnss_options": {"GPS": True}})
        request = SimpleNamespace(payload={
            "sensor_type": "Ublox", "mode": "BASE", "params": {"base_setup_method": "FIXED_LLA"}
        })
        with patch.object(device_command_routes, "_wait_for_chip_receiver_profile", AsyncMock(return_value="profile")), \
             patch.object(device_command_routes, "_prepare_auto_cors_config", return_value=None):
            setup = await device_command_routes._prepare_chip_setup("OWN", device, request)
        self.assertEqual(setup["gnss_options"], {"GPS": True})
        self.assertEqual(request.payload["params"]["gnss_options"], {"GPS": True})
        self.assertEqual(setup["receiver_profile"], "profile")

        for payload in ({"mode": "BASE"}, {"sensor_type": "Ublox"}):
            with self.subTest(payload=payload), self.assertRaises(HTTPException) as error:
                await device_command_routes._prepare_chip_setup(
                    "OWN", device, SimpleNamespace(payload=payload)
                )
            self.assertEqual(error.exception.status_code, 400)

    def test_merge_chip_config_preserves_options_and_ignores_coordinates_in_fallback(self):
        existing = {"gnss_options": {"GPS": True}}
        device = SimpleNamespace(base_config={"saved": 1, **existing})
        with patch.object(device_command_routes.crud, "normalize_base_config", return_value={"mode": "BASE"}):
            normalized = device_command_routes._merge_chip_base_config(
                device, {"mode": "BASE"}, None, existing
            )
        self.assertEqual(normalized, {"mode": "BASE", "gnss_options": {"GPS": True}})

        with patch.object(device_command_routes.crud, "normalize_base_config", return_value=None):
            merged = device_command_routes._merge_chip_base_config(
                device, {"coords": {"lat": 1}, "accuracy": 5}, None, existing
            )
        self.assertEqual(merged, {"saved": 1, "gnss_options": {"GPS": True}, "accuracy": 5})

        device.base_config = None
        with patch.object(device_command_routes.crud, "normalize_base_config", return_value=None):
            self.assertIsNone(device_command_routes._merge_chip_base_config(device, {}, None, {}))

    async def test_save_chip_config_commits_and_rolls_back_on_error(self):
        setup = {
            "sensor_type": "Ublox", "params": {"base": True}, "method": "FIXED_LLA",
            "gnss_options": None, "existing_base_config": {},
        }
        device = SimpleNamespace(base_config=None, detected_chip_type=None, is_synced=True)
        db = SimpleNamespace(commit=AsyncMock(), refresh=AsyncMock(), rollback=AsyncMock())
        with patch.object(device_command_routes.crud, "normalize_base_config", return_value={"base": True}), \
             patch.object(device_command_routes.mqtt_handler, "invalidate_device_cache") as invalidate, \
             patch.object(device_command_routes.ui_manager, "broadcast", AsyncMock()) as broadcast, \
             patch.object(device_command_routes.schemas.Device, "from_orm", return_value=SimpleNamespace(
                 model_dump=lambda: {"serial": "OWN"}
             )):
            await device_command_routes._save_chip_base_config(db, "OWN", device, setup)
        self.assertEqual(device.detected_chip_type, "Ublox")
        self.assertEqual(device.base_config, {"base": True})
        self.assertFalse(device.is_synced)
        db.commit.assert_awaited_once()
        db.refresh.assert_awaited_once_with(device)
        invalidate.assert_called_once_with("OWN")
        broadcast.assert_awaited_once()

        failing_db = SimpleNamespace(
            commit=AsyncMock(side_effect=RuntimeError("database unavailable")),
            refresh=AsyncMock(), rollback=AsyncMock(),
        )
        with self.assertRaises(HTTPException) as error:
            await device_command_routes._save_chip_base_config(failing_db, "OWN", device, setup)
        self.assertEqual(error.exception.status_code, 500)
        failing_db.rollback.assert_awaited_once()


class CurrentChipConfigurationRouteTests(unittest.IsolatedAsyncioTestCase):
    async def test_chip_configuration_device_lookup_enforces_existence_and_coordinator_ownership(self):
        coordinator = SimpleNamespace(role=auth.Role.COORDINATOR, id=7)
        device = SimpleNamespace(user_id=8)
        with patch.object(crud, 'get_device_by_serial', AsyncMock(return_value=None)):
            with self.assertRaises(HTTPException) as error:
                await devices._get_chip_config_device(object(), 'S1', coordinator)
        self.assertEqual(error.exception.status_code, 404)

        with patch.object(crud, 'get_device_by_serial', AsyncMock(return_value=device)):
            with self.assertRaises(HTTPException) as error:
                await devices._get_chip_config_device(object(), 'S1', coordinator)
            self.assertEqual(error.exception.status_code, 403)
            device.user_id = coordinator.id
            self.assertIs(await devices._get_chip_config_device(object(), 'S1', coordinator), device)

    async def test_chip_receiver_profile_is_limited_to_supported_base_setup_and_maps_conflicts(self):
        device = SimpleNamespace(system_info={'profile': 'device'})
        live_cache = {'S1': {'system_info': {'profile': 'live'}}}
        config = {'sensor_type': 'Ublox', 'mode': 'BASE', 'method': 'FIXED_LLA'}
        with patch.object(devices.mqtt_handler, 'device_telemetry_cache', live_cache), \
             patch.object(devices.command_builder, 'wait_for_ublox_profile', AsyncMock(return_value='profile')) as wait:
            self.assertIsNone(await devices._load_chip_receiver_profile(
                'S1', device, {**config, 'mode': 'ROVER'}
            ))
            self.assertEqual(await devices._load_chip_receiver_profile('S1', device, config), 'profile')
            wait.assert_awaited_once_with(live_cache, 'S1', {'profile': 'live'})

            live_cache.clear()
            await devices._load_chip_receiver_profile('S1', device, config)
            self.assertEqual(wait.await_args.args[2], {'profile': 'device'})

        with patch.object(devices.mqtt_handler, 'device_telemetry_cache', {}), \
             patch.object(devices.command_builder, 'wait_for_ublox_profile',
                          AsyncMock(side_effect=ValueError('receiver profile unavailable'))):
            with self.assertRaises(HTTPException) as error:
                await devices._load_chip_receiver_profile('S1', device, config)
        self.assertEqual(error.exception.status_code, 409)

    def test_chip_parameter_persistence_preserves_receiver_options_and_excludes_coordinates_from_partial_merge(self):
        device = SimpleNamespace(base_config={'existing': True})
        with patch.object(crud, 'normalize_base_config', return_value={'base_setup_method': 'FIXED_LLA'}):
            devices._apply_normalized_chip_params(
                device, {'coords': {'lat': 1}}, {'GPS': True}, {'gnss_options': {'Galileo': True}}
            )
        self.assertEqual(device.base_config, {
            'base_setup_method': 'FIXED_LLA', 'gnss_options': {'Galileo': True},
        })

        with patch.object(crud, 'normalize_base_config', return_value={'accuracy': 2}):
            devices._apply_normalized_chip_params(device, {}, {'GPS': True}, {})
        self.assertEqual(device.base_config, {'accuracy': 2, 'gnss_options': {'GPS': True}})

        device.base_config = None
        params = {'coords': {'lat': 1}, 'survey_in_duration': 60}
        with patch.object(crud, 'normalize_base_config', return_value={}):
            devices._apply_normalized_chip_params(device, params, {'GPS': True}, {})
        self.assertEqual(device.base_config, {
            'survey_in_duration': 60, 'gnss_options': {'GPS': True},
        })

        device.base_config = {'existing': True}
        with patch.object(crud, 'normalize_base_config', return_value={}):
            devices._apply_normalized_chip_params(device, {'coords': {'lat': 1}}, None,
                                                  {'gnss_options': {'GPS': True}})
        self.assertEqual(device.base_config, {'existing': True, 'gnss_options': {'GPS': True}})

        device.base_config = None
        with patch.object(crud, 'normalize_base_config', return_value={}):
            devices._apply_normalized_chip_params(device, {'coords': {'lat': 1}}, None, {})
        self.assertIsNone(device.base_config)

    def test_request_normalization_preserves_and_normalizes_receiver_options(self):
        saved = {'gnss_options': {'GPS': True}}
        device = SimpleNamespace(base_config=saved)
        payload = {'sensor_type': 'Ublox', 'mode': 'BASE', 'params': {'base_setup_method': 'FIXED_LLA'}}
        normalized = {'interference_detection_enabled': True, 'jamming_sensitivity_high': False}
        with patch.object(devices.command_builder, 'normalize_gnss_options', return_value=normalized):
            result = devices._normalize_chip_request(payload, device)
        self.assertEqual(result['gnss_options'], {**saved['gnss_options'], **normalized})
        self.assertEqual(result['params']['gnss_options'], result['gnss_options'])
        self.assertEqual(result['method'], 'FIXED_LLA')

        with self.assertRaises(HTTPException) as error:
            devices._normalize_chip_request({'mode': 'BASE'}, device)
        self.assertEqual(error.exception.status_code, 400)
        with patch.object(devices.command_builder, 'normalize_gnss_options', side_effect=ValueError('bad option')):
            with self.assertRaises(HTTPException) as error:
                devices._normalize_chip_request({
                    'sensor_type': 'Ublox', 'mode': 'BASE', 'params': {'gnss_options': {'bad': True}},
                }, device)
        self.assertEqual(error.exception.status_code, 400)

    def test_current_auto_cors_request_supports_manual_and_nearest_modes(self):
        payload = {'auto_cors': {'source_mode': 'manual'}}
        device = SimpleNamespace(system_info={'auto_base_review_supported': True})
        with patch.object(devices, '_normalize_auto_cors_config', return_value={'host': 'caster.test'}):
            self.assertEqual(devices._prepare_auto_cors(payload, 'BASE', 'AUTO_CORS', device, {}),
                             ({'host': 'caster.test'}, False, False, 'manual'))

        device.system_info['auto_base_nearest_supported'] = True
        params = {}
        selected = devices._prepare_auto_cors(
            {'auto_cors': {'source_mode': 'nearest'}}, 'BASE', 'AUTO_CORS', device, params
        )
        self.assertEqual(selected[1:], (True, True, 'nearest'))
        self.assertEqual(params['auto_cors_source_mode'], 'nearest')
        self.assertRegex(params['auto_base_request_id'], r'^[0-9a-f]{24}$')
        self.assertEqual(devices._prepare_auto_cors({}, 'ROVER', 'FIXED_LLA', device, {}),
                         (None, False, False, 'manual'))

        with self.assertRaises(HTTPException) as error:
            devices._prepare_auto_cors({'auto_cors': {'source_mode': 'nearest'}}, 'BASE', 'AUTO_CORS',
                                       SimpleNamespace(system_info={'auto_base_review_supported': True}), {})
        self.assertEqual(error.exception.status_code, 409)
        with self.assertRaises(HTTPException) as error:
            devices._prepare_auto_cors({'auto_cors': {'source_mode': 'unknown'}}, 'BASE', 'AUTO_CORS',
                                       device, {})
        self.assertEqual(error.exception.status_code, 400)

    def test_current_chip_builder_routes_fixed_survey_and_auto_setup(self):
        config = {
            'sensor_type': 'Ublox', 'mode': 'BASE', 'method': 'AUTO_CORS', 'gnss_options': None,
            'params': {'base_setup_method': 'AUTO_CORS', 'coords': {'lat': 1}},
        }
        pi_command, commands = devices._build_base_chip_command(config, None, {'review_only': True}, True, 'manual')
        self.assertEqual(pi_command['command'], 'TRIGGER_AUTO_BASE')
        self.assertEqual(pi_command['payload']['samples'], 60)
        self.assertEqual(pi_command['payload']['auto_base_config']['mode'], 'BASE')
        self.assertEqual(commands, [])

        request = SimpleNamespace(payload={'mode': 'BASE'})
        fixed = {**config, 'method': 'FIXED_LLA', 'params': {'coords': {'lat': 1, 'lon': 2, 'alt': 3}}}
        with patch.object(devices.command_builder, 'build_base_fixed_lla_command', return_value=[b'fixed']):
            command, raw = devices._build_chip_config_command(fixed, request, 'profile', None, False, 'manual')
        self.assertEqual(command['payload']['commands_b64'], ['Zml4ZWQ='])
        self.assertEqual(raw, [b'fixed'])

        survey = {**config, 'method': 'SURVEY_IN',
                  'params': {'survey_in_duration': 60, 'survey_in_accuracy': 1.5}}
        with patch.object(devices.command_builder, 'build_base_survey_in_command', return_value=[b'survey']):
            command, raw = devices._build_base_chip_command(survey, 'profile', None, False, 'manual')
        self.assertEqual(raw, [b'survey'])
        with self.assertRaises(ValueError):
            devices._build_base_chip_command({**config, 'method': 'SURVEY_IN', 'params': {}}, None, None, False, 'manual')
        with self.assertRaises(ValueError):
            devices._build_base_chip_command({**config, 'method': 'FIXED_LLA', 'params': {}}, None, None, False, 'manual')
        with self.assertRaises(ValueError):
            devices._build_chip_config_command({**config, 'mode': 'ROVER'}, request, None, None, False, 'manual')

    async def test_current_persist_chip_config_commits_nearest_and_rolls_back_failure(self):
        device = SimpleNamespace(base_config={'auto_base_started_boot_id': 'old'})
        config = {
            'params': {'coords': {'lat': 1}, 'accuracy': 3}, 'method': 'AUTO_CORS',
            'gnss_options': None, 'existing_base_config': {'auto_base_started_boot_id': 'old'},
            'sensor_type': 'Ublox',
        }
        db = SimpleNamespace(commit=AsyncMock(), refresh=AsyncMock(), rollback=AsyncMock())
        with patch.object(devices.mqtt_handler, 'invalidate_device_cache') as invalidate, \
             patch.object(devices.ui_manager, 'broadcast', AsyncMock()) as broadcast, \
             patch.object(devices.schemas.Device, 'from_orm', return_value=SimpleNamespace(
                 model_dump=lambda: {'serial': 'S1'}
             )):
            await devices._persist_chip_config(db, 'S1', device, config, 'nearest')
        self.assertEqual(device.detected_chip_type, 'Ublox')
        self.assertFalse(device.is_synced)
        self.assertEqual(device.base_config['auto_cors_source_mode'], 'nearest')
        self.assertNotIn('auto_base_started_boot_id', device.base_config)
        db.commit.assert_awaited_once()
        invalidate.assert_called_once_with('S1')
        broadcast.assert_awaited_once()

        failed = SimpleNamespace(commit=AsyncMock(side_effect=RuntimeError('db down')),
                                 refresh=AsyncMock(), rollback=AsyncMock())
        with self.assertRaises(HTTPException) as error:
            await devices._persist_chip_config(failed, 'S1', device, config, 'nearest')
        self.assertEqual(error.exception.status_code, 500)
        failed.rollback.assert_awaited_once()

    async def test_configure_chip_endpoint_runs_pipeline_and_maps_command_build_errors(self):
        request = SimpleNamespace(payload={'mode': 'BASE'})
        user = SimpleNamespace(username='operator', id=4)
        device = SimpleNamespace(name='Base')
        config = {'mode': 'BASE', 'method': 'FIXED_LLA', 'params': {}}
        command = {'command': 'EXECUTE_RAW_COMMANDS'}
        with patch.object(devices, '_get_chip_config_device', AsyncMock(return_value=device)), \
             patch.object(devices, '_normalize_chip_request', return_value=config) as normalize, \
             patch.object(devices, '_load_chip_receiver_profile', AsyncMock(return_value='profile')), \
             patch.object(devices, '_prepare_auto_cors', return_value=(None, False, False, 'manual')), \
             patch.object(devices, '_persist_chip_config', AsyncMock()) as persist, \
             patch.object(devices, '_build_chip_config_command', return_value=(command, [b'fixed'])), \
             patch.object(devices, '_send_chip_config', AsyncMock(return_value={'status': 'sent'})) as send:
            result = await devices.configure_chip_endpoint('S1', request, object(), user)

        self.assertEqual(result, {'status': 'sent'})
        normalize.assert_called_once_with(request.payload, device)
        persist.assert_awaited_once_with(unittest.mock.ANY, 'S1', device, config, 'manual')
        send.assert_awaited_once_with(unittest.mock.ANY, 'S1', device, user, command, [b'fixed'], False)

        with patch.object(devices, '_get_chip_config_device', AsyncMock(return_value=device)), \
             patch.object(devices, '_normalize_chip_request', return_value=config), \
             patch.object(devices, '_load_chip_receiver_profile', AsyncMock(return_value=None)), \
             patch.object(devices, '_prepare_auto_cors', return_value=(None, False, False, 'manual')), \
             patch.object(devices, '_persist_chip_config', AsyncMock()), \
             patch.object(devices, '_build_chip_config_command', side_effect=ValueError('invalid config')):
            with self.assertRaises(HTTPException) as error:
                await devices.configure_chip_endpoint('S1', request, object(), user)
        self.assertEqual(error.exception.status_code, 400)
        self.assertIn('invalid config', error.exception.detail)

    async def test_send_chip_config_reports_success_waiting_for_gga_and_transport_failures(self):
        db = object()
        device = SimpleNamespace(name='Base')
        user = SimpleNamespace(username='operator', id=4)
        with patch.object(devices, 'send_command_to_pi', AsyncMock(return_value={'channel': 'websocket'})), \
             patch.object(crud, 'log_system_event', AsyncMock()) as log_event:
            result = await devices._send_chip_config(db, 'S1', device, user, {'command': 'AUTO'}, [], True)
        self.assertEqual(result['channel'], 'websocket')
        self.assertEqual(result['auto_cors_selection'], 'awaiting_gga')
        self.assertEqual(result['commands_sent'], 1)
        log_event.assert_awaited_once()

        with patch.object(devices, 'send_command_to_pi', AsyncMock(return_value={'channel': 'mqtt'})), \
             patch.object(crud, 'log_system_event', AsyncMock()):
            result = await devices._send_chip_config(db, 'S1', device, user, None, [b'one', b'two'], False)
        self.assertEqual(result['commands_sent'], 2)
        self.assertNotIn('auto_cors_selection', result)

        with patch.object(devices, 'send_command_to_pi', AsyncMock(side_effect=HTTPException(404, 'offline'))):
            with self.assertRaises(HTTPException) as error:
                await devices._send_chip_config(db, 'S1', device, user, None, [], False)
        self.assertEqual(error.exception.status_code, 503)

        with patch.object(devices, 'send_command_to_pi', AsyncMock(side_effect=RuntimeError('transport'))):
            with self.assertRaises(HTTPException) as error:
                await devices._send_chip_config(db, 'S1', device, user, None, [], False)
        self.assertEqual(error.exception.status_code, 500)


class CurrentRoverCreationRouteTests(unittest.IsolatedAsyncioTestCase):
    async def test_rover_listing_filters_results_to_each_role_visible_scope(self):
        db, devices_db = object(), object()
        rovers = [SimpleNamespace(id=1), SimpleNamespace(id=2)]
        admin = SimpleNamespace(role=auth.Role.ADMIN)
        with patch.object(crud, 'get_rovers_by_base_serial', AsyncMock(return_value=rovers)) as get_rovers:
            self.assertIs(await devices.get_rovers_for_base('S1', db, devices_db, admin), rovers)
        get_rovers.assert_awaited_once_with(db, base_serial='S1')

        coordinator = SimpleNamespace(role=auth.Role.COORDINATOR, id=7)
        with patch.object(auth, 'can_view_rover_page', return_value=False):
            with self.assertRaises(HTTPException) as error:
                await devices.get_rovers_for_base('S1', db, devices_db, coordinator)
        self.assertEqual(error.exception.status_code, 403)

        visible_response = [{'id': 1}]
        with patch.object(auth, 'can_view_rover_page', return_value=True), \
             patch.object(crud, 'get_device_by_serial', AsyncMock(return_value=SimpleNamespace(user_id=7))), \
             patch.object(crud, 'get_rovers_by_base_serial', AsyncMock(return_value=rovers)), \
             patch.object(crud, 'get_visible_rovers_for_user', AsyncMock(return_value=[rovers[0]])), \
             patch.object(devices, '_rover_response_list', return_value=visible_response) as serialize:
            result = await devices.get_rovers_for_base('S1', db, devices_db, coordinator)
        self.assertEqual(result, visible_response)
        serialize.assert_called_once_with([rovers[0]], coordinator)

        viewer = SimpleNamespace(role=auth.Role.VIEWER)
        with patch.object(auth, 'can_view_rover_page', return_value=True), \
             patch.object(crud, 'get_viewer_visible_base_serials', AsyncMock(return_value={'S1'})), \
             patch.object(crud, 'get_rovers_by_base_serial', AsyncMock(return_value=rovers)), \
             patch.object(crud, 'get_visible_rovers_for_user', AsyncMock(return_value=[rovers[1]])), \
             patch.object(devices, '_rover_response_list', return_value=[{'id': 2}]) as serialize:
            result = await devices.get_rovers_for_base(' s1 ', db, devices_db, viewer)
        self.assertEqual(result, [{'id': 2}])
        serialize.assert_called_once_with([rovers[1]], viewer)

        with patch.object(auth, 'can_view_rover_page', return_value=True), \
             patch.object(crud, 'get_viewer_visible_base_serials', AsyncMock(return_value=set())):
            with self.assertRaises(HTTPException) as error:
                await devices.get_rovers_for_base('S1', db, devices_db, viewer)
        self.assertEqual(error.exception.status_code, 403)

        with self.assertRaises(HTTPException) as error:
            await devices.get_rovers_for_base('S1', db, devices_db, SimpleNamespace(role='user'))
        self.assertEqual(error.exception.status_code, 403)

    async def test_rover_creation_authorization_enforces_role_edit_and_station_scope(self):
        admin = SimpleNamespace(role=auth.Role.ADMIN, id=1)
        self.assertTrue(await devices._authorize_rover_creation('S1', object(), object(), admin))

        viewer = SimpleNamespace(role=auth.Role.VIEWER, id=2)
        with patch.object(auth, 'can_edit_rovers', return_value=False):
            with self.assertRaises(HTTPException) as error:
                await devices._authorize_rover_creation('S1', object(), object(), viewer)
        self.assertEqual(error.exception.status_code, 403)

        with patch.object(auth, 'can_edit_rovers', return_value=True), \
             patch.object(crud, 'get_viewer_visible_base_serials', AsyncMock(return_value={'S1'})):
            self.assertFalse(await devices._authorize_rover_creation('s1', object(), object(), viewer))
            with self.assertRaises(HTTPException) as error:
                await devices._authorize_rover_creation('S2', object(), object(), viewer)
        self.assertEqual(error.exception.status_code, 403)

        coordinator = SimpleNamespace(role=auth.Role.COORDINATOR, id=3)
        with patch.object(auth, 'can_edit_rovers', return_value=True), \
             patch.object(crud, 'get_device_by_serial', AsyncMock(return_value=SimpleNamespace(user_id=3))), \
             patch.object(crud, 'get_coordinator_view_base_serials', return_value=set()):
            self.assertFalse(await devices._authorize_rover_creation('S1', object(), object(), coordinator))

        foreign_device = SimpleNamespace(user_id=99)
        with patch.object(auth, 'can_edit_rovers', return_value=True), \
             patch.object(crud, 'get_device_by_serial', AsyncMock(return_value=foreign_device)), \
             patch.object(crud, 'get_coordinator_view_base_serials', return_value={'S2'}):
            self.assertFalse(await devices._authorize_rover_creation('s2', object(), object(), coordinator))
            with self.assertRaises(HTTPException) as error:
                await devices._authorize_rover_creation('S3', object(), object(), coordinator)
        self.assertEqual(error.exception.status_code, 403)

        with patch.object(auth, 'can_edit_rovers', return_value=True), \
             patch.object(crud, 'get_device_by_serial', AsyncMock(return_value=None)), \
             patch.object(crud, 'get_coordinator_view_base_serials', return_value=set()):
            with self.assertRaises(HTTPException) as error:
                await devices._authorize_rover_creation('S1', object(), object(), coordinator)
        self.assertEqual(error.exception.status_code, 403)

    def test_rover_mountpoint_selection_respects_enabled_servers_and_role(self):
        data = SimpleNamespace(mountpoint_allow='UNAUTHORIZED')
        admin = SimpleNamespace(extra_mountpoints='EXTRA1; EXTRA2')
        services = {'server1_enabled': True, 'mountpoint1': 'BASE1',
                    'server2_enabled': False, 'mountpoint2': 'BASE2'}
        self.assertEqual(devices._rover_target_mountpoint('S1', data, admin, False, services), 'BASE1')
        self.assertEqual(devices._rover_target_mountpoint('S1', data, admin, True, services), 'UNAUTHORIZED')
        self.assertEqual(devices._rover_target_mountpoint(
            'S1', data, SimpleNamespace(extra_mountpoints='EXTRA1; EXTRA2'), False,
            {'server1_enabled': False, 'server2_enabled': False},
        ), 'EXTRA1')
        self.assertEqual(devices._rover_target_mountpoint(
            'S1', data, SimpleNamespace(extra_mountpoints=''), False, {}
        ), 'MP_S1')

    async def test_create_rover_for_base_validates_scope_and_provisions_with_expiry(self):
        user = SimpleNamespace(role=auth.Role.ADMIN, username='admin', id=1)
        data = SimpleNamespace(
            username='rover1', password='test-only', mountpoint_allow='BASE', expiry_days=2,
            show_position=False, rtcm_cycle_enabled=False, rtcm_disconnect_interval_seconds=None,
            rtcm_disconnect_duration_seconds=None, is_shared_with_managers=False,
        )
        device = SimpleNamespace(service_config={'server1_enabled': True})
        rover = SimpleNamespace(username='rover1')
        with patch.object(devices, '_authorize_rover_creation', AsyncMock(return_value=True)), \
             patch.object(crud, 'get_rover_by_username', AsyncMock(return_value=None)), \
             patch.object(crud, 'get_device_by_serial', AsyncMock(return_value=device)), \
             patch.object(crud, 'normalize_service_config', return_value={'server1_enabled': True}), \
             patch.object(devices, '_rover_target_mountpoint', return_value='BASE'), \
             patch.object(devices, '_provision_rover_on_casters', AsyncMock()) as provision, \
             patch.object(crud, 'create_rover_account', AsyncMock(return_value=rover)), \
             patch.object(schemas, 'rover_result_for_user', return_value={'username': 'rover1'}):
            result = await devices.create_rover_for_base('S1', data, object(), object(), user)
        self.assertEqual(result, {'username': 'rover1'})
        self.assertEqual(provision.await_args.args[2:], ('BASE', 172800))

        with patch.object(devices, '_authorize_rover_creation', AsyncMock(return_value=True)), \
             patch.object(crud, 'get_rover_by_username', AsyncMock(return_value=rover)):
            with self.assertRaises(HTTPException) as error:
                await devices.create_rover_for_base('S1', data, object(), object(), user)
        self.assertEqual(error.exception.status_code, 400)

    def test_chip_command_builder_validates_and_encodes_survey_and_fixed_commands(self):
        request = SimpleNamespace(payload={"mode": "BASE"})
        setup = {
            "sensor_type": "Ublox", "mode": "BASE", "method": "SURVEY_IN",
            "params": {"survey_in_duration": 60, "survey_in_accuracy": 1.5},
            "gnss_options": {"GPS": True}, "receiver_profile": "profile",
        }
        with patch.object(
            device_command_routes.command_builder,
            "build_base_survey_in_command", return_value=[b"survey", None],
        ) as build:
            command, sent = device_command_routes._build_chip_command("OWN", request, setup)
        self.assertEqual(command["payload"]["commands_b64"], ["c3VydmV5"])
        self.assertEqual(sent, [b"survey", None])
        self.assertEqual(build.call_args.kwargs["receiver_profile"], "profile")

        setup.update(method="FIXED_LLA", params={"coords": {"lat": 1, "lon": 2, "alt": 3}})
        with patch.object(
            device_command_routes.command_builder,
            "build_base_fixed_lla_command", return_value=[b"fixed"],
        ):
            command, _ = device_command_routes._build_chip_command("OWN", request, setup)
        self.assertEqual(command["payload"]["commands_b64"], ["Zml4ZWQ="])

        setup.update(method="AUTO_CORS", auto_cors_config={"review": True})
        command, sent = device_command_routes._build_chip_command("OWN", request, setup)
        self.assertEqual(command["command"], "TRIGGER_AUTO_BASE")
        self.assertTrue(command["payload"]["review_only"])
        self.assertEqual(sent, [])

    def test_chip_command_builder_rejects_invalid_setup(self):
        request = SimpleNamespace(payload={})
        setup = {
            "sensor_type": "Ublox", "mode": "ROVER", "method": "FIXED_LLA",
            "params": {}, "receiver_profile": None, "gnss_options": None,
        }
        with self.assertRaisesRegex(ValueError, "Unsupported mode"):
            device_command_routes._build_chip_command("OWN", request, setup)

        setup["mode"] = "BASE"
        with self.assertRaisesRegex(ValueError, "Missing survey_in parameters"):
            device_command_routes._build_chip_command(
                "OWN", request, {**setup, "method": "SURVEY_IN"}
            )
        with self.assertRaisesRegex(ValueError, "Missing or incomplete coordinates"):
            device_command_routes._build_chip_command(
                "OWN", request, {**setup, "method": "FIXED_LLA"}
            )
        with self.assertRaisesRegex(ValueError, "Unknown base setup method"):
            device_command_routes._build_chip_command(
                "OWN", request, {**setup, "method": "UNKNOWN"}
            )
        with patch.object(device_command_routes.command_builder, "build_base_survey_in_command", return_value=[]):
            with self.assertRaisesRegex(ValueError, "No commands generated"):
                device_command_routes._build_chip_command(
                    "OWN", request, {**setup, "method": "SURVEY_IN", "params": {
                        "survey_in_duration": 60, "survey_in_accuracy": 1
                    }}
                )

    async def test_sending_chip_command_maps_device_failures(self):
        db = SimpleNamespace()
        device = SimpleNamespace(name="Base")
        user = SimpleNamespace(username="admin", id=1)
        with patch.object(device_command_routes, "send_command_to_pi", AsyncMock(return_value={"channel": "mqtt"})), \
             patch.object(device_command_routes.crud, "log_system_event", AsyncMock()) as log_event:
            result = await device_command_routes._send_chip_command(
                db, "OWN", device, user, {"command": "SET"}, [b"one", b"two"]
            )
        self.assertEqual(result["commands_sent"], 1)
        self.assertEqual(result["channel"], "mqtt")
        log_event.assert_awaited_once()

        with patch.object(device_command_routes, "send_command_to_pi", AsyncMock(
            side_effect=HTTPException(status_code=404, detail="offline")
        )):
            with self.assertRaises(HTTPException) as error:
                await device_command_routes._send_chip_command(
                    db, "OWN", device, user, {"command": "SET"}, []
                )
        self.assertEqual(error.exception.status_code, 503)

        with patch.object(device_command_routes, "send_command_to_pi", AsyncMock(side_effect=RuntimeError("send failed"))):
            with self.assertRaises(HTTPException) as error:
                await device_command_routes._send_chip_command(
                    db, "OWN", device, user, {"command": "SET"}, []
                )
        self.assertEqual(error.exception.status_code, 500)


class GenericDeviceCommandRegressionTests(unittest.IsolatedAsyncioTestCase):
    async def test_generic_command_denies_coordinators_and_users_without_chip_permission(self):
        command = SimpleNamespace(command="RESET", payload={})
        coordinator = SimpleNamespace(role=auth.Role.COORDINATOR)
        with self.assertRaises(HTTPException) as error:
            await devices._load_generic_command_device("S1", command, object(), coordinator)
        self.assertEqual(error.exception.status_code, 403)

        user = SimpleNamespace(role=auth.Role.ADMIN, username="admin")
        with patch.object(auth, "has_permission", return_value=False):
            with self.assertRaises(HTTPException) as error:
                await devices._load_generic_command_device("S1", command, object(), user)
        self.assertEqual(error.exception.status_code, 403)

    async def test_gnss_verification_selects_supported_chip_payload_and_port(self):
        device = SimpleNamespace(detected_chip_type="Ublox", base_config={"mode": "BASE"})
        command = SimpleNamespace(command="VERIFY_GNSS_CONFIG", payload={})
        with patch.object(devices.command_builder, "select_ublox_profile", return_value="live-profile") as select, \
             patch.object(devices.command_builder, "build_ublox_verification_payload", return_value={"receiver": "u-blox"}) as build:
            result = devices._build_gnss_verification_payload("S1", command, device, {"gnss_verification_uart1": True})
        self.assertEqual(result, {"receiver": "u-blox"})
        select.assert_called_once()
        self.assertTrue(build.call_args.kwargs["route_to_uart1"])
        self.assertEqual(build.call_args.kwargs["receiver_profile"], "live-profile")

        device.detected_chip_type = "Unicorecomm"
        command.payload = {"port": "COM2"}
        with patch.object(devices.command_builder, "build_unicore_verification_payload", return_value={"port": "COM1"}) as build:
            self.assertEqual(devices._build_gnss_verification_payload(
                "S1", command, device, {"gnss_verification_uart1": True}
            ), {"port": "COM2"})
        build.assert_called_once_with(device.base_config, current_port=True)
        command.payload = {"port": "COM4"}
        with self.assertRaises(ValueError):
            devices._build_gnss_verification_payload("S1", command, device, {"gnss_verification_uart1": True})

    async def test_storage_commands_validate_role_capabilities_and_confirmation(self):
        db = object()
        admin = SimpleNamespace(role=auth.Role.ADMIN, username="admin", id=1)
        device = SimpleNamespace(system_info={"nvs": {"cleanup_supported": True, "inventory_supported": True}})
        command = SimpleNamespace(command="CHECK_STORAGE_STATUS", payload={"inspect": True, "offset": 256})
        command.model_dump = lambda: {"command": command.command, "payload": command.payload}
        with patch.object(devices, "send_command_to_pi", AsyncMock(return_value={"ok": True})) as send, \
             patch.object(devices.crud, "log_system_event", AsyncMock()) as log_event:
            result = await devices._send_storage_command("S1", command, db, device, admin)
        self.assertTrue(result["ok"])
        self.assertEqual(command.payload, {"inspect": True, "offset": 256})
        self.assertEqual(send.await_args.args[1]["payload"], {"inspect": True, "offset": 256})
        log_event.assert_awaited_once()

        command.payload = {"inspect": True, "offset": True}
        with self.assertRaises(HTTPException) as error:
            await devices._send_storage_command("S1", command, db, device, admin)
        self.assertEqual(error.exception.status_code, 400)
        with self.assertRaises(HTTPException) as error:
            await devices._send_storage_command("S1", command, db, device, SimpleNamespace(role=auth.Role.COORDINATOR))
        self.assertEqual(error.exception.status_code, 403)

        clear = SimpleNamespace(command="CLEAR_NVS_DATA", payload={"group": "unused_wifi", "confirm": "wrong"},
                                model_dump=lambda: {"command": "CLEAR_NVS_DATA", "payload": {"group": "unused_wifi", "confirm": "wrong"}})
        with self.assertRaises(HTTPException) as error:
            await devices._send_storage_command("S1", clear, db, device, admin)
        self.assertEqual(error.exception.status_code, 400)
        clear.payload["confirm"] = "unused_wifi"
        clear.model_dump = lambda: {"command": "CLEAR_NVS_DATA", "payload": clear.payload}
        with patch.object(devices, "send_command_to_pi", AsyncMock(return_value={"ok": True})):
            self.assertTrue((await devices._send_storage_command("S1", clear, db, device, admin))["ok"])

    async def test_caster_mountpoint_lookup_returns_only_deduplicated_public_fields(self):
        request = SimpleNamespace(host="caster.test", port=2101, username="admin", password="private")
        db = object()
        device = SimpleNamespace(serial="S1")
        sources = [
            {"identifier": "One", "mountpoint": "MP1", "password": "secret", "auth_required": True},
            {"identifier": "Duplicate", "mountpoint": "MP1", "password": "other"},
            {"identifier": "Empty", "mountpoint": " "},
            {"identifier": "Two", "mountpoint": "MP2", "latitude": 21.0, "longitude": 105.0},
        ]
        with patch.object(devices.crud, "get_device_by_serial", AsyncMock(return_value=device)), \
             patch.object(devices, "CasterClient") as client_cls:
            client = client_cls.return_value
            client.get_sources = AsyncMock(return_value=sources)
            result = await devices.get_device_cors_mountpoints("S1", request, db, SimpleNamespace())
        self.assertEqual([item["mountpoint"] for item in result["sources"]], ["MP1", "MP2"])
        self.assertNotIn("password", result["sources"][0])
        self.assertEqual(result["sources"][1]["latitude"], 21.0)

        request.host = "caster.test/path"
        with patch.object(devices.crud, "get_device_by_serial", AsyncMock(return_value=device)):
            with self.assertRaises(HTTPException) as error:
                await devices.get_device_cors_mountpoints("S1", request, db, SimpleNamespace())
        self.assertEqual(error.exception.status_code, 400)

    async def test_auto_cors_nearest_and_manual_modes_are_explicit(self):
        device = SimpleNamespace(system_info={"auto_base_review_supported": True, "auto_base_nearest_supported": True})
        params = {"coords": {"lat": 1}}
        command, apply, await_source, mode = devices._prepare_auto_cors(
            {"auto_cors": {"source_mode": "nearest"}}, "BASE", "AUTO_CORS", device, params
        )
        self.assertIsNone(command)
        self.assertTrue(apply)
        self.assertTrue(await_source)
        self.assertEqual(mode, "nearest")
        self.assertEqual(params["auto_cors_source_mode"], "nearest")
        self.assertTrue(params["auto_base_request_id"])

        payload = {"auto_cors": {"source_mode": "manual", "ip": "aitogy.com.vn", "port": 2101,
                                  "user": "source", "password": "private", "mountpoint": "MP"}}
        config, apply, await_source, mode = devices._prepare_auto_cors(payload, "BASE", "AUTO_CORS", device, {})
        self.assertEqual(config["password"], "private")
        self.assertFalse(apply)
        self.assertFalse(await_source)
        self.assertEqual(mode, "manual")

        with self.assertRaises(HTTPException) as error:
            devices._prepare_auto_cors({"auto_cors": {"source_mode": "unknown"}}, "BASE", "AUTO_CORS", device, {})
        self.assertEqual(error.exception.status_code, 400)


class DeviceLockRouteSecurityTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.db = SimpleNamespace(commit=AsyncMock(), refresh=AsyncMock(), delete=AsyncMock())
        self.admin = SimpleNamespace(id=1, username="admin", role=auth.Role.ADMIN)
        self.coordinator = SimpleNamespace(id=1, username="coord", role=auth.Role.COORDINATOR)

    async def test_coordinator_cannot_lock_host_even_with_manage_users_permission(self):
        with patch.object(device_command_routes.crud, "get_device_for_update", AsyncMock()) as get_device:
            with self.assertRaises(HTTPException) as error:
                await device_command_routes.lock_device("OWN", self.db, self.coordinator)

        self.assertEqual(error.exception.status_code, 403)
        get_device.assert_not_awaited()
        self.db.commit.assert_not_awaited()

    async def test_admin_lock_rejects_unscoped_agent_before_persisting(self):
        device = SimpleNamespace(serial="OWN", service_config={"serverhost1": "caster"})
        with patch.object(device_command_routes.crud, "get_device_for_update", AsyncMock(return_value=device)), \
             patch.object(device_command_routes, "_device_service_config", return_value=device.service_config), \
             patch.object(device_command_routes, "supports_server_device_lock", return_value=False):
            with self.assertRaises(HTTPException) as error:
                await device_command_routes.lock_device(
                    "OWN", self.db, self.admin,
                    schemas.StationHostLockRequest(locked_servers=[1]),
                )

        self.assertEqual(error.exception.status_code, 409)
        self.db.commit.assert_not_awaited()

    async def test_admin_lock_persists_scoped_policy_and_dispatches_only_selected_server(self):
        config = {"server1_enabled": True, "serverhost1": "caster", "port1": 2101, "mountpoint1": "M1"}
        device = SimpleNamespace(
            serial="OWN", service_config=config, server_config_lock=None,
            is_synced=True, is_locked=True,
        )
        send_command = AsyncMock(return_value={"channel": "mqtt"})
        with patch.object(device_command_routes.crud, "get_device_for_update", AsyncMock(side_effect=[device, device])), \
             patch.object(device_command_routes, "_device_service_config", return_value=config), \
             patch.object(device_command_routes, "host_lock_snapshot", return_value={"server1_enabled": True}), \
             patch.object(device_command_routes, "supports_server_device_lock", return_value=True), \
             patch.object(device_command_routes, "locked_server_ids", return_value=[1]), \
             patch.object(device_command_routes, "send_command_to_pi", send_command), \
             patch.object(device_command_routes.mqtt_handler, "invalidate_device_cache"), \
             patch.object(device_command_routes.ui_manager, "broadcast", AsyncMock()), \
             patch.object(device_command_routes.crud, "log_system_event", AsyncMock()), \
             patch.object(
                 device_command_routes.schemas.Device, "from_orm",
                 return_value=SimpleNamespace(model_dump=lambda: {}),
             ):
            result = await device_command_routes.lock_device(
                "OWN", self.db, self.admin,
                schemas.StationHostLockRequest(locked_servers=[1]),
            )

        self.assertTrue(result["delivered"])
        self.assertEqual(result["server_config_lock"]["locked_servers"], [1])
        self.assertEqual(send_command.await_args.args[1], {
            "command": "LOCK_DEVICE", "payload": {"locked_servers": [1]}
        })
        self.assertFalse(device.is_locked)
        self.assertEqual(self.db.commit.await_count, 2)
        self.db.refresh.assert_awaited_once_with(device)

    async def test_coordinator_cannot_delete_another_users_device(self):
        device = SimpleNamespace(serial="OTHER", user_id=2)
        send_command = AsyncMock()
        with patch.object(device_command_routes.crud, "get_device_by_serial", AsyncMock(return_value=device)), \
             patch.object(device_command_routes, "send_command_to_pi", send_command):
            with self.assertRaises(HTTPException) as error:
                await device_command_routes.delete_device_from_list("OTHER", self.db, self.coordinator)

        self.assertEqual(error.exception.status_code, 403)
        send_command.assert_not_awaited()
        self.db.delete.assert_not_awaited()

class CurrentDeviceAuthorizationTests(unittest.IsolatedAsyncioTestCase):
    async def test_user_scope_allows_self_coordinator_child_admin_and_rejects_other_user(self):
        coordinator = SimpleNamespace(id=10, role=auth.Role.COORDINATOR, username="coord")
        with patch.object(devices.crud, "get_user_by_id", AsyncMock()) as get_user:
            self.assertEqual(await devices._resolve_device_user_scope(None, object(), coordinator),
                             (10, auth.Role.COORDINATOR))
            get_user.assert_not_awaited()

        child = SimpleNamespace(id=11, parent_id=10, role=auth.Role.VIEWER)
        with patch.object(devices.crud, "get_user_by_id", AsyncMock(return_value=child)):
            self.assertEqual(await devices._resolve_device_user_scope(11, object(), coordinator),
                             (11, auth.Role.VIEWER))

        admin = SimpleNamespace(id=1, role=auth.Role.ADMIN, username="admin")
        other = SimpleNamespace(id=12, parent_id=None, role="user")
        with patch.object(devices.crud, "get_user_by_id", AsyncMock(return_value=other)):
            self.assertEqual(await devices._resolve_device_user_scope(12, object(), admin),
                             (12, "user"))

        unrelated = SimpleNamespace(id=20, parent_id=None, role="user")
        with patch.object(devices.crud, "get_user_by_id", AsyncMock(return_value=unrelated)):
            with self.assertRaises(HTTPException) as error:
                await devices._resolve_device_user_scope(20, object(), coordinator)
        self.assertEqual(error.exception.status_code, 403)

    async def test_coordinator_and_viewer_lists_use_only_visible_serials(self):
        current = SimpleNamespace(id=10, role=auth.Role.COORDINATOR, username="coord")
        device = SimpleNamespace(serial="S1")
        result = SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: [device]))
        db = SimpleNamespace(execute=AsyncMock(return_value=result))
        with patch.object(devices.crud, "get_coordinator_visible_base_serials", AsyncMock(return_value={"S1"})), \
             patch.object(devices, "_device_response_list", return_value=[{"serial": "S1"}]) as serialize:
            self.assertEqual(await devices._coordinator_device_list(10, db, object(), current), [{"serial": "S1"}])
        self.assertIn("S1", repr(db.execute.await_args.args[0].compile().params))
        serialize.assert_called_once_with([device], current)

        viewer = SimpleNamespace(id=20, role=auth.Role.VIEWER, username="viewer")
        with patch.object(devices.crud, "get_viewer_visible_base_serials", AsyncMock(return_value=set())):
            self.assertEqual(await devices._viewer_device_list(20, db, object(), viewer), [])

        with patch.object(devices.crud, "get_user_by_id", AsyncMock(return_value=None)):
            self.assertEqual(await devices._viewer_device_list(21, db, object(), viewer), [])

    async def test_generic_command_enforces_permission_name_and_device_checks(self):
        admin = SimpleNamespace(id=1, role=auth.Role.ADMIN, username="admin")
        command = SimpleNamespace(command="REBOOT", payload={})
        with patch.object(auth, "has_permission", return_value=False):
            with self.assertRaises(HTTPException) as error:
                await devices._load_generic_command_device("S1", command, object(), admin)
        self.assertEqual(error.exception.status_code, 403)

        with patch.object(auth, "has_permission", return_value=True):
            with self.assertRaises(HTTPException) as error:
                await devices._load_generic_command_device(
                    "S1", SimpleNamespace(command="PROVISION_DEVICE", payload={"name": " "}), object(), admin
                )
        self.assertEqual(error.exception.status_code, 400)

        with patch.object(auth, "has_permission", side_effect=[True, False]), \
             patch.object(devices.crud, "get_device_by_serial", AsyncMock(return_value=None)), \
             patch.object(devices.mqtt_handler, "device_telemetry_cache", {"NEW": {}}):
            with self.assertRaises(HTTPException) as error:
                await devices._load_generic_command_device(
                    "NEW", SimpleNamespace(command="PROVISION_DEVICE", payload={"name": "New base"}),
                    object(), admin,
                )
        self.assertEqual(error.exception.status_code, 403)

        device = SimpleNamespace(serial="S1", user_id=1)
        with patch.object(auth, "has_permission", return_value=True), \
             patch.object(devices.crud, "get_device_by_serial", AsyncMock(return_value=device)):
            self.assertEqual(await devices._load_generic_command_device(
                "S1", SimpleNamespace(command="REBOOT", payload={}),
                object(), admin,
            ), (device, None))

    async def test_storage_commands_require_admin_supported_firmware_and_confirmation(self):
        viewer = SimpleNamespace(id=2, role=auth.Role.VIEWER, username="viewer")
        command = SimpleNamespace(command="CHECK_STORAGE_STATUS", payload={}, model_dump=lambda: {})
        with self.assertRaises(HTTPException) as error:
            await devices._send_storage_command("S1", command, object(), SimpleNamespace(system_info={}), viewer)
        self.assertEqual(error.exception.status_code, 403)

        admin = SimpleNamespace(id=1, role=auth.Role.ADMIN, username="admin")
        unsupported = SimpleNamespace(system_info={"nvs": {"cleanup_supported": False}})
        with self.assertRaises(HTTPException) as error:
            await devices._send_storage_command("S1", command, object(), unsupported, admin)
        self.assertEqual(error.exception.status_code, 409)

        inventory_missing = SimpleNamespace(system_info={"nvs": {"cleanup_supported": True}})
        inspect = SimpleNamespace(command="CHECK_STORAGE_STATUS", payload={"inspect": True, "offset": 0},
                                  model_dump=lambda: {})
        with self.assertRaises(HTTPException) as error:
            await devices._send_storage_command("S1", inspect, object(), inventory_missing, admin)
        self.assertEqual(error.exception.status_code, 409)

        supported = SimpleNamespace(system_info={"nvs": {"cleanup_supported": True, "inventory_supported": True}})
        inspect.payload["offset"] = True
        with self.assertRaises(HTTPException) as error:
            await devices._send_storage_command("S1", inspect, object(), supported, admin)
        self.assertEqual(error.exception.status_code, 400)

        clear = SimpleNamespace(command="CLEAR_NVS_DATA", payload={"group": "unused_wifi", "confirm": "wrong"},
                                model_dump=lambda: {})
        with self.assertRaises(HTTPException) as error:
            await devices._send_storage_command("S1", clear, object(), supported, admin)
        self.assertEqual(error.exception.status_code, 400)

        inspect.payload["offset"] = 2048
        with patch.object(devices, "send_command_to_pi", AsyncMock(return_value={"ok": True})), \
             patch.object(devices.crud, "log_system_event", AsyncMock()):
            result = await devices._send_storage_command("S1", inspect, object(), supported, admin)
        self.assertTrue(result["ok"])
        self.assertTrue(result["command_id"])
        self.assertEqual(inspect.payload, {"inspect": True, "offset": 2048})

    async def test_gnss_verification_checks_capabilities_and_receiver_port(self):
        admin = SimpleNamespace(id=1, role=auth.Role.ADMIN, username="admin")
        unsupported = SimpleNamespace(detected_chip_type="Other", system_info={}, base_config={})
        command = SimpleNamespace(command="VERIFY_GNSS_CONFIG", payload={})
        with self.assertRaises(HTTPException) as error:
            await devices._send_gnss_verification("S1", command, object(), unsupported, admin)
        self.assertEqual(error.exception.status_code, 409)

        unicore = SimpleNamespace(detected_chip_type="Unicorecomm", system_info={
            "gnss_verification_supported": True, "gnss_verification_uart1": False,
        }, base_config={})
        with patch.object(devices.command_builder, "build_unicore_verification_payload", return_value={}):
            with self.assertRaises(HTTPException) as error:
                await devices._send_gnss_verification(
                    "S1", SimpleNamespace(command="VERIFY_GNSS_CONFIG", payload={"port": "COM3"}),
                    object(), unicore, admin,
                )
        self.assertEqual(error.exception.status_code, 400)

        unicore.system_info["gnss_verification_uart1"] = True
        with patch.object(devices.command_builder, "build_unicore_verification_payload", return_value={"port": "COM1"}), \
             patch.object(devices, "send_command_to_pi", AsyncMock(return_value={"accepted": True})) as send, \
             patch.object(devices.crud, "log_system_event", AsyncMock()):
            result = await devices._send_gnss_verification(
                "S1", SimpleNamespace(command="VERIFY_GNSS_CONFIG", payload={"port": "COM3"}),
                object(), unicore, admin,
            )
        self.assertTrue(result["accepted"])
        self.assertEqual(send.await_args.args[1]["payload"]["port"], "COM3")
        self.assertTrue(result["command_id"])
