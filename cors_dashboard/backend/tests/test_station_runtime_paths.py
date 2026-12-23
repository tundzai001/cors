"""Regression tests for bounded status queues and live station telemetry."""

from contextlib import asynccontextmanager
from types import SimpleNamespace
import asyncio
import json
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from app import station_runtime


class StationStatusBufferTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        station_runtime.pending_ui_status_updates.clear()
        station_runtime.pending_ui_status_event.clear()

    def test_compaction_keeps_live_fields_and_removes_credentials_and_heavy_data(self):
        payload = {
            "serial": "S1", "status": "online", "timestamp": 10,
            "service_config": {"password1": "secret", "mountpoint1": "MP"},
            "base_config": {"lat": 21}, "system_info": {"ram": 10},
            "unknown": "discarded",
        }
        with patch.object(station_runtime, "STATUS_PAYLOAD_COMPACT_ENABLED", True), \
             patch.object(station_runtime, "STATUS_ALLOW_HEAVY_FIELDS", True), \
             patch.object(station_runtime, "STATUS_HEAVY_FIELD_MAX_BYTES", 1000):
            compact = station_runtime._compact_status_payload(payload)
        self.assertEqual(compact["serial"], "S1")
        self.assertEqual(compact["service_config"], {"mountpoint1": "MP"})
        self.assertNotIn("secret", repr(compact))
        self.assertEqual(compact["base_config"], {"lat": 21})
        self.assertNotIn("unknown", compact)

        with patch.object(station_runtime, "STATUS_PAYLOAD_COMPACT_ENABLED", False):
            unbounded = station_runtime._compact_status_payload({"serial": "S1", "service_config": [{"password": "secret"}], "extra": 1})
        self.assertEqual(unbounded["extra"], 1)
        self.assertNotIn("secret", repr(unbounded))

    def test_compaction_rejects_non_object_or_missing_serial_and_caps_heavy_fields(self):
        self.assertIsNone(station_runtime._compact_status_payload(None))
        self.assertIsNone(station_runtime._compact_status_payload({"status": "online"}))
        with patch.object(station_runtime, "STATUS_PAYLOAD_COMPACT_ENABLED", True), \
             patch.object(station_runtime, "STATUS_ALLOW_HEAVY_FIELDS", True), \
             patch.object(station_runtime, "STATUS_HEAVY_FIELD_MAX_BYTES", 4):
            compact = station_runtime._compact_status_payload({"serial": "S1", "base_config": {"lat": 21}, "service_config": {"mountpoint1": "MP"}, "system_info": {"ram": 1}})
        self.assertEqual(compact, {"serial": "S1"})
        self.assertGreater(station_runtime._safe_json_size({"x": 1}), 0)

    def test_status_freshness_uses_revision_then_receive_time(self):
        previous = {"data": {"status_revision": 10, "server_received_at": 100}}
        self.assertTrue(station_runtime._is_stale_status_update({"status_revision": 9, "timestamp": 200}, previous))
        self.assertTrue(station_runtime._is_stale_status_update({"status_revision": 10, "timestamp": 100}, previous))
        self.assertFalse(station_runtime._is_stale_status_update({"status_revision": 11, "timestamp": 50}, previous))
        self.assertFalse(station_runtime._is_stale_status_update({"timestamp": 1}, previous))

    async def test_pending_status_coalesces_per_serial_and_rejects_stale_updates(self):
        with patch("app.station_runtime.mqtt_handler.device_metadata_is_missing", return_value=False):
            self.assertTrue(await station_runtime._enqueue_pending_status_update({"type": "status_update", "serial": "S1", "data": {"serial": "S1", "status_revision": 2, "timestamp": 10}}))
            self.assertTrue(await station_runtime._enqueue_pending_status_update({"type": "status_update", "serial": "S1", "data": {"serial": "S1", "status_revision": 1, "timestamp": 11}}))
            self.assertEqual(station_runtime.pending_ui_status_updates["S1"]["data"]["status_revision"], 2)
            self.assertTrue(await station_runtime._enqueue_pending_status_update({"type": "status_update", "serial": "S1", "data": {"serial": "S1", "status_revision": 3, "timestamp": 8}}))
            self.assertEqual(station_runtime.pending_ui_status_updates["S1"]["data"]["status_revision"], 3)
        self.assertTrue(station_runtime.pending_ui_status_event.is_set())
        self.assertFalse(await station_runtime._enqueue_pending_status_update({"type": "other", "serial": "S2"}))
        self.assertFalse(await station_runtime._enqueue_pending_status_update({"type": "status_update", "data": {}}))
        with patch("app.station_runtime.mqtt_handler.device_metadata_is_missing", return_value=True):
            self.assertTrue(await station_runtime._enqueue_pending_status_update({"type": "status_update", "serial": "missing", "_drop_if_device_missing": True, "data": {}}))
        self.assertNotIn("missing", station_runtime.pending_ui_status_updates)

    async def test_broadcast_queue_drops_oldest_and_keeps_latest(self):
        queue = asyncio.Queue(maxsize=1)
        queue.put_nowait({"serial": "old"})
        before = station_runtime.buffer_metrics["ui_queue_drop_count"]
        with patch.object(station_runtime, "ui_broadcast_queue", queue):
            station_runtime._put_ui_broadcast_with_backpressure({"serial": "new"})
        self.assertEqual(queue.get_nowait(), {"serial": "new"})
        self.assertEqual(station_runtime.buffer_metrics["ui_queue_drop_count"], before + 1)

    async def test_device_update_buffer_coalesces_before_flushing(self):
        buffer = station_runtime.device_update_buffer
        buffer.clear()
        self.addCleanup(buffer.clear)
        with patch.dict(station_runtime.buffer_metrics):
            before = station_runtime.buffer_metrics["total_duplicates_deduped"]
            for update in [
                {"serial": "S1", "status_revision": 1, "timestamp": 10},
                {"status": "invalid"},
                {"serial": "S2", "timestamp": 20},
                {"serial": "S1", "status_revision": 2, "timestamp": 5},
                {"serial": "S2", "timestamp": 19},
            ]:
                station_runtime._buffer_device_update(update)
            self.assertEqual(len(buffer), 2)
            self.assertEqual(station_runtime.buffer_metrics["total_duplicates_deduped"], before + 2)
            batch = await station_runtime._take_device_update_snapshot()
        self.assertCountEqual(batch, [
            {"serial": "S1", "status_revision": 2, "timestamp": 5},
            {"serial": "S2", "timestamp": 20},
        ])
        self.assertFalse(buffer)
        self.assertEqual(await station_runtime._take_device_update_snapshot(), [])

    async def test_device_update_buffer_evicts_oldest_pending_station_at_capacity(self):
        buffer = station_runtime.device_update_buffer
        buffer.clear()
        self.addCleanup(buffer.clear)
        with patch.object(station_runtime, "DEVICE_UPDATE_BUFFER_MAXSIZE", 2), patch.dict(station_runtime.buffer_metrics):
            before = station_runtime.buffer_metrics["device_buffer_drop_count"]
            for serial, timestamp in [("S1", 1), ("S2", 2), ("S1", 3), ("S3", 4)]:
                station_runtime._buffer_device_update({"serial": serial, "timestamp": timestamp})
            self.assertEqual(list(buffer), ["S1", "S3"])
            self.assertEqual(station_runtime.buffer_metrics["device_buffer_drop_count"], before + 1)

    async def test_device_update_persistence_filters_deleted_devices_under_write_lock(self):
        db = SimpleNamespace()
        batch = [{"serial": "S1"}, {"serial": "S2"}]
        with patch.object(station_runtime.mqtt_handler, "device_was_deleted", side_effect=[False, True]), \
             patch.object(station_runtime.crud, "batch_update_devices", AsyncMock()) as persist:
            remaining = await station_runtime._persist_device_update_batch(db, batch)
        self.assertEqual(remaining, [batch[0]])
        persist.assert_awaited_once_with(db, [batch[0]])

        with patch.object(station_runtime.mqtt_handler, "device_was_deleted", return_value=True), \
             patch.object(station_runtime.crud, "batch_update_devices", AsyncMock()) as persist:
            self.assertEqual(await station_runtime._persist_device_update_batch(db, batch), [])
        persist.assert_not_awaited()

    async def test_device_buffer_flush_records_success_and_swallows_database_failure(self):
        batch = [{"serial": "S1"}]
        with patch.object(station_runtime, "_take_device_update_snapshot", AsyncMock(return_value=batch)), \
             patch.object(station_runtime, "_persist_device_update_batch", AsyncMock(return_value=batch)), \
             patch.object(station_runtime, "_record_device_buffer_flush") as record:
            await station_runtime.flush_device_buffer(SimpleNamespace())
        record.assert_called_once_with(1, 1)

        with patch.object(station_runtime, "_take_device_update_snapshot", AsyncMock(return_value=batch)), \
             patch.object(station_runtime, "_persist_device_update_batch", AsyncMock(side_effect=RuntimeError("db"))), \
             patch.object(station_runtime.logger, "exception") as log:
            await station_runtime.flush_device_buffer(SimpleNamespace())
        log.assert_called_once()

        with patch.object(station_runtime, "_take_device_update_snapshot", AsyncMock(return_value=[])), \
             patch.object(station_runtime, "_persist_device_update_batch", AsyncMock()) as persist:
            await station_runtime.flush_device_buffer(SimpleNamespace())
        persist.assert_not_awaited()

    async def test_disconnect_finalization_ignores_replaced_or_deleted_connections(self):
        websocket = object()
        with patch.object(station_runtime.pi_manager, "has_replacement", return_value=True), \
             patch.object(station_runtime.asyncio, "sleep", AsyncMock()) as sleep:
            self.assertFalse(await station_runtime._should_finalize_pi_disconnect("S1", websocket, True))
        sleep.assert_not_awaited()

        with patch.object(station_runtime.pi_manager, "has_replacement", return_value=False), \
             patch.object(station_runtime.mqtt_handler, "device_was_deleted", return_value=False), \
             patch.object(station_runtime.status_reconciler, "has_update_after", AsyncMock(return_value=False)), \
             patch.object(station_runtime.status_reconciler, "current_status", AsyncMock(return_value="online")), \
             patch.object(station_runtime.asyncio, "sleep", AsyncMock()):
            self.assertTrue(await station_runtime._should_finalize_pi_disconnect("S1", websocket, True))

        with patch.object(station_runtime.pi_manager, "has_replacement", return_value=False), \
             patch.object(station_runtime.mqtt_handler, "device_was_deleted", return_value=True), \
             patch.object(station_runtime.asyncio, "sleep", AsyncMock()) as sleep:
            self.assertFalse(await station_runtime._should_finalize_pi_disconnect("S1", websocket, True))
        sleep.assert_not_awaited()


