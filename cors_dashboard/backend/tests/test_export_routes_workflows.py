"""Coverage of permission-scoped export report preparation."""

from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import HTTPException

from app import auth, export_routes


def report_context(**overrides):
    context = {
        "subtitle": "Report",
        "request": {},
        "auth_db": SimpleNamespace(execute=AsyncMock()),
        "devices_db": SimpleNamespace(execute=AsyncMock()),
        "current_user": SimpleNamespace(role=auth.Role.ADMIN),
        "device_serial": "",
        "rover_name": "",
        "kind": "rovers",
        "when": lambda value: value,
        "words": lambda value: "; ".join(map(str, value)) if isinstance(value, (list, tuple, set)) else ("" if value is None else str(value)),
        "rows": [],
    }
    context.update(overrides)
    return context


class ExportRouteHelperTests(unittest.TestCase):
    def test_station_values_handle_missing_malformed_and_legacy_shapes(self):
        device = SimpleNamespace(
            base_config={"coords": {"lat": 21.0}, "lon": 105.0},
            service_config={"ntrip_version1": "v2.1"},
            ntrip_status={"server1": {"bps": "bad"}, "server2_bps": "9"},
        )
        self.assertEqual(export_routes._export_config_value(device, "base_config", "missing"), "")
        self.assertEqual(export_routes._export_config_value(SimpleNamespace(), "base_config", "lat"), "")
        self.assertEqual(export_routes._export_base_coordinate(device, "lat"), 21.0)
        self.assertEqual(export_routes._export_base_coordinate(device, "lon"), 105.0)
        self.assertEqual(export_routes._export_base_coordinate(SimpleNamespace(base_config=None), "lat"), "")
        self.assertEqual(export_routes._export_stream_bps(device, 1), 0)
        self.assertEqual(export_routes._export_stream_bps(device, 2), 9)
        self.assertTrue(export_routes._export_stream_connected(device, 2))
        self.assertFalse(export_routes._export_stream_connected(SimpleNamespace(ntrip_status={}), 1))
        self.assertEqual(export_routes._export_ntrip_version(device, 1), "v2.1")
        self.assertEqual(export_routes._export_ntrip_version(SimpleNamespace(service_config={}), 2), "v1.0")

    def test_field_selection_defaults_deduplicates_and_rejects_invalid_input(self):
        fields = {"serial": ("Serial", lambda _: "S1"), "name": ("Name", lambda _: "Base")}
        self.assertEqual(export_routes._selected_device_export_fields({}, {**fields, "status": ("Status", lambda _: "ok"), "updated_at": ("Updated", lambda _: "now"), "coordinator": ("Coordinator", lambda _: ""), "synced": ("Synced", lambda _: False)}), ["serial", "name", "status", "updated_at", "coordinator", "synced"])
        self.assertEqual(export_routes._selected_device_export_fields({"device_fields": ["serial", "serial"]}, fields), ["serial"])
        for invalid in (None, [], "serial", ["unknown"], [1], ["serial"] * 3):
            if invalid is None:
                request = {"device_fields": None}
                # None means use the defaults, so check invalid variants below only.
                continue
            with self.subTest(invalid=invalid), self.assertRaises(HTTPException):
                export_routes._selected_device_export_fields({"device_fields": invalid}, fields)

    def test_nested_template_values_flatten_in_order(self):
        values = list(export_routes._template_parameters({"a": 1, "b": [True, {"c": None}]}, str))
        self.assertEqual(values, [("a", "1"), ("b [1]", "True"), ("b [2].c", "None")])
        rows = []
        template = {"name": "GNSS", "created_by": "admin", "created_at": 10, "base_config": {"coords": {"lat": 21}}}
        export_routes._append_template_section(rows, template, "base_config", "Base", lambda value: value, str)
        self.assertEqual(rows, [["GNSS", "Base", "coords.lat", "21", "admin", 10]])
        export_routes._append_template_section(rows, {"base_config": []}, "base_config", "Base", lambda value: value, str)
        self.assertEqual(len(rows), 1)


