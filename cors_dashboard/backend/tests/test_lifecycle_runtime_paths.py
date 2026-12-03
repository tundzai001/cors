"""Production checks for station lookup, telemetry and heartbeat flows."""

from contextlib import asynccontextmanager
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from app import auth, lifecycle


class LifecycleTelemetryTests(unittest.TestCase):
    def test_scalar_parsing_and_speed_formatting_cover_supported_inputs(self):
        expected = {
            " YES ": True, "off": False, "NULL": None, "-4": -4,
            "0.75": 0.75, " text ": "text", "": "",
        }
        for value, parsed in expected.items():
            with self.subTest(value=value):
                self.assertEqual(lifecycle._zalo_parse_scalar(value), parsed)
        self.assertEqual(lifecycle._zalo_format_speed("bad"), "0 B/s")
        self.assertEqual(lifecycle._zalo_format_speed(-1), "0 B/s")
        self.assertEqual(lifecycle._zalo_format_speed(100), "100 B/s")
        self.assertEqual(lifecycle._zalo_format_speed(3 * 1024), "3.0 KB/s")
        self.assertEqual(lifecycle._zalo_format_speed(10 * 1024), "10 KB/s")
        self.assertEqual(lifecycle._zalo_format_speed(1024 * 1024), "1.00 MB/s")

    def test_station_and_rover_lookup_handles_exact_partial_ambiguous_and_suggested(self):
        devices = [SimpleNamespace(name="PT.Hanoi", serial="S1"), SimpleNamespace(name="PT.HCM", serial="S2")]
        import asyncio

        async def lookup():
            self.assertIs(await lifecycle._zalo_find_device(None, "s1", devices), devices[0])
            self.assertIs(await lifecycle._zalo_find_device(None, "hanoi", devices), devices[0])
            with self.assertRaisesRegex(ValueError, "chưa nhập"):
                await lifecycle._zalo_find_device(None, "  ", devices)
            with self.assertRaisesRegex(ValueError, "Có nhiều trạm"):
                await lifecycle._zalo_find_device(None, "pt", devices)
            with self.assertRaisesRegex(ValueError, "Có phải bạn muốn"):
                await lifecycle._zalo_find_device(None, "hanoi01", devices)

            rovers = [SimpleNamespace(username="rover01"), SimpleNamespace(username="rover02")]
            self.assertIs(await lifecycle._zalo_find_rover(None, None, "rover01", rover_items=rovers, device_items=[]), rovers[0])
            self.assertIs(await lifecycle._zalo_find_rover(None, None, "rover02", allow_partial=True, rover_items=rovers, device_items=[]), rovers[1])
            with self.assertRaisesRegex(ValueError, "Có nhiều rover"):
                await lifecycle._zalo_find_rover(None, None, "rover", allow_partial=True, rover_items=rovers, device_items=[])
            with self.assertRaisesRegex(ValueError, "là TRẠM"):
                await lifecycle._zalo_find_rover(None, None, "hanoi", rover_items=rovers, device_items=devices)
            with self.assertRaisesRegex(ValueError, "Có phải bạn muốn"):
                await lifecycle._zalo_find_rover(None, None, "rover03", rover_items=rovers, device_items=[])

        asyncio.run(lookup())

    def test_traffic_config_summary_never_includes_password_values(self):
        device = SimpleNamespace(
            serial="S1", name="Base", bps=99, ntrip_status={"server1": {"bps": "2048"}},
            base_config={"base_setup_method": "FIXED_LLA", "coords": {"lat": 21, "lon": 105, "alt": 10},
                         "accuracy": 0.02, "gnss_options": {"ports": ["USB"], "output_mode": "rtcm_nmea",
                                                               "constellations": {"gps": True, "gal": True}}},
            service_config={"server1_enabled": True, "serverhost1": "caster", "port1": 2101,
                            "mountpoint1": "MP", "username1": "source", "password1": "private-one",
                            "rtcm_enabled": True, "rtcmserver1": "input", "rtcmport1": 2101,
                            "rtcmmountpoint1": "IN", "rtcmusername1": "user", "rtcmpassword1": "private-two"},
        )
        snapshot = {"ntrip_stats": {"rtcm_input_bps": "512"}, "ntrip_status": {"server2": {"bps": 1024}}}
        self.assertEqual(lifecycle._zalo_device_traffic(device, snapshot), {"server1": 2048, "server2": 1024, "total": 3072, "rtcm_input": 512})
        lines = lifecycle._zalo_traffic_lines(device, snapshot)
        self.assertTrue(any("RTCM nhận vào" in line for line in lines))
        summary = lifecycle._zalo_config_summary(device, snapshot)
        self.assertIn("Mật khẩu: Đã thiết lập", summary)
        self.assertNotIn("private-one", summary)
        self.assertNotIn("private-two", summary)
        self.assertIn("GPS, Galileo", summary)

    def test_live_telemetry_merges_sources_without_erasing_valid_satellites(self):
        mqtt = {"S1": {"nmea_data": {"satellites": [{"id": 1}], "gga": {"quality": 4}}, "status": "online"}}
        runtime = {"s1": {"nmea_data": {"satellites": [], "gga": {"satellites": 8}}, "bps": 100}}
        with patch.object(lifecycle.mqtt_handler, "device_telemetry_cache", mqtt), \
             patch.object(lifecycle, "latest_device_telemetry_cache", runtime):
            snapshot = lifecycle._zalo_live_telemetry("S1")
        self.assertEqual(snapshot["status"], "online")
        self.assertEqual(snapshot["bps"], 100)
        self.assertEqual(snapshot["nmea_data"]["satellites"], [{"id": 1}])
        self.assertEqual(snapshot["nmea_data"]["gga"], {"satellites": 8})

    def test_satellite_summary_prefers_fresh_rtcm_and_falls_back_cleanly(self):
        snapshot = {
            "rtcm_signal_data": {"updated_at_ms": 100_000, "satellites": [
                {"id": 1, "system": "gps", "snr": 30, "isTracking": True},
                {"id": 2, "system": "galileo", "snr": 0, "isTracking": False},
            ]},
            "nmea_data": {"satellites": [{"id": "fallback", "system": "beidou"}], "gga": {"satellites": 1}},
        }
        with patch("app.lifecycle.time.time", return_value=100):
            lines = lifecycle._zalo_satellite_summary(snapshot)
            stale = lifecycle._zalo_satellite_summary({"rtcm_signal_data": {"updated_at_ms": 1, "satellites": [{"id": 3}]}, "nmea_data": {"satellites": [{"id": 4, "system": "qzss"}]}})
        self.assertIn("1 vệ tinh", lines[1])
        self.assertTrue(any("GPS (Mỹ): 1" in line for line in lines))
        self.assertTrue(any("QZSS (Nhật Bản): 1" in line for line in stale))
        self.assertEqual(lifecycle._zalo_satellite_summary({}), ["🛰️ Vệ tinh: chưa nhận được dữ liệu trực tiếp."])

    def test_search_keys_strip_accents_and_empty_inputs(self):
        self.assertEqual(lifecycle._zalo_search_key("Đài Trạm HN-01"), "daitramhn01")
        self.assertEqual(lifecycle._zalo_search_needles("Xem trạm Đài Trạm HN-01"), {"xemtramdaitramhn01", "dai", "hn01"})
        self.assertEqual(lifecycle._zalo_search_needles("menu"), {"menu"})

    def test_safe_config_and_config_lines_cover_missing_and_supported_values(self):
        self.assertEqual(lifecycle._zalo_safe_config(None), {})
        self.assertEqual(lifecycle._zalo_safe_config({"Password": "secret", "password_hint": "example", "host": "caster"}), {
            "Password": "<redacted>", "password_hint": "<redacted>", "host": "caster",
        })
        device = SimpleNamespace(name="", serial="S1")
        lines = lifecycle._zalo_base_config_lines(
            device,
            {"base_setup_method": "AUTO_CORS", "accuracy": "0.01"},
            {"lat": 21.0, "lon": 105.0, "alt": 4},
            {"ports": ["UART1", "", "USB"], "output_mode": "rtcm_only"},
            {"gps": True, "glo": True, "sbas": True},
        )
        self.assertTrue(any("Chế độ: AUTO_CORS" in line for line in lines))
        self.assertTrue(any("Cổng nhận dữ liệu: UART1, USB" in line for line in lines))
        self.assertTrue(any("Hệ vệ tinh bật: GPS, GLONASS, SBAS" in line for line in lines))
        self.assertEqual(lifecycle._zalo_yes_no(0), "Không")
        self.assertEqual(lifecycle._zalo_stream_mode(False), "Luôn truyền dữ liệu")

    def test_traffic_parsing_falls_back_on_invalid_values_and_omits_zero_rtcm(self):
        device = SimpleNamespace(ntrip_status={"server1": {"bps": "bad"}}, bps="bad")
        snapshot = {
            "ntrip_stats": {"server1_bps": "bad", "server2_bps": "2", "rtcm_input_bps": "bad", "rtcm_in_bps": "5"},
            "ntrip_status": {"server1": {"bps": "3"}},
        }
        traffic = lifecycle._zalo_device_traffic(device, snapshot)
        self.assertEqual(traffic, {"server1": 3, "server2": 2, "total": 5, "rtcm_input": 0})
        self.assertFalse(any("RTCM nhận vào" in line for line in lifecycle._zalo_traffic_lines(device, snapshot)))
        valid_rtcm = lifecycle._zalo_device_traffic(device, {"ntrip_stats": {"rtcm_in_bps": "5"}})
        self.assertEqual(valid_rtcm["rtcm_input"], 5)
        no_traffic = lifecycle._zalo_traffic_lines(SimpleNamespace(ntrip_status={}, bps=0), {})
        self.assertEqual(len(no_traffic), 4)
        self.assertEqual(lifecycle._zalo_device_traffic(SimpleNamespace(ntrip_status={}, bps="bad"), {"bps": "bad"})["total"], 0)

    def test_live_cache_lookup_and_merge_preserve_satellites(self):
        self.assertEqual(lifecycle._zalo_cache_value({"S1": {"status": "online"}}, "S1"), {"status": "online"})
        self.assertEqual(lifecycle._zalo_cache_value({"s1": {"status": "online"}}, "S1"), {"status": "online"})
        self.assertEqual(lifecycle._zalo_cache_value({"s1": "invalid"}, "S1"), {})
        snapshot, nmea = {"status": "old"}, {"satellites": [{"id": 1}], "gga": {"quality": 1}}
        lifecycle._zalo_merge_live_source(snapshot, nmea, {"status": "new", "nmea_data": {"satellites": [], "gga": {"quality": 4}}})
        self.assertEqual(snapshot["status"], "new")
        self.assertEqual(nmea, {"satellites": [{"id": 1}], "gga": {"quality": 4}})

    def test_satellite_freshness_grouping_and_fallbacks(self):
        fresh = lifecycle._zalo_fresh_rtcm_satellites(
            {"active": {"lastSeen": 95_000}, "expired": {"lastSeen": 1}, "bad": "not-an-object"},
            100_000, 100_000,
        )
        self.assertEqual(fresh, [{"lastSeen": 95_000}])
        grouped, active = lifecycle._zalo_group_satellites([
            {"id": "g1", "system": "gps", "snr": 25, "isTracking": True},
            {"id": "b1", "navSystem": "BEIDOU"},
            {"id": "zero", "system": "qzss", "snr": 0},
            {"id": "mystery", "talker": "xx", "snr": 5},
            "invalid",
        ])
        self.assertEqual(len(active), 3)
        lines = lifecycle._zalo_satellite_lines(grouped, 3, 1)
        self.assertIn("• GPS (Mỹ): 1", lines)
        self.assertIn("• BeiDou (Trung Quốc): 1", lines)
        self.assertIn("• XX: 1", lines)
        self.assertEqual(lifecycle._zalo_satellite_summary({"satellites": [{"id": 1, "isTracking": True}]} )[1], "• Đang thu tín hiệu: 1 vệ tinh")

    def test_selected_binding_scope_limits_devices_and_rovers_by_serial_or_mountpoint(self):
        device_a = SimpleNamespace(serial="S1", service_config={"mountpoint1": "A"})
        device_b = SimpleNamespace(serial="S2", service_config={"mountpoint2": "B"})
        rovers = [
            SimpleNamespace(username="by-serial", base_serial="S1", mountpoints=""),
            SimpleNamespace(username="by-mount", base_serial="", mountpoints="X; B"),
            SimpleNamespace(username="hidden", base_serial="S3", mountpoints="Z"),
        ]
        devices, visible = lifecycle._zalo_visible_scope(
            None, {"station_scope_mode": "selected", "allowed_bases": ["S2"]}, [device_a, device_b], rovers,
        )
        self.assertEqual(devices, [device_b])
        self.assertEqual([rover.username for rover in visible], ["by-mount"])
        unchanged = lifecycle._zalo_visible_scope(SimpleNamespace(id=1), {}, [device_a], rovers)
        self.assertEqual(unchanged, ([device_a], rovers))
        self.assertEqual(lifecycle._zalo_visible_scope(None, {"station_scope_mode": "none"}, [device_a], rovers), ([], []))

    def test_smart_search_scoring_resolves_unique_target_and_handles_ties(self):
        station = SimpleNamespace(name="PT Ha Noi", serial="100000000001")
        rover = SimpleNamespace(username="field-01")
        self.assertGreater(lifecycle._zalo_smart_search_station_score(station, {"hanoi", "100000000001"}), 0)
        self.assertGreater(lifecycle._zalo_smart_search_rover_score(rover, {"field01"}), 0)
        self.assertEqual(lifecycle._zalo_top_unique_score([]), (None, -1))
        self.assertEqual(lifecycle._zalo_top_unique_score([(station, 1), (rover, 1)]), (None, 1))
        self.assertIsNone(lifecycle._zalo_smart_search_winner([(station, 1), (rover, 1)], []))
        context = SimpleNamespace(visible_devices=[station], visible_rovers=[rover], can_view_rovers=True)
        payload = {"query": "100000000001"}
        self.assertEqual(lifecycle._zalo_resolve_smart_search(context, payload), "station")
        self.assertEqual(payload["station"], station.serial)
        self.assertIn("/rovers", lifecycle._zalo_smart_search_fallback("unknown", [], [], True)["message"])
        choices = lifecycle._zalo_smart_search_fallback("station", [(station, 10)], [(rover, 4)], True)
        self.assertIn("trạm PT Ha Noi", choices["message"])
        self.assertIn("rover field-01", choices["message"])


