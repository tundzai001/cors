"""Refactoring preserves route priority and shared runtime state without startup."""
import json
from pathlib import Path
import unittest
from unittest.mock import patch

from starlette.exceptions import HTTPException
from starlette.requests import Request

from app import main
from app.main import app
from app import caster_cache, caster_monitor, lifecycle, operations_routes
from app import device_command_routes, station_runtime


def registered_routes(router):
    items = []
    for route in router.routes:
        # FastAPI versions with deferred include_router expansion.
        included = getattr(route, 'original_router', None)
        if included is not None:
            items.extend(registered_routes(included))
        else:
            items.append({
                'type': type(route).__name__,
                'path': getattr(route, 'path', None),
                'methods': sorted(getattr(route, 'methods', []) or []),
                'name': getattr(route, 'name', None),
            })
    return items


class ApplicationWiringTests(unittest.TestCase):
    def test_routes_websockets_assets_and_middleware_keep_original_order(self):
        expected = json.loads(Path(__file__).with_name('application_routes.json').read_text())
        self.assertEqual(registered_routes(app.router), expected['routes'])
        actual_middleware = [[entry.cls.__name__, entry.kwargs] for entry in app.user_middleware]
        self.assertEqual(actual_middleware, expected['middleware'])

    def test_workers_commands_and_operations_share_single_state_owners(self):
        self.assertIs(lifecycle.latest_device_telemetry_cache, station_runtime.latest_device_telemetry_cache)
        self.assertIs(device_command_routes.latest_device_telemetry_cache, station_runtime.latest_device_telemetry_cache)
        self.assertIs(device_command_routes.device_update_buffer, station_runtime.device_update_buffer)
        self.assertIs(device_command_routes.device_update_buffer_lock, station_runtime.device_update_buffer_lock)
        self.assertIs(device_command_routes.pending_ui_status_updates, station_runtime.pending_ui_status_updates)
        self.assertIs(caster_monitor.global_caster_cache_lock, caster_cache.global_caster_cache_lock)
        self.assertIs(operations_routes.global_caster_cache_lock, caster_cache.global_caster_cache_lock)
        self.assertIs(lifecycle.enqueue_ui_broadcast, station_runtime.enqueue_ui_broadcast)


class AnalyticsLocationTests(unittest.IsolatedAsyncioTestCase):
    async def test_legacy_analytics_links_open_security_overview(self):
        from fastapi import FastAPI
        from httpx import AsyncClient, ASGITransport
        from app.frontend_routes import router
        frontend = FastAPI()
        frontend.include_router(router)
        async with AsyncClient(transport=ASGITransport(app=frontend),base_url='http://test') as client:
            for path in ('/analytics','/analytics.html'):
                with self.subTest(path=path):
                    response = await client.get(path,follow_redirects=False)
                    self.assertEqual(response.status_code,307)
                    self.assertEqual(response.headers['location'],'/security#traffic')


class ApiExceptionHandlerTests(unittest.IsolatedAsyncioTestCase):
    async def test_missing_api_route_keeps_reputation_cache_bounded(self):
        client_ip = "192.0.2.10"
        request = Request({
            "type": "http", "path": "/api/missing-route", "client": (client_ip, 80), "headers": [],
        })
        for oldest_expiry in (999, 1200):
            with self.subTest(oldest_expiry=oldest_expiry):
                scores = {client_ip: main.VIOLATION_THRESHOLD - 2}
                bans = {"192.0.2.11": oldest_expiry, "192.0.2.12": 1500}
                with (
                    patch.object(main, "security_rep_scores", scores),
                    patch.object(main, "banned_ips", bans),
                    patch.object(main, "_SECURITY_CACHE_MAX_SIZE", 2),
                    patch.object(main.time, "time", return_value=1000),
                ):
                    response = await main.custom_http_exception_handler(request, HTTPException(404))
                    self.assertEqual(response.status_code, 403)
                    self.assertNotIn(client_ip, bans)
                    self.assertEqual(scores[client_ip], main.VIOLATION_THRESHOLD - 1)
                    response = await main.custom_http_exception_handler(request, HTTPException(404))

                self.assertEqual(response.status_code, 403)
                self.assertNotIn(client_ip, scores)
                self.assertEqual(bans, {"192.0.2.12": 1500, client_ip: 1000 + main.BAN_DURATION})

    async def test_explicit_api_404_keeps_its_detail_and_headers(self):
        request = Request({"type": "http", "path": "/api/test-resource"})
        exc = HTTPException(404, "Resource not found", headers={"X-Test-Header": "present"})
        with patch.object(main, "_record_api_probe") as record_probe:
            response = await main.custom_http_exception_handler(request, exc)

        record_probe.assert_not_called()
        self.assertEqual(response.status_code, 404)
        self.assertEqual(json.loads(response.body), {"detail": "Resource not found"})
        self.assertEqual(response.headers["X-Test-Header"], "present")


if __name__ == '__main__':
    unittest.main()