class StationTelemetryTests(unittest.IsolatedAsyncioTestCase):
    async def test_rtcm_payload_normalization_merges_updates_and_prunes_old_data(self):
        self.assertIsNone(station_runtime._parse_rtcm_signal_payload("not-json"))
        self.assertIsNone(station_runtime._parse_rtcm_signal_payload([1, 2]))
        self.assertEqual(station_runtime._parse_rtcm_signal_payload('{"satellites":[]}'), {"satellites": []})
        self.assertIsNone(station_runtime._normalize_rtcm_satellite("bad", 1_000_000, 0))

        normalized = station_runtime._normalize_rtcm_satellite({"system": "GPS", "prn": 3, "lastSeen": 10}, 20_000, 0)
        self.assertEqual(normalized[0], "RTCM:GPS:3")
        self.assertEqual(normalized[1]["lastSeen"], 10_000)
        future = station_runtime._normalize_rtcm_satellite({"id": "future", "lastSeen": 999_999}, 20_000, 0)
        self.assertEqual(future[1]["lastSeen"], 20_000)

        satellite_map = {"expired": {"lastSeen": 1}, "invalid": {"lastSeen": "bad"}}
        with patch("app.station_runtime.mqtt_handler.RTCM_MAX_SATELLITES_PER_UPDATE", 2), \
             patch("app.station_runtime.mqtt_handler.RTCM_MAX_CACHED_SATELLITES_PER_SERIAL", 3):
            station_runtime._update_rtcm_satellite_map(satellite_map, [{"id": "a"}, {"id": "b"}, {"id": "ignored"}], 20_000)
        self.assertEqual(set(satellite_map), {"a", "b", "invalid"})
        self.assertNotIn("ignored", satellite_map)

    async def test_rtcm_updates_are_cached_and_broadcast(self):
        station_runtime.latest_device_telemetry_cache.pop("S-RTCM", None)
        broadcast = AsyncMock()
        with patch("app.station_runtime.ui_manager.broadcast", broadcast), \
             patch("app.station_runtime.time.time", return_value=100):
            await station_runtime._process_rtcm_signal_update("S-RTCM", {"satellites": [{"id": "a", "system": "gps"}]})
            await station_runtime._process_rtcm_signal_update("S-RTCM", {"satellites": [{"id": "b", "system": "galileo"}]})
        snapshot = station_runtime.latest_device_telemetry_cache["S-RTCM"]
        self.assertEqual(snapshot["satellite_count"], 2)
        self.assertEqual({item["id"] for item in snapshot["rtcm_signal_data"]["satellites"]}, {"a", "b"})
        self.assertEqual(broadcast.await_count, 2)

    async def test_pi_websocket_message_dispatches_only_supported_nonempty_updates(self):
        with patch.object(station_runtime, "_process_pi_status_update", AsyncMock()) as status, \
             patch.object(station_runtime, "_process_pi_nmea_update", AsyncMock()) as nmea, \
             patch.object(station_runtime, "_process_rtcm_signal_update", AsyncMock()) as rtcm:
            await station_runtime._process_pi_websocket_message("S1", {"type": "status_update", "payload": {"status": "online"}}, True, False, "token")
            await station_runtime._process_pi_websocket_message("S1", {"type": "nmea_update", "payload": "$GPGGA"}, True, False, "token")
            await station_runtime._process_pi_websocket_message("S1", {"type": "rtcm_signal_update", "payload": {"satellites": []}}, True, False, "token")
            await station_runtime._process_pi_websocket_message("S1", {"type": "status_update", "payload": {}}, True, False, "token")
            await station_runtime._process_pi_websocket_message("S1", {"type": "unknown", "payload": {"value": 1}}, True, False, "token")
        status.assert_awaited_once_with("S1", {"status": "online"}, True, False, "token")
        nmea.assert_awaited_once_with("S1", "$GPGGA")
        rtcm.assert_awaited_once_with("S1", {"satellites": []})

    async def test_pi_status_payload_enforces_license_version_and_redaction(self):
        with patch.object(station_runtime.mqtt_handler, "device_sync_cache", {"S1_errors": [], "S1": False}), \
             patch.object(station_runtime.mqtt_handler, "device_name_cache", {"S1": "Saved name"}), \
             patch.object(station_runtime.settings, "APP_VERSION", "3.0.0"):
            pending = station_runtime._prepare_pi_status_payload(
                "S1", {"status": "online", "version": "2.9", "service_config": {"password1": "secret"}},
                False, False, "",
            )
            accepted = station_runtime._prepare_pi_status_payload(
                "S1", {"status": "online", "version": "2.9"}, True, False, "token",
            )
        self.assertEqual(pending["status"], "awaiting_license")
        self.assertEqual(pending["name"], "Saved name")
        self.assertFalse(pending["ntrip_connected"])
        self.assertIn("Server token has not been issued", " ".join(pending["sync_errors"]))
        self.assertNotIn("secret", repr(pending))
        self.assertFalse(accepted["is_synced"])
        self.assertTrue(any("Agent version" in error for error in accepted["sync_errors"]))

    async def test_nmea_updates_populate_live_cache_and_ignore_unparsed_input(self):
        station_runtime.latest_device_telemetry_cache.pop("S-NMEA", None)
        broadcast = AsyncMock()
        with patch("app.station_runtime.mqtt_handler.parse_nmea_sentence", side_effect=[None, {"type": "GGA", "quality": 4}, {"type": "GSV", "satellites": [1, 2]}]), \
             patch("app.station_runtime.ui_manager.broadcast", broadcast):
            await station_runtime._process_pi_nmea_update("S-NMEA", "bad")
            await station_runtime._process_pi_nmea_update("S-NMEA", "gga")
            await station_runtime._process_pi_nmea_update("S-NMEA", "gsv")
        nmea = station_runtime.latest_device_telemetry_cache["S-NMEA"]["nmea_data"]
        self.assertEqual(nmea["gga"]["quality"], 4)
        self.assertEqual(nmea["satellites"], [1, 2])
        self.assertEqual(broadcast.await_count, 2)

    async def test_status_broadcast_skips_deleted_devices_and_strips_internal_flags(self):
        with patch("app.station_runtime.mqtt_handler.device_was_deleted", return_value=True), \
             patch("app.station_runtime.ui_manager.broadcast", AsyncMock()) as broadcast:
            await station_runtime._broadcast_status_message({"type": "status_update", "serial": "S1", "data": {}})
        broadcast.assert_not_awaited()

        device = SimpleNamespace(serial="S2")
        db = SimpleNamespace()

        @asynccontextmanager
        async def scope():
            yield db

        with patch("app.station_runtime.mqtt_handler.device_was_deleted", return_value=False), \
             patch("app.station_runtime.mqtt_handler.device_metadata_is_missing", return_value=False), \
             patch("app.station_runtime.device_session_scope", scope), \
             patch("app.station_runtime.crud.get_device_by_serial", AsyncMock(return_value=device)), \
             patch("app.station_runtime._on_device_status_update", AsyncMock()) as sync_status, \
             patch("app.station_runtime.ui_manager.broadcast", AsyncMock()) as broadcast:
            await station_runtime._broadcast_status_message({"type": "status_update", "serial": "S2", "data": {"status": "online"}, "_drop_if_device_missing": True})
        sync_status.assert_awaited_once_with(device, {"status": "online"})
        sent = broadcast.await_args.args[0]
        self.assertNotIn("_drop_if_device_missing", sent)


    async def test_pi_status_update_requires_reconciliation_before_queueing(self):
        payload = {"status": " ONLINE ", "system_info": {"receiver": "GNSS"}}
        compact = {"serial": "S-WS", "status": "online"}
        accepted = SimpleNamespace(accepted=True, payload=compact, reason=None)
        rejected = SimpleNamespace(accepted=False, payload=None, reason="stale")
        personal_message = AsyncMock()
        cache_inputs = MagicMock()
        cache_status = MagicMock()
        enqueue = MagicMock()
        with patch.object(station_runtime, "build_control_plane_ack", return_value={"type": "ack"}), \
             patch.object(station_runtime.pi_manager, "send_personal_message", personal_message), \
             patch.object(station_runtime, "_prepare_pi_status_payload", return_value=payload), \
             patch.object(station_runtime, "_compact_status_payload", return_value=compact), \
             patch.object(station_runtime.status_reconciler, "accept", AsyncMock(side_effect=[accepted, rejected])), \
             patch.object(station_runtime.mqtt_handler, "cache_agent_sync_inputs", cache_inputs), \
             patch.object(station_runtime.mqtt_handler, "cache_websocket_status", cache_status), \
             patch.object(station_runtime, "_enqueue_pi_status", enqueue), \
             patch.object(station_runtime.mqtt_handler, "device_status_cache", {}):
            await station_runtime._process_pi_status_update("S-WS", payload, True, False, "expected")
            await station_runtime._process_pi_status_update("S-WS", payload, True, False, "expected")

        self.assertEqual(personal_message.await_count, 2)
        self.assertEqual(personal_message.await_args_list[-1].args, ("S-WS", {"type": "ack"}))
        cache_inputs.assert_called_once_with("S-WS", payload)
        cache_status.assert_called_once_with("S-WS", compact, payload["system_info"])
        enqueue.assert_called_once_with(compact)

    async def test_offline_status_preserves_configuration_and_reports_missing_device(self):
        device = SimpleNamespace(
            name="Base", base_config={"base_setup_method": "FIXED_LLA"}, service_config={},
            detected_chip_type="Ublox", is_provisioned=True, version="3.0.0", is_synced=None,
            status="online", offline_since=None, bps=99, ntrip_connected=True, ntrip_status={}, timestamp=0,
        )
        db = MagicMock()
        db.commit = AsyncMock()
        payload = {"serial": "S-OFFLINE", "status": "offline"}
        with patch.object(station_runtime, "device_session_scope") as scope, \
             patch.object(station_runtime.crud, "get_device_by_serial", AsyncMock(return_value=device)), \
             patch.object(station_runtime, "_device_service_config", return_value={"mountpoint1": "BASE"}):
            scope.return_value.__aenter__.return_value = db
            self.assertTrue(await station_runtime._save_pi_offline_status("S-OFFLINE", 123, payload))
        self.assertEqual(device.status, "offline")
        self.assertEqual(device.offline_since, 123)
        self.assertEqual(device.bps, 0)
        self.assertFalse(device.ntrip_connected)
        self.assertEqual(payload["service_config"], {"mountpoint1": "BASE"})
        self.assertIs(payload["is_synced"], True)
        db.commit.assert_awaited_once()

        with patch.object(station_runtime, "device_session_scope") as scope, \
             patch.object(station_runtime.crud, "get_device_by_serial", AsyncMock(return_value=None)):
            scope.return_value.__aenter__.return_value = MagicMock()
            self.assertFalse(await station_runtime._save_pi_offline_status("missing", 123, {}))


