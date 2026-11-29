import unittest

from app.zalo_routes import router, update_zalo_system_state
from app.map_routes import get_authenticated_map_stations_router, get_authenticated_map_stations
from app.rover_history_routes import router as history_router, get_rover_activity_day
from app.caster_routes import router as caster_router, update_admin_caster_source


class ZaloRoutesWiringTests(unittest.TestCase):
    def test_system_patch_uses_authenticated_endpoint(self):
        routes = [route for route in router.routes
                  if route.path == "/api/admin/zalo/system" and "PATCH" in route.methods]
        self.assertEqual(len(routes), 1)
        self.assertIs(routes[0].endpoint, update_zalo_system_state)
        self.assertTrue(routes[0].dependant.dependencies)

    def test_refactored_endpoints_are_bound_to_route_handlers(self):
        for target_router, path, method, endpoint in (
            (get_authenticated_map_stations_router, "/api/map/stations", "GET", get_authenticated_map_stations),
            (history_router, "/api/rovers/activity/day", "GET", get_rover_activity_day),
            (caster_router, "/api/admin/caster-sources", "PUT", update_admin_caster_source),
        ):
            with self.subTest(path=path):
                routes = [route for route in target_router.routes if route.path == path and method in route.methods]
                self.assertEqual(len(routes), 1)
                self.assertIs(routes[0].endpoint, endpoint)
                self.assertTrue(routes[0].dependant.dependencies)
