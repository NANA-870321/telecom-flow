from __future__ import annotations

import json
import sqlite3
import sys
import tempfile
import threading
import unittest
from contextlib import closing
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from app import LocalServer
from storage import Store, ValidationError

DEFAULTS = {"installation_hours": 24, "material_days": 30,
            "installation_enabled": True, "material_enabled": True}
REMINDER_KEYS = {"id", "title", "site_id", "due_date", "note", "status",
                 "created_at", "updated_at"}


class ReminderStoreTests(unittest.TestCase):
    def setUp(self):
        artifacts = ROOT / "test-artifacts"
        artifacts.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=artifacts, prefix="reminders-store-")
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / "data")

    def settings_rows(self):
        with closing(sqlite3.connect(self.store.db_path)) as connection:
            return connection.execute(
                "SELECT key,value FROM reminder_settings ORDER BY key").fetchall()

    def test_schema_creates_reminder_tables_and_seeds_four_rules(self):
        with closing(sqlite3.connect(self.store.db_path)) as connection:
            tables = {row[0] for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
            self.assertIn("reminders", tables)
            self.assertIn("reminder_settings", tables)
            columns = {row[1]: row for row in connection.execute(
                "PRAGMA table_info(reminders)")}
            self.assertEqual(set(columns), {"id", "title", "site_id", "due_date",
                                            "note", "status", "created_at", "updated_at"})
            self.assertEqual(columns["site_id"][3], 0)  # nullable
            self.assertEqual(columns["status"][4], "'open'")
            indexes = {row[1] for row in connection.execute("PRAGMA index_list(reminders)")}
            self.assertTrue(indexes)
            indexed = {info[2] for name in indexes
                       for info in connection.execute(f"PRAGMA index_info('{name}')")}
            self.assertIn("due_date", indexed)
        self.assertEqual(self.settings_rows(), [
            ("installation_enabled", "1"), ("installation_hours", "24"),
            ("material_days", "30"), ("material_enabled", "1")])

    def test_repeated_startup_is_idempotent_and_preserves_rules_and_reminders(self):
        created = self.store.create_reminder({"title": "首次巡检", "due_date": "2026-12-01"})
        rules = self.store.update_reminder_rules(
            {"installation_hours": 8, "material_days": 45,
             "installation_enabled": False})
        for _ in range(3):
            reopened = Store(self.store.data_dir)
            self.assertEqual(reopened.list_reminders()["rules"], rules)
            self.assertEqual(reopened.list_reminders()["reminders"], [created])
        self.assertEqual(len(self.settings_rows()), 4)
        self.assertEqual(dict(self.settings_rows()), {
            "installation_enabled": "0", "installation_hours": "8",
            "material_days": "45", "material_enabled": "1"})

    def test_older_database_gains_reminder_tables_without_version_bump(self):
        with closing(sqlite3.connect(self.store.db_path)) as connection:
            connection.execute("DROP TABLE reminder_settings")
            connection.execute("DROP TABLE reminders")
            connection.commit()
        upgraded = Store(self.store.data_dir)
        state = upgraded.list_reminders()
        self.assertEqual(state["reminders"], [])
        self.assertEqual(state["rules"], DEFAULTS)
        with closing(sqlite3.connect(upgraded.db_path)) as connection:
            version = json.loads(connection.execute(
                "SELECT value FROM meta WHERE key='schema_version'").fetchone()[0])
            self.assertEqual(version, 5)

    def test_rules_only_store_values_and_do_not_change_reminder_calculation(self):
        # The backend must not derive/materialize any dates; it only persists.
        self.store.update_reminder_rules({"installation_hours": 48, "material_days": 10})
        state = self.store.list_reminders()
        self.assertEqual(set(state), {"reminders", "rules"})
        self.assertEqual(state["reminders"], [])
        self.assertEqual(state["rules"]["installation_hours"], 48)
        self.assertEqual(state["rules"]["material_days"], 10)

    def test_create_reminder_defaults_and_trimmed_title(self):
        reminder = self.store.create_reminder(
            {"title": "  月度巡检  ", "due_date": "2026-12-31"})
        self.assertEqual(set(reminder), REMINDER_KEYS)
        self.assertEqual(reminder["title"], "月度巡检")
        self.assertIsNone(reminder["site_id"])
        self.assertEqual(reminder["note"], "")
        self.assertEqual(reminder["status"], "open")
        self.assertEqual(reminder["created_at"], reminder["updated_at"])

    def test_create_reminder_validation_and_atomicity(self):
        invalid = [
            {}, {"title": "缺日期"},
            {"due_date": "2026-12-01"},
            {"title": "", "due_date": "2026-12-01"},
            {"title": "   ", "due_date": "2026-12-01"},
            {"title": "x" * 201, "due_date": "2026-12-01"},
            {"title": None, "due_date": "2026-12-01"},
            {"title": "标题", "due_date": "2026-2-01"},
            {"title": "标题", "due_date": "2026-02-31"},
            {"title": "标题", "due_date": "2026/12/01"},
            {"title": "标题", "due_date": ""},
            {"title": "标题", "due_date": 20261201},
            {"title": "标题", "due_date": "2026-12-01", "note": "n" * 1001},
            {"title": "标题", "due_date": "2026-12-01", "status": "closed"},
            {"title": "标题", "due_date": "2026-12-01", "status": "OPEN"},
            {"title": "标题", "due_date": "2026-12-01", "site_id": "missing-site"},
            {"title": "标题", "due_date": "2026-12-01", "unknown": True},
        ]
        for payload in invalid:
            with self.subTest(payload=repr(payload)[:120]):
                with self.assertRaises(ValidationError):
                    self.store.create_reminder(payload)
        self.assertEqual(self.store.list_reminders()["reminders"], [])

    def test_boundaries_are_inclusive(self):
        reminder = self.store.create_reminder(
            {"title": "x" * 200, "due_date": "2026-12-01", "note": "n" * 1000,
             "status": "done"})
        self.assertEqual(len(reminder["title"]), 200)
        self.assertEqual(len(reminder["note"]), 1000)
        self.assertEqual(reminder["status"], "done")
        rules = self.store.update_reminder_rules({
            "installation_hours": 720, "material_days": 365,
            "installation_enabled": False, "material_enabled": False})
        self.assertEqual(rules, {"installation_hours": 720, "material_days": 365,
                                 "installation_enabled": False,
                                 "material_enabled": False})
        rules = self.store.update_reminder_rules({
            "installation_hours": 1, "material_days": 1})
        self.assertEqual(rules["installation_hours"], 1)
        self.assertEqual(rules["material_days"], 1)

    def test_patch_only_supplied_fields_and_preserve_created_at(self):
        created = self.store.create_reminder(
            {"title": "原标题", "due_date": "2026-12-01", "note": "原备注"})
        updated = self.store.update_reminder(created["id"], {"status": "done"})
        self.assertEqual(updated["status"], "done")
        self.assertEqual(updated["title"], "原标题")
        self.assertEqual(updated["note"], "原备注")
        self.assertEqual(updated["created_at"], created["created_at"])
        cleared = self.store.update_reminder(created["id"], {"note": None})
        self.assertEqual(cleared["note"], "")

    def test_patch_empty_and_unknown_id(self):
        created = self.store.create_reminder({"title": "标题", "due_date": "2026-12-01"})
        with self.assertRaises(ValidationError):
            self.store.update_reminder(created["id"], {})
        with self.assertRaises(ValidationError):
            self.store.update_reminder(created["id"], {"unknown": 1})
        with self.assertRaises(KeyError):
            self.store.update_reminder("missing", {"title": "改"})
        with self.assertRaises(KeyError):
            self.store.delete_reminder("missing")
        self.assertEqual(self.store.delete_reminder(created["id"]), {"deleted": True})
        self.assertEqual(self.store.list_reminders()["reminders"], [])

    def test_site_must_exist_but_site_deletion_still_succeeds(self):
        site = self.store.create_site({"name": "提醒测试站点"})
        reminder = self.store.create_reminder(
            {"title": "绑定站点", "due_date": "2026-12-01", "site_id": site["id"]})
        self.assertEqual(reminder["site_id"], site["id"])
        self.store.delete_sites([site["id"]])
        # No FK: the reminder survives with its historical site reference.
        kept = self.store.list_reminders()["reminders"]
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0]["site_id"], site["id"])
        with self.assertRaises(ValidationError):
            self.store.create_reminder(
                {"title": "坏站点", "due_date": "2026-12-01", "site_id": site["id"]})

    def test_site_id_blank_is_stored_as_null(self):
        reminder = self.store.create_reminder(
            {"title": "无站点", "due_date": "2026-12-01", "site_id": ""})
        self.assertIsNone(reminder["site_id"])
        site = self.store.create_site({"name": "站点"})
        updated = self.store.update_reminder(reminder["id"], {"site_id": site["id"]})
        self.assertEqual(updated["site_id"], site["id"])
        cleared = self.store.update_reminder(reminder["id"], {"site_id": None})
        self.assertIsNone(cleared["site_id"])

    def test_rules_validation_bounds_types_and_atomicity(self):
        invalid = [
            {"installation_hours": 0}, {"installation_hours": 721},
            {"installation_hours": -1}, {"installation_hours": 1.5},
            {"installation_hours": "24"}, {"installation_hours": True},
            {"material_days": 0}, {"material_days": 366},
            {"material_days": 365.0}, {"material_days": False},
            {"material_days": None},
            {"installation_enabled": "true"}, {"installation_enabled": 1},
            {"installation_enabled": 0}, {"installation_enabled": None},
            {"material_enabled": "1"}, {"material_enabled": 1},
            {"unknown": 1}, {},
        ]
        for payload in invalid:
            with self.subTest(payload=repr(payload)):
                with self.assertRaises(ValidationError):
                    self.store.update_reminder_rules(payload)
        self.assertEqual(self.store.list_reminders()["rules"], DEFAULTS)