class ExportReportTests(unittest.IsolatedAsyncioTestCase):
    async def test_device_report_applies_field_scope_and_builds_rows(self):
        device = SimpleNamespace(
            serial="S1", name="Base", status="online", timestamp=100, version="3", detected_chip_type="ESP32",
            user_id=7, is_synced=True, is_locked=False, ntrip_connected=True,
            base_config={"coords": {"lat": 21.0, "lon": 105.0}, "accuracy": 0.2},
            service_config={"serverhost1": "caster", "username1": "source", "mountpoint1": "MP"},
            ntrip_status={"server1": {"bps": 15, "connected": True}},
        )
        context = report_context(request={"device_fields": ["serial", "base_lat", "server1_username", "server1_bps"]})
        with patch("app.export_routes._visible_export_devices", AsyncMock(return_value=[device])), \
             patch("app.export_routes._export_device_coordinators", AsyncMock(return_value={7: "coordinator"})):
            await export_routes._export_devices_report(context)
        self.assertEqual(context["rows"], [["S1", 21.0, "source", 15]])
        self.assertEqual(context["headers"], ["Số sê-ri", "Vĩ độ Base", "Tài khoản luồng 1", "Lưu lượng 1 (B/s)"])
        self.assertIn("1 trạm", context["subtitle"])

        denied_context = report_context(request={"device_fields": ["password1"]})
        with patch("app.export_routes._visible_export_devices", AsyncMock(return_value=[device])), \
             patch("app.export_routes._export_device_coordinators", AsyncMock(return_value={})):
            with self.assertRaises(HTTPException):
                await export_routes._export_devices_report(denied_context)

    async def test_visible_devices_filter_is_case_insensitive_and_scoped(self):
        visible = [SimpleNamespace(serial="S1"), SimpleNamespace(serial="S2")]
        with patch("app.export_routes._ops_visible_devices", AsyncMock(return_value=visible)):
            self.assertEqual(await export_routes._visible_export_devices(None, None, None, "s2"), [visible[1]])
            with self.assertRaises(HTTPException) as error:
                await export_routes._visible_export_devices(None, None, None, "S3")
        self.assertEqual(error.exception.status_code, 404)

    async def test_rover_list_and_history_include_only_visible_rows_and_fixed_positions(self):
        rover = SimpleNamespace(username="Rover", base_serial="S1", mountpoints=["MP"], target_casters=["host"], is_active=True, max_connections=2, expires_at=20, created_at=10)
        with patch("app.export_routes._ops_visible_rovers", AsyncMock(return_value=[rover])):
            context = report_context(rover_name="rover")
            await export_routes._export_rover_list_report(context)
        self.assertEqual(context["rows"], [["Rover", "S1", "MP", "host", True, 2, 20, 10]])
        self.assertIn("Rover rover", context["subtitle"])

        fixed = SimpleNamespace(username="Rover", server="host", mountpoint="MP", receiver_id="rx", started_at=1, last_seen_at=2, ended_at=None, latitude=21.0, longitude=105.0, position_fix_quality=4, position_updated_at=2)
        no_fix = SimpleNamespace(username="Rover", server="host", mountpoint="MP2", receiver_id="rx2", started_at=1, last_seen_at=2, ended_at=None, latitude=21.0, longitude=105.0, position_fix_quality=5, position_updated_at=2)
        result = SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: [fixed, no_fix]))
        context = report_context(rover_name="Rover", auth_db=SimpleNamespace(execute=AsyncMock(return_value=result)))
        with patch("app.export_routes._ops_visible_rovers", AsyncMock(return_value=[rover])):
            await export_routes._export_rover_history_report(context)
        self.assertEqual(context["rows"][0][7:11], [21.0, 105.0, 2, "https://www.google.com/maps/search/?api=1&query=21.0,105.0"])
        self.assertEqual(context["rows"][1][7:11], [None, None, None, ""])

    async def test_rover_scope_rejects_an_unassigned_name(self):
        user = SimpleNamespace(role=auth.Role.COORDINATOR)
        context = report_context(current_user=user, rover_name="private")
        with patch("app.export_routes._ops_visible_rovers", AsyncMock(return_value=[])):
            with self.assertRaises(HTTPException) as error:
                await export_routes._visible_export_rovers(context)
        self.assertEqual(error.exception.status_code, 404)

    async def test_caster_users_blocklist_and_alert_reports(self):
        item = SimpleNamespace(username="rover", server="host", mountpoints=["MP"], nclient=1, maxclient=2, in_db=True, is_blocked=False, last_update=10)
        with patch("app.export_routes.get_caster_users", AsyncMock(return_value=SimpleNamespace(items=[item]))):
            context = report_context()
            await export_routes._export_caster_users_report(context)
        self.assertEqual(context["rows"], [["rover", "host", "MP", 1, 2, True, False, 10]])

        blocked = SimpleNamespace(username="bad", mountpoint="MP", blocked_at=11, blocked_by="admin", reason="abuse")
        auth_db = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(scalars=lambda: [blocked])))
        context = report_context(auth_db=auth_db)
        await export_routes._export_blocklist_report(context)
        self.assertEqual(context["rows"], [["bad", "MP", 11, "admin", "abuse"]])

        alerts = [{"state": "open", "title": "Active"}, {"state": "resolved", "title": "Resolved"}]
        with patch("app.export_routes._build_ops_alerts", AsyncMock(return_value=alerts)):
            active_context = report_context(kind="alerts")
            resolved_context = report_context(kind="resolved-alerts")
            await export_routes._export_alerts_report(active_context)
            await export_routes._export_alerts_report(resolved_context)
        self.assertEqual([row[2] for row in active_context["rows"]], ["Active"])
        self.assertEqual([row[2] for row in resolved_context["rows"]], ["Resolved"])

    async def test_events_casters_and_users_reports(self):
        event = {"timestamp": 5, "severity": "warning", "message": "changed", "device_serial": "S1", "actor_user_id": 7, "ip_address": "192.0.2.1"}
        with patch("app.export_routes._ops_events_query", AsyncMock(return_value=[event])):
            context = report_context()
            await export_routes._export_events_report(context)
        self.assertEqual(context["rows"][0], [5, "warning", "changed", "S1", 7, "192.0.2.1"])

        with patch("app.export_routes.get_ops_summary", AsyncMock(return_value={"casters": [{"host": "host", "port": 2101, "users": 1}]})):
            context = report_context()
            await export_routes._export_casters_report(context)
        self.assertEqual(context["rows"][0][:3], ["host", 2101, 1])

        users = [
            SimpleNamespace(id=1, username="admin", full_name="Admin", role="admin", is_active=True, allowed_bases='["S1", " S2 "]', view_only_bases='["S2", "S3"]', can_view_rovers=True, can_create_rovers=True, can_create_users=True, created_at=1),
            SimpleNamespace(id=2, username="viewer", full_name=None, role="viewer", is_active=True, allowed_bases="broken", view_only_bases=None, can_view_rovers=False, can_create_rovers=False, can_create_users=False, created_at=2),
        ]
        with patch("app.export_routes.crud.get_all_users", AsyncMock(return_value=users)):
            context = report_context()
            await export_routes._export_users_report(context)
        self.assertEqual([row[5:7] for row in context["rows"]], [["S1", "Được sửa"], ["S2", "Chỉ xem"], ["S3", "Chỉ xem"], ["", ""]])

    async def test_templates_report_flattens_sections_and_keeps_empty_templates(self):
        templates = [
            {"name": "GNSS", "base_config": {"coords": {"lat": 21}}, "service_config": {"mountpoint1": "MP"}},
            {"name": "Empty"},
            "invalid",
        ]
        with patch("app.export_routes.crud.get_system_settings", AsyncMock(return_value={"device_config_templates": templates})):
            context = report_context()
            await export_routes._export_templates_report(context)
        self.assertEqual([row[2] for row in context["rows"]], ["coords.lat", "mountpoint1", ""])
        self.assertEqual([row[1] for row in context["rows"]], ["Base", "Dịch vụ", ""])

    async def test_export_endpoint_rejects_invalid_kind_and_returns_xlsx(self):
        user = SimpleNamespace(role=auth.Role.ADMIN)
        with self.assertRaises(HTTPException) as invalid:
            await export_routes.export_ops_xlsx({"kind": "unknown"}, object(), object(), user)
        self.assertEqual(invalid.exception.status_code, 400)
        with self.assertRaises(HTTPException) as too_long:
            await export_routes.export_ops_xlsx({"kind": "users", "rover_username": "x" * 129}, object(), object(), user)
        self.assertEqual(too_long.exception.status_code, 400)

        with patch("app.export_routes.crud.get_system_settings", AsyncMock(return_value={"device_config_templates": []})), \
             patch("app.export_routes.make_workbook", return_value=b"xlsx") as make_workbook:
            response = await export_routes.export_ops_xlsx({"kind": "templates"}, object(), object(), user)
        self.assertEqual(response.body, b"xlsx")
        self.assertEqual(response.media_type, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        make_workbook.assert_called_once()

    async def test_options_include_admin_history_names_without_duplicates(self):
        user = SimpleNamespace(role=auth.Role.ADMIN)
        rover = SimpleNamespace(username="Rover")
        history = SimpleNamespace(scalars=lambda: ["Old", "rover", None])
        auth_db = SimpleNamespace(execute=AsyncMock(return_value=history))
        with patch("app.export_routes._ops_visible_devices", AsyncMock(return_value=[SimpleNamespace(serial="S1", name="Base")])), \
             patch("app.export_routes._ops_visible_rovers", AsyncMock(return_value=[rover])):
            result = await export_routes.get_ops_export_options(auth_db, object(), user)
        self.assertEqual(result["rovers"], ["Old", "Rover"])
        self.assertEqual(result["devices"], [{"serial": "S1", "name": "Base"}])


if __name__ == "__main__":
    unittest.main()
