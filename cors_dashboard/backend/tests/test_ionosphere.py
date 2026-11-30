"""Unit tests for NOAA GloTEC Ionosphere service and API endpoints."""

import unittest
from unittest.mock import AsyncMock, Mock, patch
from datetime import datetime, timezone
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.ionosphere_service import IonosphereService
from app.ionosphere_routes import router as ionosphere_router


class IonosphereServiceTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.service = IonosphereService()
        self.app = FastAPI()
        self.app.include_router(ionosphere_router)
        self.client = TestClient(self.app)

    def _sample_glotec_geojson(self, time_tag=None):
        if time_tag is None:
            time_tag = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        # Create minimal 2x2 grid sample for fast testing
        return {
            "type": "FeatureCollection",
            "time_tag": time_tag,
            "product": "glotec",
            "features": [
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [-177.5, 88.75]},
                    "properties": {"tec": 25.4, "anomaly": 1.2, "hmF2": 320.0, "quality_flag": 0}
                },
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [177.5, 88.75]},
                    "properties": {"tec": 30.1, "anomaly": -0.5, "hmF2": 310.0, "quality_flag": 0}
                },
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [-177.5, -88.75]},
                    "properties": {"tec": 10.2, "anomaly": 0.0, "hmF2": 290.0, "quality_flag": 0}
                },
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [177.5, -88.75]},
                    "properties": {"tec": 15.6, "anomaly": 2.1, "hmF2": 280.0, "quality_flag": 0}
                }
            ]
        }

    async def test_parse_glotec_payload(self):
        sample = self._sample_glotec_geojson()
        compact, geojson = self.service._parse_glotec_payload(sample, "http://test.url/sample.geojson")

        self.assertIn("status", compact)
        self.assertFalse(compact["is_stale"])
        self.assertEqual(compact["time_tag"], sample["time_tag"])
        self.assertIn("UTC+7", compact["observation_time_vn"])
        self.assertAlmostEqual(compact["stats"]["min_tec"], 10.2, places=1)
        self.assertAlmostEqual(compact["stats"]["max_tec"], 30.1, places=1)

        # Check geojson features
        self.assertEqual(geojson["type"], "FeatureCollection")
        self.assertEqual(len(geojson["features"]), 4)

    async def test_stale_detection(self):
        # 24 hours ago
        stale_time = "2026-10-14T00:00:00Z"
        sample = self._sample_glotec_geojson(time_tag=stale_time)
        compact, _ = self.service._parse_glotec_payload(sample, "http://test.url/sample.geojson")
        self.assertTrue(compact["is_stale"])
        self.assertEqual(compact["status"], "STALE")

    async def test_get_latest_with_mock_client(self):
        sample_geo = self._sample_glotec_geojson()
        catalog_mock = [{"url": "/products/glotec/sample.geojson", "time_tag": sample_geo["time_tag"]}]

        resp_cat = Mock(status_code=200, json=Mock(return_value=catalog_mock), raise_for_status=Mock())
        resp_geo = Mock(status_code=200, json=Mock(return_value=sample_geo), raise_for_status=Mock())

        async def mock_get(url, *args, **kwargs):
            if "geojson_2d_urt.json" in url:
                return resp_cat
            return resp_geo

        with patch("httpx.AsyncClient.get", side_effect=mock_get):
            data = await self.service.get_latest(format_type="compact", force_refresh=True)
            self.assertEqual(data["time_tag"], sample_geo["time_tag"])
            self.assertEqual(data["stats"]["min_tec"], 10.2)

            geo = await self.service.get_latest(format_type="geojson")
            self.assertEqual(geo["type"], "FeatureCollection")

    async def test_fetch_failure_does_not_poison_cached_metadata(self):
        compact, geo = self.service._parse_glotec_payload(self._sample_glotec_geojson(), 'https://example.test')
        self.service._cached_compact = compact
        self.service._cached_geojson = geo
        with patch.object(self.service, '_fetch_catalog', AsyncMock(side_effect=TimeoutError)):
            stale = await self.service.get_latest(format_type='geojson', force_refresh=True)
        self.assertTrue(stale['metadata']['is_stale'])
        self.assertFalse(geo['metadata']['is_stale'])
        self.assertEqual(geo['metadata']['status'], 'ACTIVE')

    async def test_empty_catalog_retries_and_succeeds(self):
        sample_geo = self._sample_glotec_geojson()
        catalog_mock = [{"url": "/products/glotec/sample.geojson", "time_tag": sample_geo["time_tag"]}]

        resp_empty = Mock(status_code=200, json=Mock(return_value=[]), raise_for_status=Mock())
        resp_cat = Mock(status_code=200, json=Mock(return_value=catalog_mock), raise_for_status=Mock())
        resp_geo = Mock(status_code=200, json=Mock(return_value=sample_geo), raise_for_status=Mock())

        call_count = 0

        async def mock_get(url, *args, **kwargs):
            nonlocal call_count
            if "geojson_2d_urt.json" in url:
                call_count += 1
                if call_count == 1:
                    return resp_empty
                return resp_cat
            return resp_geo

        with patch("httpx.AsyncClient.get", side_effect=mock_get):
            data = await self.service.get_latest(format_type="compact", force_refresh=True)
            self.assertEqual(data["time_tag"], sample_geo["time_tag"])
            self.assertEqual(call_count, 2)

    async def test_directory_fallback_when_catalog_empty(self):
        sample_geo = self._sample_glotec_geojson()
        html_dir = (
            '<html><body>'
            '<a href="glotec_icao_20261019T034500Z.geojson">glotec_icao_20261019T034500Z.geojson</a>'
            '<a href="glotec_icao_20261019T035500Z.geojson">glotec_icao_20261019T035500Z.geojson</a>'
            '</body></html>'
        )
        resp_empty = Mock(status_code=200, json=Mock(return_value=[]), raise_for_status=Mock())
        resp_dir = Mock(status_code=200, text=html_dir, raise_for_status=Mock())
        resp_geo = Mock(status_code=200, json=Mock(return_value=sample_geo), raise_for_status=Mock())

        requested_urls = []

        async def mock_get(url, *args, **kwargs):
            requested_urls.append(url)
            if "geojson_2d_urt.json" in url:
                return resp_empty
            if url.endswith(".geojson"):
                return resp_geo
            if "geojson_2d_urt/" in url:
                return resp_dir
            raise AssertionError(f"Unexpected URL: {url}")

        with patch("httpx.AsyncClient.get", side_effect=mock_get):
            data = await self.service.get_latest(format_type="compact", force_refresh=True)
            self.assertEqual(data["time_tag"], sample_geo["time_tag"])
            self.assertTrue(any(url.endswith(".geojson") for url in requested_urls))

    async def test_candidate_failover_when_latest_file_errors(self):
        sample_geo = self._sample_glotec_geojson()
        catalog_mock = [
            {"url": "/products/glotec/sample1.geojson", "time_tag": "2026-10-19T03:45:00Z"},
            {"url": "/products/glotec/sample2_broken.geojson", "time_tag": "2026-10-19T03:55:00Z"},
        ]
        resp_cat = Mock(status_code=200, json=Mock(return_value=catalog_mock), raise_for_status=Mock())
        resp_geo = Mock(status_code=200, json=Mock(return_value=sample_geo), raise_for_status=Mock())

        async def mock_get(url, *args, **kwargs):
            if "geojson_2d_urt.json" in url:
                return resp_cat
            if "sample2_broken" in url:
                raise httpx.HTTPStatusError("404 Not Found", request=Mock(), response=Mock(status_code=404))
            return resp_geo

        with patch("httpx.AsyncClient.get", side_effect=mock_get):
            data = await self.service.get_latest(format_type="compact", force_refresh=True)
            self.assertEqual(data["time_tag"], sample_geo["time_tag"])

    def test_api_endpoint(self):
        sample = self._sample_glotec_geojson()
        compact, geojson = self.service._parse_glotec_payload(sample, "http://test.url/sample.geojson")

        with patch.object(self.service, "get_latest", new_callable=AsyncMock, return_value=compact):
            with patch("app.ionosphere_routes.ionosphere_service", self.service):
                res = self.client.get("/api/ionosphere/latest")
                self.assertEqual(res.status_code, 200)
                json_data = res.json()
                self.assertEqual(json_data["time_tag"], compact["time_tag"])
                self.assertIn("Cache-Control", res.headers)
                self.assertIn("public", res.headers["Cache-Control"])


if __name__ == "__main__":
    unittest.main()