class PendingPiTokenTests(unittest.IsolatedAsyncioTestCase):
    async def test_pending_token_promotion_rechecks_database_and_retries_conflicts_safely(self):
        token = "dt_" + "T" * 43
        metadata = {"pending_device_token": token, "license_bypass": False}
        websocket = SimpleNamespace()

        refreshed = {"exists": True}
        with patch.object(station_runtime.mqtt_handler, "get_device_metadata", AsyncMock(return_value=refreshed)) as lookup, \
             patch.object(station_runtime.license_manager, "is_device_token", return_value=True), \
             patch.object(station_runtime, "device_session_scope") as scope:
            result = await station_runtime._resolve_pending_pi_token(websocket, "S1", "different", {"pending_device_token": "stale"})
        self.assertIs(result, refreshed)
        lookup.assert_awaited_once_with("S1", force_refresh=True)
        scope.assert_not_called()

        bypassed = {"pending_device_token": token, "license_bypass": True}
        with patch.object(station_runtime.license_manager, "is_device_token", return_value=True), \
             patch.object(station_runtime, "device_session_scope") as scope:
            self.assertIs(await station_runtime._resolve_pending_pi_token(websocket, "S1", token, bypassed), bypassed)
        scope.assert_not_called()

        device = SimpleNamespace(serial="S1", device_token="old", pending_device_token=token)
        db_result = SimpleNamespace(scalars=lambda: SimpleNamespace(first=lambda: device))
        db = SimpleNamespace(execute=AsyncMock(return_value=db_result), commit=AsyncMock())

        @asynccontextmanager
        async def device_scope():
            yield db

        snapshot = {"serial": "S1", "exists": True}
        with patch.object(station_runtime.license_manager, "is_device_token", return_value=True), \
             patch.object(station_runtime, "device_session_scope", device_scope), \
             patch.object(station_runtime.mqtt_handler, "cache_device_metadata", AsyncMock()) as cache, \
             patch.object(station_runtime.mqtt_handler, "_metadata_snapshot", return_value=snapshot):
            result = await station_runtime._resolve_pending_pi_token(websocket, "S1", token, metadata)
        self.assertIs(result, snapshot)
        self.assertEqual(device.device_token, token)
        self.assertIsNone(device.pending_device_token)
        db.commit.assert_awaited_once()
        cache.assert_awaited_once_with(device)

        changed_device = SimpleNamespace(serial="S1", device_token="old", pending_device_token="other")
        changed_result = SimpleNamespace(scalars=lambda: SimpleNamespace(first=lambda: changed_device))
        changed_db = SimpleNamespace(execute=AsyncMock(return_value=changed_result))

        @asynccontextmanager
        async def changed_scope():
            yield changed_db

        with patch.object(station_runtime.license_manager, "is_device_token", return_value=True), \
             patch.object(station_runtime, "device_session_scope", changed_scope), \
             patch.object(station_runtime, "_safe_ws_close", AsyncMock()) as close:
            result = await station_runtime._resolve_pending_pi_token(websocket, "S1", token, metadata)
        self.assertIsNone(result)
        close.assert_awaited_once_with(websocket, code=1013, reason="Token changed; retry")

        @asynccontextmanager
        async def failing_scope():
            raise RuntimeError("database unavailable")
            yield None

        with patch.object(station_runtime.license_manager, "is_device_token", return_value=True), \
             patch.object(station_runtime, "device_session_scope", failing_scope), \
             patch.object(station_runtime, "_safe_ws_close", AsyncMock()) as close:
            result = await station_runtime._resolve_pending_pi_token(websocket, "S1", token, metadata)
        self.assertIsNone(result)
        close.assert_awaited_once_with(websocket, code=1013, reason=station_runtime.PI_AUTH_RETRY)


if __name__ == "__main__":
    unittest.main()
