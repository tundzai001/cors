import io
import unittest
import zipfile
import xml.etree.ElementTree as ET
from types import SimpleNamespace

from fastapi import HTTPException
from unittest.mock import AsyncMock, patch

from app import auth
from app.export_routes import _export_devices_report, router
from app.export_workbook import make_workbook


class ExportWorkbookSecurityTests(unittest.TestCase):
    def test_operations_export_routes_require_admin_permission(self):
        admin = SimpleNamespace(role=auth.Role.ADMIN, username="admin")
        restricted_users = (
            SimpleNamespace(role=auth.Role.VIEWER, username="viewer"),
            SimpleNamespace(
                role=auth.Role.COORDINATOR,
                username="coordinator",
                can_view_rovers=True,
                can_create_rovers=True,
                can_create_users=True,
            ),
        )

        for route in router.routes:
            with self.subTest(route=route.path):
                guards = [
                    dependency.call
                    for dependency in route.dependant.dependencies
                    if getattr(dependency.call, "__name__", "") == "permission_checker"
                ]
                self.assertEqual(len(guards), 1)
                self.assertIs(guards[0](current_user=admin), admin)
                for user in restricted_users:
                    with self.assertRaises(HTTPException) as error:
                        guards[0](current_user=user)
                    self.assertEqual(error.exception.status_code, 403)

    def test_formula_like_export_values_remain_inline_text(self):
        values = [
            "=HYPERLINK(\"https://example.invalid\",\"open\")",
            "+cmd|' /C calc'!A0",
            "-1+1",
            "@SUM(A1:A2)",
            "\t=1+1",
            "name & <station>",
        ]
        workbook = make_workbook("Export", "Security check", ["Value"], [[value] for value in values])
        with zipfile.ZipFile(io.BytesIO(workbook)) as archive:
            sheet = ET.fromstring(archive.read("xl/worksheets/sheet1.xml"))

        namespace = {"x": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
        self.assertEqual(sheet.findall(".//x:f", namespace), [])
        rows = [row for row in sheet.findall(".//x:sheetData/x:row", namespace) if int(row.get("r")) >= 5]
        cells = [cell for row in rows for cell in row.findall("x:c", namespace)]
        self.assertEqual([cell.get("t") for cell in cells], ["inlineStr"] * len(values))
        actual = ["".join(cell.find("x:is/x:t", namespace).itertext()) for cell in cells]
        self.assertEqual(actual, values)


class ExportRoutesCredentialTests(unittest.IsolatedAsyncioTestCase):
    async def test_device_export_rejects_password_fields_and_never_emits_password(self):
        secret = "stored-service-password"
        device = SimpleNamespace(
            serial="BASE-1", name="Station", status="online", timestamp=100,
            version="1", detected_chip_type="ESP32", user_id=7, is_synced=True,
            is_locked=False, ntrip_connected=True,
            base_config={"base_setup_method": "survey", "coords": {"lat": 21.0}},
            service_config={
                "serverhost1": "caster.example", "username1": "source-user",
                "password1": secret, "mountpoint1": "MOUNT-1",
            },
            ntrip_status={"server1": {"bps": 10, "connected": True}},
        )
        context = {
            "subtitle": "Export", "request": {"device_fields": ["serial", "server1_username", "server1_host"]},
            "auth_db": object(), "devices_db": object(),
            "current_user": SimpleNamespace(role=auth.Role.ADMIN), "device_serial": "",
            "when": lambda value: value,
        }
        with patch("app.export_routes._visible_export_devices", AsyncMock(return_value=[device])), \
             patch("app.export_routes._export_device_coordinators", AsyncMock(return_value={7: "coordinator"})):
            await _export_devices_report(context)

        self.assertEqual(context["rows"], [["BASE-1", "source-user", "caster.example"]])
        self.assertNotIn(secret, repr(context["rows"]))

        context["request"] = {"device_fields": ["server1_password"]}
        with patch("app.export_routes._visible_export_devices", AsyncMock(return_value=[device])), \
             patch("app.export_routes._export_device_coordinators", AsyncMock(return_value={7: "coordinator"})), \
             self.assertRaises(HTTPException) as error:
            await _export_devices_report(context)
        self.assertEqual(error.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
