from contextlib import asynccontextmanager
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from app import license_manager, mqtt, station_runtime
from app.routers import devices


class TokenRotationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.serial = 'LP_001122334455'
        self.old = license_manager.get_license_code_from_string(
            license_manager.generate_pi_license_base(self.serial))
        self.new = license_manager.generate_device_token()
        self.device = SimpleNamespace(serial=self.serial, device_token=self.old,
                                      pending_device_token=self.new, system_info={})
        self.db = SimpleNamespace(
            execute=AsyncMock(return_value=SimpleNamespace(scalars=lambda: SimpleNamespace(first=lambda: self.device))),
            commit=AsyncMock(),
        )

    def test_capability_requires_secure_current_authenticated_socket(self):
        ws = SimpleNamespace(scope={'scheme': 'wss'})
        manager = SimpleNamespace(active_connections={self.serial: ws})
        data = {'type': 'token_rotation_capability', 'version': 1}
        with patch.object(station_runtime, 'pi_manager', manager):
            self.assertTrue(station_runtime._supports_secure_token_rotation(self.serial, ws, data, False))
            ws.scope['scheme'] = 'ws'
            self.assertFalse(station_runtime._supports_secure_token_rotation(self.serial, ws, data, False))
            ws.scope['scheme'] = 'wss'
            self.assertFalse(station_runtime._supports_secure_token_rotation(self.serial, ws, data, True))
            manager.active_connections[self.serial] = object()
            self.assertFalse(station_runtime._supports_secure_token_rotation(self.serial, ws, data, False))

    async def test_unknown_or_tokenless_agent_never_connects(self):
        for metadata, token in (({'exists': False, 'license_bypass': True}, None),
                                ({'exists': True, 'device_token': self.old}, None)):
            with self.subTest(metadata=metadata):
                ws = SimpleNamespace(close=AsyncMock())
                manager = SimpleNamespace(connect=AsyncMock())
                with patch.object(station_runtime.mqtt_handler, 'get_device_metadata', AsyncMock(return_value=metadata)), \
                     patch.object(station_runtime, 'pi_manager', manager):
                    await station_runtime.pi_websocket_endpoint(ws, self.serial, token)
                ws.close.assert_awaited_once()
                manager.connect.assert_not_awaited()

    async def test_metadata_lookup_failure_requests_retry_without_connecting(self):
        ws = SimpleNamespace(close=AsyncMock())
        manager = SimpleNamespace(connect=AsyncMock())
        with patch.object(station_runtime.mqtt_handler, 'get_device_metadata', AsyncMock(side_effect=RuntimeError('unavailable'))), \
             patch.object(station_runtime, 'pi_manager', manager):
            await station_runtime.pi_websocket_endpoint(ws, self.serial, self.old)
        ws.close.assert_awaited_once_with(code=1013, reason=station_runtime.PI_AUTH_RETRY)
        manager.connect.assert_not_awaited()

    async def test_pending_is_reused_and_not_promoted_by_dispatch(self):
        connection = object()
        manager = SimpleNamespace(token_rotation_capable={self.serial: connection},
                                  active_connections={self.serial: connection},
                                  send_personal_message=AsyncMock(return_value=True))
        with patch.object(devices, 'pi_manager', manager), patch.object(devices.mqtt_handler, 'cache_device_metadata', AsyncMock()):
            response = await devices.rotate_device_token(self.serial, self.db, object())
            self.assertEqual(response['status'], 'pending')
            self.assertEqual(self.device.device_token, self.old)
            self.assertEqual(self.device.pending_device_token, self.new)
            command = manager.send_personal_message.await_args.args[1]
            self.assertEqual(command['payload']['license_key'], self.new)
            manager.send_personal_message.return_value = False
            with self.assertRaises(HTTPException):
                await devices.rotate_device_token(self.serial, self.db, object())
            self.assertEqual(self.device.device_token, self.old)
            self.assertEqual(self.device.pending_device_token, self.new)

    async def test_old_token_remains_valid_until_pending_token_authenticates(self):
        @asynccontextmanager
        async def session():
            yield self.db
        ws = SimpleNamespace(close=AsyncMock())
        async def metadata(serial, **kwargs):
            return mqtt._metadata_snapshot(self.device)
        with patch.object(station_runtime.mqtt_handler, 'get_device_metadata', metadata), \
             patch.object(station_runtime.mqtt_handler, 'cache_device_metadata', AsyncMock()), \
             patch.object(station_runtime, 'device_session_scope', session):
            self.assertIsNotNone(await station_runtime._authenticate_pi_websocket(ws, self.serial, self.old))
            self.db.commit.assert_not_awaited()
            self.assertIsNotNone(await station_runtime._authenticate_pi_websocket(ws, self.serial, self.new))
            self.db.commit.assert_awaited_once()
            self.assertEqual(self.device.device_token, self.new)
            self.assertIsNone(self.device.pending_device_token)

    async def test_unsupported_agent_does_not_get_pending_token(self):
        self.device.pending_device_token = None
        manager = SimpleNamespace(token_rotation_capable={}, active_connections={})
        with patch.object(devices, 'pi_manager', manager):
            with self.assertRaises(HTTPException):
                await devices.rotate_device_token(self.serial, self.db, object())
        self.assertEqual(self.device.device_token, self.old)
        self.assertIsNone(self.device.pending_device_token)
        self.db.commit.assert_not_awaited()

    async def test_failed_promotion_rejects_candidate_and_preserves_old_token(self):
        @asynccontextmanager
        async def session():
            try:
                yield self.db
            except Exception:
                self.device.device_token = self.old
                self.device.pending_device_token = self.new
                raise
        self.db.commit.side_effect = RuntimeError('database unavailable')
        ws = SimpleNamespace(close=AsyncMock())
        with patch.object(station_runtime.mqtt_handler, 'get_device_metadata', AsyncMock(return_value=mqtt._metadata_snapshot(self.device))), \
             patch.object(station_runtime, 'device_session_scope', session):
            self.assertIsNone(await station_runtime._authenticate_pi_websocket(ws, self.serial, self.new))
        self.assertEqual(self.device.device_token, self.old)
        self.assertEqual(self.device.pending_device_token, self.new)
        ws.close.assert_awaited_once()
