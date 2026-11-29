import unittest

from app.zalo_routes import router, update_zalo_system_state


class ZaloRoutesWiringTests(unittest.TestCase):
    def test_system_patch_uses_authenticated_endpoint(self):
        routes = [route for route in router.routes
                  if route.path == "/api/admin/zalo/system" and "PATCH" in route.methods]
        self.assertEqual(len(routes), 1)
        self.assertIs(routes[0].endpoint, update_zalo_system_state)
        self.assertTrue(routes[0].dependant.dependencies)
