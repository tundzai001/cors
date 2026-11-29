import unittest

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.frontend_routes import router


class FaviconTests(unittest.TestCase):
    def test_favicon_redirects_to_existing_logo(self):
        app = FastAPI()
        app.include_router(router)
        with TestClient(app) as client:
            response = client.get("/favicon.ico", follow_redirects=False)
        self.assertEqual(response.status_code, 307)
        self.assertEqual(response.headers["location"], "/assets/img/aitogy.png")