class LifecycleAsyncTests(unittest.IsolatedAsyncioTestCase):
    async def test_zalo_admin_dispatch_handles_direct_smart_search_sync_async_and_unknown_actions(self):
        context = SimpleNamespace()
        with patch.object(lifecycle, "_zalo_resolve_smart_search", return_value={"message": "no match"}):
            self.assertEqual(
                await lifecycle._zalo_dispatch_admin_action("smart_search", {"query": "unknown"}, context),
                {"message": "no match"},
            )

        handler = AsyncMock(return_value={"status": "ok"})
        with patch.object(lifecycle, "_zalo_resolve_smart_search", return_value="overview"), \
             patch.object(lifecycle, "_ZALO_ADMIN_ACTION_HANDLERS", {"overview": handler}):
            self.assertEqual(await lifecycle._zalo_dispatch_admin_action("smart_search", {"query": "station"}, context), {"status": "ok"})
        handler.assert_awaited_once_with(context, {"query": "station"})

        with patch.object(lifecycle, "_ZALO_ADMIN_ACTION_HANDLERS", {"overview": lambda *_: "sync result"}):
            self.assertEqual(await lifecycle._zalo_dispatch_admin_action("overview", {}, context), "sync result")
        with self.assertRaisesRegex(ValueError, "không được hỗ trợ"):
            await lifecycle._zalo_dispatch_admin_action("unknown", {}, context)

    async def test_zalo_admin_config_update_rejects_unknown_keys_and_waits_for_agent_sync(self):
        device = SimpleNamespace(serial="S1", name="Base", service_config={"server1_enabled": True})
        context = SimpleNamespace(visible_devices=[device], devices_db=SimpleNamespace(refresh=AsyncMock()),
                                  execution_user=SimpleNamespace(username="admin", id=1))
        with self.assertRaisesRegex(ValueError, "Config key không hợp lệ"):
            await lifecycle._zalo_admin_config_set(context, {"station": "S1", "changes": {"not_a_field": "x"}})

        with patch.object(lifecycle, "configure_service_endpoint", AsyncMock()) as configure, \
             patch("app.mqtt.device_sync_cache", {"S1_service_config": {"server1_enabled": True}}), \
             patch("app.mqtt._compare_configs", return_value=(True, [])), \
             patch.object(lifecycle.asyncio, "sleep", AsyncMock()):
            result = await lifecycle._zalo_admin_config_set(
                context, {"station": "S1", "changes": {"reconnectioninterval": "15"}}
            )
        self.assertIn("đồng bộ thành công", result["message"])
        self.assertEqual(configure.await_args.args[0], "S1")
        self.assertEqual(configure.await_args.args[1].reconnectioninterval, 15)
        context.devices_db.refresh.assert_awaited_once_with(device)

    async def test_zalo_station_lock_unlock_and_reset_use_visible_device(self):
        device = SimpleNamespace(serial="S1", name="Base")
        context = SimpleNamespace(
            visible_devices=[device], devices_db=object(), execution_user=object()
        )
        with patch.object(lifecycle, "lock_device", AsyncMock()) as lock, \
             patch.object(lifecycle, "unlock_device", AsyncMock()) as unlock, \
             patch.object(lifecycle, "reset_pi_device", AsyncMock()) as reset:
            locked = await lifecycle._zalo_admin_station_lock(context, {"station": "S1"})
            unlocked = await lifecycle._zalo_admin_station_unlock(context, {"station": "Base"})
            reset_result = await lifecycle._zalo_admin_station_reset(context, {"station": "S1"})

        expected = ("S1", context.devices_db, context.execution_user)
        lock.assert_awaited_once_with(*expected)
        unlock.assert_awaited_once_with(*expected)
        reset.assert_awaited_once_with(*expected)
        self.assertIn("đã khóa", locked["message"].lower())
        self.assertIn("đã mở khóa", unlocked["message"].lower())
        self.assertIn("đã gửi lệnh reset", reset_result["message"].lower())

    async def test_zalo_station_delete_requires_exact_identifier_and_clears_caches(self):
        device = SimpleNamespace(serial="S1", name="Base")
        context = SimpleNamespace(
            visible_devices=[device], devices_db=object(), execution_user=object()
        )
        latest_cache = {"S1": {"bps": 1}}
        mqtt_cache = {"S1": {"bps": 1}}
        delete = AsyncMock()

        with patch.object(lifecycle, "delete_device_from_list", delete), \
             patch.object(lifecycle, "latest_device_telemetry_cache", latest_cache), \
             patch.object(lifecycle.mqtt_handler, "device_telemetry_cache", mqtt_cache):
            with self.assertRaisesRegex(ValueError, "nhập chính xác"):
                await lifecycle._zalo_admin_station_delete(context, {"station": "Bas"})
            delete.assert_not_awaited()

            result = await lifecycle._zalo_admin_station_delete(context, {"station": "Base"})
            self.assertIn("Đã xóa trạm Base (S1)", result["message"])
            self.assertNotIn("S1", latest_cache)
            self.assertNotIn("S1", mqtt_cache)
            await lifecycle._zalo_admin_station_delete(context, {"station": "s1"})

        self.assertEqual(delete.await_count, 2)

    async def test_zalo_rover_actions_use_visible_context_and_validate_fields(self):
        device = SimpleNamespace(serial="S1", name="Base", service_config={
            "server1_enabled": True, "mountpoint1": "MP1",
        })
        context = SimpleNamespace(
            visible_devices=[device], visible_rovers=[SimpleNamespace(id=8, username="R1")],
            auth_db=object(), devices_db=object(), execution_user=SimpleNamespace(id=1),
        )
        with patch.object(lifecycle, "create_multi_base_rover", AsyncMock(return_value=SimpleNamespace(username="R2"))) as create, \
             patch.object(lifecycle.crud, "log_system_event", AsyncMock()):
            result = await lifecycle._zalo_admin_rover_create(context, {
                "station": "S1", "username": "R2", "password": "preserved", "expiry_days": "30",
            })
        self.assertIn("R2", result["message"])
        self.assertEqual(create.await_args.args[0].selected_serials, ["S1"])
        self.assertEqual(create.await_args.args[0].mountpoint_override, "MP1")

        with self.assertRaisesRegex(ValueError, "Rover key không hợp lệ"):
            await lifecycle._zalo_admin_rover_update(context, {"username": "R1", "changes": {"unknown": 1}})

        with patch("app.routers.devices.update_rover", AsyncMock(return_value=SimpleNamespace(username="R1"))) as update, \
             patch.object(lifecycle.crud, "log_system_event", AsyncMock()):
            result = await lifecycle._zalo_admin_rover_update(context, {
                "username": "R1", "changes": {"selected_serials": "S1, S2", "max_connections": "2"},
            })
        self.assertIn("R1", result["message"])
        self.assertEqual(update.await_args.args[1].selected_serials, ["S1", "S2"])
        self.assertEqual(update.await_args.args[1].max_connections, 2)

    async def test_device_and_alert_loaders_return_safe_empty_results_without_admin(self):
        auth_db = SimpleNamespace()
        devices_db = SimpleNamespace()
        user = SimpleNamespace(id=1)

        @asynccontextmanager
        async def auth_scope():
            yield auth_db

        @asynccontextmanager
        async def device_scope():
            yield devices_db

        with patch("app.lifecycle.auth_session_scope", auth_scope), \
             patch("app.lifecycle.device_session_scope", device_scope), \
             patch("app.lifecycle.crud.get_user_by_username", AsyncMock(return_value=None)):
            self.assertEqual(await lifecycle._zalo_get_devices(), [])
            self.assertEqual(await lifecycle._zalo_get_alerts(), [])

        device = SimpleNamespace(serial="S1", name="Base", status="online", latest_throughput_bps=10, latitude=21, longitude=105, mountpoint="MP")
        with patch("app.lifecycle.auth_session_scope", auth_scope), \
             patch("app.lifecycle.device_session_scope", device_scope), \
             patch("app.lifecycle.crud.get_user_by_username", AsyncMock(return_value=user)), \
             patch("app.lifecycle._ops_visible_devices", AsyncMock(return_value=[device])), \
             patch("app.lifecycle._build_ops_alerts", AsyncMock(return_value=[{"title": "Alert"}])):
            self.assertEqual((await lifecycle._zalo_get_devices())[0]["serial"], "S1")
            self.assertEqual(await lifecycle._zalo_get_alerts(), [{"title": "Alert"}])

    async def test_private_binding_scopes_include_only_active_user_resources(self):
        bindings = [SimpleNamespace(id=1, user_id=7), SimpleNamespace(id=2, user_id=8), SimpleNamespace(id=3, user_id=None)]
        auth_db = SimpleNamespace(
            execute=AsyncMock(return_value=SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: bindings))),
            get=AsyncMock(side_effect=[SimpleNamespace(is_active=True), SimpleNamespace(is_active=False)]),
        )
        devices_db = SimpleNamespace()

        @asynccontextmanager
        async def auth_scope():
            yield auth_db

        @asynccontextmanager
        async def device_scope():
            yield devices_db

        with patch("app.lifecycle.auth_session_scope", auth_scope), \
             patch("app.lifecycle.device_session_scope", device_scope), \
             patch("app.lifecycle._ops_visible_devices", AsyncMock(return_value=[SimpleNamespace(serial=" S1 ", name="Base")])), \
             patch("app.lifecycle._ops_visible_rovers", AsyncMock(return_value=[SimpleNamespace(username="Rover")])):
            self.assertEqual(await lifecycle._zalo_get_binding_scopes(), {1: {"s1", "base", "rover"}, 2: set(), 3: set()})

    async def test_heartbeat_timeout_only_marks_accepted_stale_devices_offline(self):
        fresh_devices = [
            SimpleNamespace(serial="accepted", status="online", timestamp=10, bps=12, ntrip_connected=True),
            SimpleNamespace(serial="fresh", status="online", timestamp=190, bps=10, ntrip_connected=True),
            SimpleNamespace(serial="rejected", status="online", timestamp=10, bps=20, ntrip_connected=True),
        ]
        decisions = [SimpleNamespace(accepted=True, payload={"source": "heartbeat"}), SimpleNamespace(accepted=False, payload=None)]
        with patch.object(lifecycle.status_reconciler, "is_fresh", AsyncMock(side_effect=[False, True, False])), \
             patch.object(lifecycle.status_reconciler, "accept_offline", AsyncMock(side_effect=decisions)) as accept:
            accepted, payloads = await lifecycle._accept_heartbeat_timeouts(fresh_devices, 200, 180)
        self.assertEqual(accepted, [fresh_devices[0]])
        self.assertEqual(payloads, {"accepted": {"source": "heartbeat"}})
        self.assertEqual((fresh_devices[0].status, fresh_devices[0].offline_since, fresh_devices[0].bps, fresh_devices[0].ntrip_connected), ("offline", 190, 0, False))
        self.assertEqual(accept.await_count, 2)

    async def test_admin_views_filter_and_redact_stations_rovers_and_alerts(self):
        devices = [SimpleNamespace(
            name=f"Station {index:02}", serial=f"S{index:02}", status="offline" if index == 0 else "online",
            ntrip_status={}, bps=1024, base_config={"coords": {}},
            service_config={"mountpoint1": "MP", "password1": "must-not-leak"},
            detected_chip_type="Ublox", is_synced=True, base_coords=None,
        ) for index in range(31)]
        rovers = [SimpleNamespace(username=f"rover{index:02}", is_active=index % 2 == 0,
                                  mountpoints="MP", max_connections=1) for index in range(31)]
        context = SimpleNamespace(
            visible_devices=devices, visible_rovers=rovers, can_view_rovers=True,
            auth_db=object(), devices_db=object(), execution_user=object(),
        )
        listed = lifecycle._zalo_admin_stations(context, {})["message"].splitlines()
        self.assertIn("📡 TRẠM (31)", listed[0])
        self.assertIn("… Gõ /stations", listed[-1])
        self.assertEqual(lifecycle._zalo_admin_stations(context, {"query": "missing"})["message"], "Không tìm thấy trạm.")
        rover_list = lifecycle._zalo_admin_rovers(context, {})["message"].splitlines()
        self.assertEqual(rover_list[0], "🛰️ ROVER (31)")
        self.assertIn("… Gõ /rovers", rover_list[-1])
        self.assertEqual(lifecycle._zalo_admin_rovers(context, {"query": "missing"})["message"], "Không tìm thấy rover.")

        with patch.object(lifecycle, "_zalo_live_telemetry", return_value={"bps": 2048, "nmea_data": {"gga": {"latitude": 21, "longitude": 105, "altitude": 12}}}):
            overview = lifecycle._zalo_admin_overview(context, {})["message"]
            station = await lifecycle._zalo_admin_station(context, {"station": "S00"})
            editor = await lifecycle._zalo_admin_config_edit_context(context, {"station": "S00"})
        self.assertIn("🟢 Online: 30/31", overview)
        self.assertIn("🛰️ Rover được xem: 31", overview)
        self.assertIn("Vĩ độ (Lat): 21", station["message"])
        self.assertIn("Ngoại tuyến", station["message"])
        self.assertNotIn("must-not-leak", station["message"])
        self.assertEqual(editor["current"]["password1"], "<redacted>")
        self.assertEqual(station["context_target"], "S00")

        with patch.object(lifecycle, "_build_ops_alerts", AsyncMock(return_value=[
            {"device_name": f"Station {index}", "title": f"Alert {index}"} for index in range(31)
        ])) as build_alerts:
            alerts = await lifecycle._zalo_admin_alerts(context, {})
        self.assertEqual(len(alerts["message"].splitlines()), 31)
        self.assertEqual(build_alerts.await_args.kwargs["devices"], devices)

    async def test_rover_mountpoint_inventory_and_live_placement_are_bounded_to_context(self):
        context = SimpleNamespace(visible_devices=[
            SimpleNamespace(service_config={"mountpoint1": "MP1", "mountpoint2": "MP2"}),
            SimpleNamespace(service_config=None),
        ], execution_user=object())
        with patch.object(lifecycle, "get_admin_caster_sources", AsyncMock(return_value={"all": [
            {"mountpoint": "MP2"}, {"mountpoint": "MP3"}, {"mountpoint": " "},
        ]})):
            self.assertEqual(await lifecycle._zalo_available_rover_mountpoints(context), {"MP1", "MP2", "MP3"})
        with patch.object(lifecycle, "get_admin_caster_sources", AsyncMock(side_effect=RuntimeError("offline"))):
            self.assertEqual(await lifecycle._zalo_available_rover_mountpoints(context), {"MP1", "MP2"})

        hosts, mountpoints = set(), set()
        lifecycle._zalo_rover_cache_placement({"host": "caster-1", "users": [
            {"username": "Rover", "mountpoints": "MP1, MP2"}, {"username": "other", "mountpoints": ["MP3"]},
        ]}, "rover", hosts, mountpoints)
        self.assertEqual(hosts, {"caster-1"})
        self.assertEqual(mountpoints, {"MP1", "MP2"})
        with patch.object(lifecycle, "_get_all_caster_cache", AsyncMock(return_value={
            "one": {"host": "caster-2", "users": [{"username": "rover", "mountpoints": ["MP3"]}]},
        })):
            self.assertEqual(await lifecycle._zalo_live_rover_placement("rover"), ({"caster-2"}, {"MP3"}))


class LifecycleRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_zalo_context_rechecks_permissions_and_applies_group_scope(self):
        service_admin = SimpleNamespace(id=1)
        auth_db, devices_db = SimpleNamespace(get=AsyncMock()), SimpleNamespace()
        device_a = SimpleNamespace(serial="S1", name="One", service_config={"mountpoint1": "MP1"})
        device_b = SimpleNamespace(serial="S2", name="Two", service_config={"mountpoint2": "MP2"})
        rover_a = SimpleNamespace(username="rover-a", base_serial="S1", mountpoints="")
        rover_b = SimpleNamespace(username="rover-b", base_serial="", mountpoints="MP2;MP3")
        with patch.object(lifecycle.auth, "get_user_permissions", return_value={auth.Permission.VIEW_DEVICES, auth.Permission.MANAGE_CASTER}), \
             patch.object(lifecycle, "_ops_visible_devices", AsyncMock(return_value=[device_a, device_b])), \
             patch.object(lifecycle, "_ops_visible_rovers", AsyncMock(return_value=[rover_a, rover_b])):
            context = await lifecycle._zalo_admin_context(
                auth_db, devices_db, service_admin,
                {"station_scope_mode": "selected", "allowed_bases": ["S2"]},
                auth.Permission.VIEW_DEVICES,
                {auth.Permission.MANAGE_CASTER},
            )
        self.assertEqual(context.execution_user, service_admin)
        self.assertEqual(context.visible_devices, [device_b])
        self.assertEqual(context.visible_rovers, [rover_b])
        self.assertTrue(context.can_view_rovers)

        auth_db.get.return_value = SimpleNamespace(is_active=False)
        with self.assertRaisesRegex(PermissionError, "vô hiệu hóa"):
            await lifecycle._zalo_admin_context(
                auth_db, devices_db, service_admin,
                {"actor_user_id": 7}, auth.Permission.VIEW_DEVICES, set(),
            )

    async def test_zalo_context_rejects_stale_user_permission_and_write_feature_flag(self):
        service_admin = SimpleNamespace(id=1)
        actor = SimpleNamespace(id=7, is_active=True, role=auth.Role.VIEWER)
        auth_db, devices_db = SimpleNamespace(get=AsyncMock(return_value=actor)), SimpleNamespace()
        with patch.object(lifecycle.auth, "get_user_permissions", return_value=set()), \
             patch.object(lifecycle, "_ops_visible_devices", AsyncMock()) as visible:
            with self.assertRaisesRegex(PermissionError, "không còn quyền"):
                await lifecycle._zalo_admin_context(
                    auth_db, devices_db, service_admin, {"actor_user_id": 7},
                    auth.Permission.EDIT_SERVICE_CONFIG, {auth.Permission.EDIT_SERVICE_CONFIG},
                )
        visible.assert_not_awaited()
        with self.assertRaisesRegex(PermissionError, "không còn quyền"):
            lifecycle._zalo_validate_action_permissions("overview", {"permissions": []})
        with patch.object(lifecycle.settings, "ZALO_ENABLE_WRITE_ACTIONS", False):
            with self.assertRaisesRegex(PermissionError, "đang bị tắt"):
                lifecycle._zalo_validate_action_permissions(
                    "config_set", {"permissions": [auth.Permission.EDIT_SERVICE_CONFIG]}
                )

    async def test_initialize_runtime_checks_databases_and_runs_optional_bootstrap(self):
        connection = SimpleNamespace(execute=AsyncMock())

        @asynccontextmanager
        async def transaction():
            yield connection

        auth_db, device_db = SimpleNamespace(), SimpleNamespace()

        @asynccontextmanager
        async def auth_scope():
            yield auth_db

        @asynccontextmanager
        async def device_scope():
            yield device_db

        with patch.object(lifecycle, "engine", SimpleNamespace(begin=transaction)), \
             patch.object(lifecycle, "auth_engine", SimpleNamespace(begin=transaction)), \
             patch.object(lifecycle, "ensure_device_runtime_columns", AsyncMock()) as device_columns, \
             patch.object(lifecycle, "ensure_auth_zalo_runtime_columns", AsyncMock()) as auth_columns, \
             patch.object(lifecycle, "auth_session_scope", auth_scope), \
             patch.object(lifecycle, "device_session_scope", device_scope), \
             patch.object(lifecycle.crud, "get_user_by_username", AsyncMock(return_value=None)), \
             patch.object(lifecycle.auth, "sync_auth_session_cache", AsyncMock()) as sync_cache, \
             patch.object(lifecycle.crud, "cleanup_ghost_devices", AsyncMock(return_value=0)) as cleanup, \
             patch.object(lifecycle.settings, "ADMIN_USERNAME", "admin"), \
             patch.object(lifecycle.settings, "ADMIN_PASSWORD", ""):
            await lifecycle._initialize_runtime()

        self.assertEqual(connection.execute.await_count, 2)
        device_columns.assert_awaited_once()
        auth_columns.assert_awaited_once()
        sync_cache.assert_awaited_once_with(auth_db)
        cleanup.assert_awaited_once_with(device_db)

    async def test_initialize_runtime_raises_when_database_probe_fails(self):
        @asynccontextmanager
        async def transaction():
            raise RuntimeError("database unavailable")
            yield None

        with patch.object(lifecycle, "engine", SimpleNamespace(begin=transaction)), \
             patch.object(lifecycle, "auth_engine", SimpleNamespace(begin=transaction)), \
             patch.object(lifecycle, "ensure_device_runtime_columns", AsyncMock()) as ensure:
            with self.assertRaisesRegex(RuntimeError, "database unavailable"):
                await lifecycle._initialize_runtime()
        ensure.assert_not_awaited()

    async def test_start_background_services_wires_callbacks_and_tracks_tasks(self):
        tasks = []
        created = []

        def close_coroutine(coro):
            coro.close()
            task = object()
            created.append(task)
            return task

        async def auth_scope_sync(restore_application):
            return None

        with patch.object(lifecycle.mqtt_handler, "set_external_command_handler") as external, \
             patch.object(lifecycle.mqtt_handler, "set_status_broadcast_handler") as broadcast, \
             patch.object(lifecycle.mqtt_handler, "start_mqtt_loop") as start_mqtt, \
             patch.object(lifecycle, "PI_INGEST_WORKER_COUNT", 1), \
             patch.object(lifecycle.asyncio, "create_task", side_effect=close_coroutine), \
             patch.object(lifecycle.redis_client, "connect", AsyncMock()) as redis_connect, \
             patch("app.nginx_security.sync_security_bans", AsyncMock(side_effect=auth_scope_sync)) as sync_bans, \
             patch("app.nginx_security.nginx_security.enabled", False), \
             patch.object(lifecycle, "_configure_zalo_bots") as configure_bots, \
             patch.object(lifecycle.settings, "ENABLE_ZALO_BOT", False):
            await lifecycle._start_background_services(tasks)

        external.assert_called_once_with(lifecycle.handle_ntrip_mqtt_command)
        broadcast.assert_called_once_with(lifecycle.enqueue_ui_broadcast)
        start_mqtt.assert_called_once()
        redis_connect.assert_awaited_once()
        sync_bans.assert_awaited_once_with(restore_application=True)
        configure_bots.assert_called_once()
        self.assertEqual(tasks, created)
        self.assertGreaterEqual(len(tasks), 12)

    async def test_shutdown_runtime_stops_services_and_disposes_databases(self):
        db = SimpleNamespace(execute=AsyncMock(), commit=AsyncMock())

        @asynccontextmanager
        async def device_scope():
            yield db

        with patch.object(lifecycle.settings, "ENABLE_ZALO_BOT", False), \
             patch.object(lifecycle.redis_client, "disconnect", AsyncMock()) as redis_disconnect, \
             patch.object(lifecycle.mqtt_handler, "stop_mqtt_loop") as stop_mqtt, \
             patch.object(lifecycle.asyncio, "sleep", AsyncMock()), \
             patch.object(lifecycle, "device_session_scope", device_scope), \
             patch.object(lifecycle, "engine", SimpleNamespace(dispose=AsyncMock())) as engine, \
             patch.object(lifecycle, "auth_engine", SimpleNamespace(dispose=AsyncMock())) as auth_engine:
            await lifecycle._shutdown_runtime([])

        redis_disconnect.assert_awaited_once()
        stop_mqtt.assert_called_once()
        db.execute.assert_awaited_once()
        db.commit.assert_awaited_once()
        engine.dispose.assert_awaited_once()
        auth_engine.dispose.assert_awaited_once()


class HeartbeatRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_single_heartbeat_check_skips_database_write_without_stale_devices(self):
        result = SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: []))
        db = SimpleNamespace(execute=AsyncMock(return_value=result), commit=AsyncMock())

        @asynccontextmanager
        async def device_scope():
            yield db

        with patch.object(lifecycle, "device_session_scope", device_scope), patch.object(
            lifecycle, "_accept_heartbeat_timeouts", AsyncMock()
        ) as accept, patch.object(lifecycle, "_broadcast_heartbeat_timeouts", AsyncMock()) as broadcast:
            await lifecycle._check_device_heartbeats_once()

        db.execute.assert_awaited_once()
        db.commit.assert_not_awaited()
        accept.assert_not_awaited()
        broadcast.assert_not_awaited()

    async def test_single_heartbeat_check_commits_and_broadcasts_accepted_timeouts(self):
        device = SimpleNamespace(serial="station")
        result = SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: [device]))
        db = SimpleNamespace(execute=AsyncMock(return_value=result), commit=AsyncMock())
        payloads = {"station": {"status": "offline"}}

        @asynccontextmanager
        async def device_scope():
            yield db

        with patch.object(lifecycle, "device_session_scope", device_scope), patch.object(
            lifecycle, "_accept_heartbeat_timeouts", AsyncMock(return_value=([device], payloads))
        ), patch.object(lifecycle, "_broadcast_heartbeat_timeouts", AsyncMock()) as broadcast:
            await lifecycle._check_device_heartbeats_once()

        db.commit.assert_awaited_once()
        broadcast.assert_awaited_once_with([device], payloads)

    async def test_heartbeat_retry_waits_between_transient_failures(self):
        class StopLoop(Exception):
            pass

        sleep = AsyncMock(side_effect=[None, None, StopLoop()])
        check = AsyncMock(side_effect=[RuntimeError("transient"), None])
        with patch.object(lifecycle.asyncio, "sleep", sleep), patch.object(
            lifecycle, "_check_device_heartbeats_once", check
        ), patch.object(lifecycle.logger, "exception"):
            with self.assertRaises(StopLoop):
                await lifecycle.check_device_heartbeats_with_retry()

        self.assertEqual([call.args for call in sleep.await_args_list], [(30,), (1,), (30,)])
        self.assertEqual(check.await_count, 2)


