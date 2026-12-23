"""Regression checks for the HTTP dependencies."""
import unittest

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient


class DependencySecurityTests(unittest.TestCase):
    def test_malformed_host_cannot_replace_the_request_path(self):
        app = FastAPI()

        @app.get('/protected')
        def protected(request: Request):
            return {'path': request.url.path}

        with TestClient(app) as client:
            for host in ('example.com/allowed?x=', 'example.com#allowed', 'example.com?allowed='):
                with self.subTest(host=host):
                    response = client.get('/protected', headers={'host': host})
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.json()['path'], '/protected')