class ReminderApiTests(unittest.TestCase):
    def setUp(self):
        artifacts = ROOT / "test-artifacts"
        artifacts.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=artifacts, prefix="reminders-api-")
        self.store = Store(Path(self.temp.name) / "data")
        self.server = LocalServer(("127.0.0.1", 0), self.store)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.token = self.server.token

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self.temp.cleanup()

    def call(self, path, method="GET", payload=None, headers=None):
        request_headers = {}
        if method != "GET":
            request_headers.update({"Content-Type": "application/json",
                                    "X-Local-Token": self.token, "Origin": self.url})
        request_headers.update(headers or {})
        data = (json.dumps(payload if payload is not None else {}).encode()
                if method != "GET" else None)
        request = Request(self.url + path, data=data, headers=request_headers,
                          method=method)
        try:
            with urlopen(request, timeout=5) as response:
                return response.status, response.headers, response.read()
        except HTTPError as response:
            return response.code, response.headers, response.read()

    def body(self, status, raw):
        return json.loads(raw)

    def create_site(self, name="提醒接口站点"):
        status, _, raw = self.call("/api/sites", "POST", {"name": name})
        self.assertEqual(status, 201, raw)
        return json.loads(raw)["site"]

    def create_reminder(self, payload=None):
        status, _, raw = self.call("/api/reminders", "POST", payload or {
            "title": "接口提醒", "due_date": "2026-12-01"})
        self.assertEqual(status, 201, raw)
        return json.loads(raw)["reminder"]

    def test_get_defaults_without_token_and_route_is_not_confused_with_static(self):
        status, _, raw = self.call("/api/reminders")
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw), {"reminders": [], "rules": DEFAULTS})

    def test_create_read_patch_delete_cycle(self):
        site = self.create_site()
        status, _, raw = self.call("/api/reminders", "POST", {
            "title": "  到期待办 ", "site_id": site["id"], "due_date": "2026-12-05",
            "note": "联系施工队", "status": "open"})
        self.assertEqual(status, 201, raw)
        reminder = json.loads(raw)["reminder"]
        self.assertEqual(set(reminder), REMINDER_KEYS)
        self.assertEqual(reminder["title"], "到期待办")
        self.assertEqual(reminder["site_id"], site["id"])
        status, _, raw = self.call("/api/reminders")
        self.assertEqual(status, 200)
        state = json.loads(raw)
        self.assertEqual(state["reminders"], [reminder])
        path = "/api/reminders/" + reminder["id"]
        status, _, raw = self.call(path, "PATCH", {
            "title": "改期", "due_date": "2026-12-20", "status": "done",
            "site_id": None, "note": ""})
        self.assertEqual(status, 200, raw)
        updated = json.loads(raw)["reminder"]
        self.assertEqual(updated["title"], "改期")
        self.assertEqual(updated["status"], "done")
        self.assertIsNone(updated["site_id"])
        self.assertEqual(updated["created_at"], reminder["created_at"])
        status, _, raw = self.call(path, "DELETE")
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw), {"deleted": True})
        self.assertEqual(json.loads(self.call("/api/reminders")[2])["reminders"], [])
        status, _, _ = self.call(path, "DELETE")
        self.assertEqual(status, 404)
        status, _, _ = self.call(path, "PATCH", {"title": "不存在"})
        self.assertEqual(status, 404)

    def test_post_validation_returns_chinese_400_and_never_writes(self):
        invalid = [
            {}, {"title": "仅标题"}, {"due_date": "2026-12-01"},
            {"title": "", "due_date": "2026-12-01"},
            {"title": "   ", "due_date": "2026-12-01"},
            {"title": "x" * 201, "due_date": "2026-12-01"},
            {"title": "标题", "due_date": "2026-2-01"},
            {"title": "标题", "due_date": "2026-02-31"},
            {"title": "标题", "due_date": "not-a-date"},
            {"title": "标题", "due_date": "2026-12-01", "note": "n" * 1001},
            {"title": "标题", "due_date": "2026-12-01", "status": "closed"},
            {"title": "标题", "due_date": "2026-12-01", "status": 1},
            {"title": "标题", "due_date": "2026-12-01", "site_id": "missing-site"},
            {"title": "标题", "due_date": "2026-12-01", "extra": True},
            {"title": "标\x00题", "due_date": "2026-12-01"},
        ]
        for payload in invalid:
            with self.subTest(payload=repr(payload)[:120]):
                status, _, raw = self.call("/api/reminders", "POST", payload)
                self.assertEqual(status, 400, raw)
                message = json.loads(raw)["error"]
                self.assertTrue(message.strip())
        self.assertEqual(json.loads(self.call("/api/reminders")[2])["reminders"], [])

    def test_patch_empty_and_unknown_field_are_400_without_changes(self):
        reminder = self.create_reminder()
        path = "/api/reminders/" + reminder["id"]
        for payload in ({}, {"unknown": 1}, {"site_id": "missing-site"},
                        {"due_date": "2026-02-31"}, {"status": "openx"},
                        {"title": ""}, {"note": "n" * 1001}):
            with self.subTest(payload=repr(payload)):
                status, _, raw = self.call(path, "PATCH", payload)
                self.assertEqual(status, 400, raw)
        self.assertEqual(json.loads(self.call("/api/reminders")[2])["reminders"],
                         [reminder])
        status, _, _ = self.call("/api/reminders/unknown-id", "PATCH", {})
        self.assertEqual(status, 404)

    def test_rules_partial_update_and_persistence(self):
        status, _, raw = self.call("/api/reminders/rules", "POST",
                                   {"installation_hours": 8})
        self.assertEqual(status, 200, raw)
        rules = json.loads(raw)["rules"]
        self.assertEqual(rules, {"installation_hours": 8, "material_days": 30,
                                 "installation_enabled": True,
                                 "material_enabled": True})
        status, _, raw = self.call("/api/reminders/rules", "POST",
                                   {"material_days": 365,
                                    "installation_enabled": False,
                                    "material_enabled": False})
        self.assertEqual(status, 200, raw)
        rules = json.loads(raw)["rules"]
        self.assertEqual(rules, {"installation_hours": 8, "material_days": 365,
                                 "installation_enabled": False,
                                 "material_enabled": False})
        self.assertEqual(json.loads(self.call("/api/reminders")[2])["rules"], rules)
        self.assertEqual(Store(self.store.data_dir).list_reminders()["rules"], rules)

    def test_rules_bounds_and_types_are_400_and_keep_previous_values(self):
        invalid = [
            {}, {"installation_hours": 0}, {"installation_hours": 721},
            {"installation_hours": "24"}, {"installation_hours": True},
            {"material_days": 0}, {"material_days": 366},
            {"material_days": 1.5}, {"material_days": None},
            {"installation_enabled": "true"}, {"installation_enabled": 1},
            {"material_enabled": 0}, {"unknown": 1},
        ]
        for payload in invalid:
            with self.subTest(payload=repr(payload)):
                status, _, raw = self.call("/api/reminders/rules", "POST", payload)
                self.assertEqual(status, 400, raw)
        self.assertEqual(json.loads(self.call("/api/reminders")[2])["rules"], DEFAULTS)
        status, _, raw = self.call("/api/reminders/rules", "POST",
                                   {"installation_hours": 720, "material_days": 1})
        self.assertEqual(status, 200, raw)

    def test_all_writes_require_local_token(self):
        reminder = self.create_reminder()
        path = "/api/reminders/" + reminder["id"]
        for method, target, payload in (
                ("POST", "/api/reminders", {"title": "无令牌", "due_date": "2026-12-01"}),
                ("POST", "/api/reminders/rules", {"material_days": 10}),
                ("PATCH", path, {"title": "无令牌"}),
                ("DELETE", path, None)):
            for headers in ({"X-Local-Token": ""}, {"X-Local-Token": "wrong"}):
                with self.subTest(method=method, target=target, headers=headers):
                    status, _, raw = self.call(target, method, payload, headers)
                    self.assertEqual(status, 403, raw)
        state = json.loads(self.call("/api/reminders")[2])
        self.assertEqual(state["reminders"], [reminder])
        self.assertEqual(state["rules"], DEFAULTS)
        status, _, _ = self.call("/api/reminders", headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(status, 403)

    def test_delete_site_with_linked_reminder_still_succeeds(self):
        site = self.create_site()
        reminder = self.create_reminder(
            {"title": "站点提醒", "due_date": "2026-12-01", "site_id": site["id"]})
        status, _, raw = self.call("/api/sites/" + site["id"], "DELETE")
        self.assertEqual(status, 200, raw)
        kept = json.loads(self.call("/api/reminders")[2])["reminders"]
        self.assertEqual(kept, [reminder])

    def test_list_orders_by_due_date(self):
        later = self.create_reminder({"title": "晚", "due_date": "2026-12-31"})
        earlier = self.create_reminder({"title": "早", "due_date": "2026-01-01"})
        same = self.create_reminder({"title": "同日晚建", "due_date": "2026-01-01"})
        reminders = json.loads(self.call("/api/reminders")[2])["reminders"]
        self.assertEqual(reminders[-1]["id"], later["id"])
        self.assertEqual({item["id"] for item in reminders[:2]},
                         {earlier["id"], same["id"]})


if __name__ == "__main__":
    unittest.main()