class RateLimiterCleanupTests(unittest.IsolatedAsyncioTestCase):
    async def test_periodic_cleanup_tasks_run_and_log_failures_without_ending_service(self):
        from app.monitoring import global_rate_limiter
        from app.security import rate_limiter

        class StopLoop(Exception):
            pass

        cases = (
            (lifecycle.global_rate_limiter_cleanup_task, global_rate_limiter, "cleanup"),
            (lifecycle.security_rate_limiter_cleanup_task, rate_limiter, "cleanup_stale_data"),
        )
        for task, limiter, method_name in cases:
            cleanup = getattr(limiter, method_name)
            for fails in (False, True):
                with self.subTest(task=task.__name__, fails=fails):
                    sleep = AsyncMock(side_effect=[None, StopLoop()])
                    error_log = Mock()
                    with patch.object(lifecycle.asyncio, "sleep", sleep), \
                         patch.object(limiter, method_name, side_effect=RuntimeError("cleanup failed") if fails else None) as operation, \
                         patch.object(lifecycle.logger, "exception", error_log):
                        with self.assertRaises(StopLoop):
                            await task()
                    operation.assert_called_once()
                    self.assertEqual(error_log.call_count, int(fails))


class ZaloVisibilityAndSearchTests(unittest.TestCase):
    def test_unlinked_zalo_scope_filters_stations_and_rovers_by_base_or_mountpoint(self):
        devices = [
            SimpleNamespace(serial="S1", service_config={"mountpoint1": "MP1"}),
            SimpleNamespace(serial="S2", service_config={"mountpoint2": "MP2"}),
        ]
        rovers = [
            SimpleNamespace(base_serial="S1", mountpoints="OTHER"),
            SimpleNamespace(base_serial="S9", mountpoints="MP1; MPX"),
            SimpleNamespace(base_serial="S9", mountpoints="OTHER"),
        ]
        selected_devices, selected_rovers = lifecycle._zalo_visible_scope(
            None, {"station_scope_mode": "selected", "allowed_bases": ["S1"]}, devices, rovers
        )
        self.assertEqual(selected_devices, [devices[0]])
        self.assertEqual(selected_rovers, rovers[:2])

        self.assertEqual(lifecycle._zalo_visible_scope(
            None, {"station_scope_mode": "none"}, devices, rovers
        ), ([], []))
        self.assertEqual(lifecycle._zalo_visible_scope(
            None, {"station_scope_mode": "all"}, devices, rovers
        ), (devices, rovers))
        self.assertEqual(lifecycle._zalo_visible_scope(
            object(), {"station_scope_mode": "none"}, devices, rovers
        ), (devices, rovers))

    def test_zalo_smart_search_selects_unique_matches_and_has_safe_fallbacks(self):
        station = SimpleNamespace(name="Ha Noi Base", serial="S1")
        rover = SimpleNamespace(username="hanoi_rover")
        self.assertEqual(lifecycle._zalo_smart_search_winner([(station, 10)], [(rover, 4)]),
                         ("station", station))
        self.assertEqual(lifecycle._zalo_smart_search_winner([(station, 4)], [(rover, 10)]),
                         ("rover", rover))
        self.assertIsNone(lifecycle._zalo_smart_search_winner(
            [(station, 8), (SimpleNamespace(name="Ha Noi Base", serial="S2"), 8)], []
        ))
        self.assertIsNone(lifecycle._zalo_smart_search_winner([], []))

        tied_station_a = SimpleNamespace(name="Base A", serial="S1")
        tied_station_b = SimpleNamespace(name="Base B", serial="S2")
        tied_rover_a = SimpleNamespace(username="field-01")
        tied_rover_b = SimpleNamespace(username="field-02")
        self.assertEqual(
            lifecycle._zalo_smart_search_winner(
                [(tied_station_a, 8), (tied_station_b, 8)], [(rover, 8)]
            ),
            ("rover", rover),
        )
        self.assertEqual(
            lifecycle._zalo_smart_search_winner(
                [(station, 8)], [(tied_rover_a, 8), (tied_rover_b, 8)]
            ),
            ("station", station),
        )
        self.assertIsNone(lifecycle._zalo_smart_search_winner([(station, 8)], [(rover, 8)]))

        context = SimpleNamespace(visible_devices=[station], visible_rovers=[rover], can_view_rovers=True)
        station_request = {"query": "xem Ha Noi Base"}
        self.assertEqual(lifecycle._zalo_resolve_smart_search(context, station_request), "station")
        self.assertEqual(station_request["station"], "S1")
        rover_request = {"query": "hanoi_rover"}
        self.assertEqual(lifecycle._zalo_resolve_smart_search(context, rover_request), "rover")
        self.assertEqual(rover_request["username"], "hanoi_rover")

        many = lifecycle._zalo_smart_search_fallback(
            "hanoi", [(station, 3)], [(rover, 2)], can_view_rovers=True
        )
        self.assertIn("trạm Ha Noi Base", many["message"])
        self.assertIn("rover hanoi_rover", many["message"])
        suggestion = lifecycle._zalo_smart_search_fallback(
            "hanoibaes", [], [], can_view_rovers=True,
            suggestion_devices=[station], suggestion_rovers=[rover],
        )
        self.assertIn("Có phải bạn muốn", suggestion["message"])
        not_found = lifecycle._zalo_resolve_smart_search(
            context, {"query": "hanoibaes"}
        )
        self.assertIn("Ha Noi Base", not_found["message"])
        stations_only = lifecycle._zalo_smart_search_fallback("unknown", [], [], can_view_rovers=False)
        self.assertIn("Gõ /stations", stations_only["message"])


if __name__ == "__main__":
    unittest.main()
