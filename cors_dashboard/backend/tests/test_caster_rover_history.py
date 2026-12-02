"""Regression tests for caster-derived rover session history."""

from contextlib import asynccontextmanager
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from app import caster_monitor, models


class CasterHistoryHelpersTests(unittest.TestCase):
    def test_hosts_are_split_trimmed_and_empty_values_ignored(self):
        hosts = {"existing.example"}
        caster_monitor._add_caster_host_values(hosts, " one.example, , two.example ")
        caster_monitor._add_caster_host_values(hosts, None)
        self.assertEqual(hosts, {"existing.example", "one.example", "two.example"})

    def test_decoder_connections_are_removed_without_reducing_other_users(self):
        clients = [
            {"username": "Rover", "receiver_id": "aitogy_decoder_a"},
            {"username": "rover", "client_id": "AITOGY_DECODER_b"},
            {"username": "ROVER", "receiver_id": "real-device"},
            {"username": "other", "client_id": "real-client"},
        ]
        users = [{"username": "rover", "nclient": 1}, {"username": "other", "nclient": 1}]
        adjusted, remaining = caster_monitor._exclude_decoder_clients(users, clients)
        self.assertEqual(adjusted, [{"username": "rover", "nclient": 0}, {"username": "other", "nclient": 1}])
        self.assertEqual(remaining, clients[2:])
        self.assertEqual(caster_monitor._exclude_decoder_clients(users, None), (users, None))

    def test_session_key_normalizes_case_and_prefers_client_id(self):
        self.assertEqual(
            caster_monitor._rover_history_session_key(" HOST ", " User ", " MOUNT ", "Client", "Receiver"),
            ("host", "user", "mount", "client"),
        )
        self.assertEqual(caster_monitor._rover_history_session_key("h", "u", "m", "", "Rx"), ("h", "u", "m", "rx"))

    def test_position_requires_valid_fix_coordinates(self):
        self.assertEqual(caster_monitor._rover_history_position({"status": 4, "lat": "21.2", "lon": "105.8"}), (21.2, 105.8))
        for client in (
            {"status": 0, "lat": 21, "lon": 105},
            {"status": "unknown", "lat": 21, "lon": 105},
            {"status": 4, "lat": "bad", "lon": 105},
            {"status": 4, "latitude": float("nan"), "longitude": 105},
            {"status": 4, "latitude": 91, "longitude": 105},
            {"status": 4, "latitude": 0, "longitude": 0},
            {"status": 4, "latitude": 21},
        ):
            with self.subTest(client=client):
                self.assertIsNone(caster_monitor._rover_history_position(client))

    def test_snapshot_usernames_ignore_invalid_and_blank_entries(self):
        self.assertEqual(
            caster_monitor._rover_snapshot_usernames([{"username": " Rover "}, {}, None, {"username": ""}]),
            {"rover"},
        )

    def test_base_lookup_scope_collects_explicit_serials_and_detects_missing_scope(self):
        serials, lookup_all = caster_monitor._rover_base_lookup_scope(
            {"one": (True, False, " a1 ; b2 "), "two": (False, False, "ignored")},
            {"one", "two"},
        )
        self.assertEqual(serials, {"A1", "B2"})
        self.assertFalse(lookup_all)
        self.assertEqual(caster_monitor._rover_base_lookup_scope({"one": (True, False, "A1")}, {"one"}), ({"A1"}, False))
        self.assertEqual(caster_monitor._rover_base_lookup_scope({"one": (True, False, "")}, {"one"}), (set(), True))
        self.assertEqual(caster_monitor._rover_base_lookup_scope({}, {"missing-user"}), (set(), True))

    def test_station_mountpoints_map_by_serial_and_shared_mountpoint(self):
        station = SimpleNamespace(
            serial=" s-1 ", name="Base One",
            service_config={"mountpoint1": "MP1", "mountpoint2": " MP2 "},
        )
        by_serial, by_mountpoint = {}, {}
        caster_monitor._add_station_mountpoints(station, by_serial, by_mountpoint)
        self.assertEqual(by_serial, {("S-1", "mp1"): "Base One", ("S-1", "mp2"): "Base One"})
        self.assertEqual(by_mountpoint, {"mp1": {"Base One"}, "mp2": {"Base One"}})
        caster_monitor._add_station_mountpoints(SimpleNamespace(serial=" ", name="", service_config={}), by_serial, by_mountpoint)
        self.assertEqual(len(by_serial), 2)

    def test_base_name_uses_authorized_serial_then_unique_shared_mountpoint(self):
        by_serial = {("S-1", "mp1"): "Base One", ("S-2", "mp1"): "Base Two"}
        by_mountpoint = {"mp1": {"Base One", "Base Two"}, "mp2": {"Only Base"}}
        self.assertEqual(caster_monitor._rover_snapshot_base_name("MP1", "s-2", by_serial, by_mountpoint), "Base Two")
        self.assertIsNone(caster_monitor._rover_snapshot_base_name("MP1", "S-3", by_serial, by_mountpoint))
        self.assertEqual(caster_monitor._rover_snapshot_base_name("MP2", "", by_serial, by_mountpoint), "Only Base")
        self.assertIsNone(caster_monitor._rover_snapshot_base_name("MP1", "", by_serial, by_mountpoint))

    def test_snapshot_metrics_sanitize_invalid_and_negative_values(self):
        self.assertEqual(caster_monitor._rover_snapshot_metrics({"uptime": "-3", "status": "4", "satellites": "12"}), (0, 4, 12))
        self.assertEqual(caster_monitor._rover_snapshot_metrics({"uptime": "bad", "status": None, "nsv": "bad"}), (None, None, None))


class CasterHistoryAsyncTests(unittest.IsolatedAsyncioTestCase):
    async def test_session_hosts_are_added_and_query_errors_are_ignored(self):
        db = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(all=lambda: [("one",), (" two ",), (None,)])))
        hosts = set()
        await caster_monitor._add_session_caster_hosts(db, hosts)
        self.assertEqual(hosts, {"one", "two"})
        await caster_monitor._add_session_caster_hosts(SimpleNamespace(execute=AsyncMock(side_effect=RuntimeError("db down"))), hosts)
        self.assertEqual(hosts, {"one", "two"})

    async def test_rover_settings_are_normalized_by_username(self):
        db = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(all=lambda: [("ROVER", 1, 0, "s1,s2"), ("other", 0, 1, None)])))
        self.assertEqual(
            await caster_monitor._rover_save_settings(db, {"rover", "other"}),
            {"ROVER": (True, False, "s1,s2"), "other": (False, True, None)},
        )
        db.execute.assert_awaited_once()
        self.assertEqual(await caster_monitor._rover_save_settings(db, set()), {})

    async def test_base_name_map_skips_empty_scope_and_loads_stations(self):
        self.assertEqual(await caster_monitor._rover_base_name_maps("caster", set(), False), ({}, {}))
        station = SimpleNamespace(serial="S1", name="Base", service_config={"mountpoint1": "MP"})
        db = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: [station]))))

        @asynccontextmanager
        async def scope():
            yield db

        with patch("app.caster_monitor.device_session_scope", scope):
            self.assertEqual(
                await caster_monitor._rover_base_name_maps("caster", {"S1"}, False),
                ({("S1", "mp"): "Base"}, {"mp": {"Base"}}),
            )
        db.execute.assert_awaited_once()

    async def test_upsert_creates_updates_and_splits_rebooted_receiver_session(self):
        db = SimpleNamespace(add=MagicMock())
        session_key = ("caster", "rover", "mp", "client")
        active = SimpleNamespace(
            id=10, username="rover", mountpoint="mp", base_name=None, client_id="client", receiver_id="rx",
            started_at=100, last_seen_at=150, uptime_seconds=50, ended_at=None,
        )
        active_by_key = {session_key: active}
        updated = caster_monitor._upsert_rover_snapshot_row(
            db, active_by_key, session_key, "ROVER", "caster", "MP", "Base", "client", "rx", 160, 55, 4, 12,
        )
        self.assertIs(updated, active)
        self.assertEqual((active.base_name, active.last_seen_at, active.uptime_seconds, active.satellite_count), ("Base", 160, 55, 12))

        rebooted = caster_monitor._upsert_rover_snapshot_row(
            db, {session_key: active}, session_key, "rover", "caster", "MP", None, "client", "rx", 200, 5, 1, 3,
        )
        self.assertEqual(active.ended_at, 200)
        self.assertIsNot(rebooted, active)
        self.assertEqual(rebooted.started_at, 195)
        self.assertEqual(db.add.call_count, 1)

    async def test_snapshot_position_persists_only_new_fixed_points(self):
        db = SimpleNamespace(add=MagicMock(), flush=AsyncMock())
        row = SimpleNamespace(id=None, latitude=None, longitude=None)
        latest, client = {}, {"status": 4, "latitude": 21.0, "longitude": 105.0}
        await caster_monitor._save_rover_snapshot_position(db, row, client, latest, 100, 4, 10, True)
        self.assertEqual((row.latitude, row.longitude, row.position_fix_quality), (21.0, 105.0, 4))
        db.flush.assert_awaited_once()
        point = db.add.call_args.args[0]
        self.assertIsInstance(point, models.RoverFixedPoint)
        self.assertEqual(point.session_id, row.id)
        self.assertEqual(latest[row.id], 100)

        await caster_monitor._save_rover_snapshot_position(db, row, client, latest, 101, 4, 10, True)
        self.assertEqual(db.add.call_count, 1)
        await caster_monitor._save_rover_snapshot_position(db, row, {"status": 0}, latest, 200, 0, 0, True)
        self.assertEqual(db.add.call_count, 1)

    async def test_duplicate_snapshot_client_is_ignored(self):
        db = SimpleNamespace(add=MagicMock(), flush=AsyncMock())
        key = caster_monitor._rover_history_session_key("host", "rover", "mp", "id", "")
        observed = {key}
        await caster_monitor._record_rover_snapshot_client(
            db, "host", {"mountpoint": "mp", "client_id": "id"}, "rover", False, None,
            {}, {}, {}, observed, {}, 100,
        )
        self.assertEqual(db.add.call_count, 0)

    async def test_session_snapshot_closes_stale_rows_and_commits(self):
        row = SimpleNamespace(id=1, server="caster", username="rover", mountpoint="MP", client_id="id", receiver_id="", ended_at=None)
        active_result = SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: [row]))
        points_result = SimpleNamespace(all=lambda: [(1, 90)])
        db = SimpleNamespace(execute=AsyncMock(side_effect=[active_result, points_result]), commit=AsyncMock())

        @asynccontextmanager
        async def scope():
            yield db

        with patch("app.caster_monitor.auth_session_scope", scope), \
             patch("app.caster_monitor._rover_save_settings", AsyncMock(return_value={"rover": (True, False, "S1")})), \
             patch("app.caster_monitor._rover_base_name_maps", AsyncMock(return_value=({}, {}))):
            await caster_monitor._record_rover_session_snapshots("caster", [None, {}, {"username": " "}], 120)

        self.assertEqual(row.ended_at, 120)
        db.commit.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
