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

RULE_KEYS = {"id", "name", "kind", "trigger_node", "target_node", "amount",
             "unit", "enabled", "created_at", "updated_at"}
DEFAULT_NAMES = {"数字监理完成后 24 小时内完成安装单", "物料申领后 30 天内领取实物",
                 "领回实物后 7 天内完成安装单"}
DEFAULT_TRIGGERS = {"supervision", "materials"}


def valid_rule(**overrides):
    rule = {"name": "规则", "kind": "node", "trigger_node": "start",
            "target_node": "completion", "amount": 4, "unit": "days"}
    rule.update(overrides)
    return rule


class ReminderRuleStoreTests(unittest.TestCase):
    def setUp(self):
        artifacts = ROOT / "test-artifacts"
        artifacts.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=artifacts,
                                                prefix="reminder-rules-store-")
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / "data")

    def rules(self, store=None):
        return (store or self.store).list_reminder_rules()["rules"]

    def table_columns(self):
        with closing(sqlite3.connect(self.store.db_path)) as connection:
            return {row[1]: row for row in connection.execute(
                "PRAGMA table_info(reminder_rules)")}

    def test_schema_creates_editable_rule_table_with_exact_columns(self):
        with closing(sqlite3.connect(self.store.db_path)) as connection:
            tables = {row[0] for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
            sql = connection.execute(
                "SELECT sql FROM sqlite_master WHERE type='table' "
                "AND name='reminder_rules'").fetchone()[0]
        self.assertIn("reminder_rules", tables)
        columns = self.table_columns()
        self.assertEqual(list(columns), [
            "id", "name", "kind", "trigger_node", "target_node", "amount",
            "unit", "enabled", "created_at", "updated_at"])
        self.assertEqual(columns["id"][2], "TEXT")
        self.assertEqual(columns["amount"][2], "INTEGER")
        self.assertEqual(columns["enabled"][2], "INTEGER")
        self.assertEqual(columns["enabled"][4], "1")
        self.assertIn("CHECK(kind IN ('node','material'))", sql)
        self.assertIn("CHECK(unit IN ('hours','days'))", sql)

    def test_default_rules_are_seeded_once_with_expected_values(self):
        rules = self.rules()
        self.assertEqual(len(rules), 3)
        self.assertEqual({rule["name"] for rule in rules}, DEFAULT_NAMES)
        self.assertEqual({rule["trigger_node"] for rule in rules}, DEFAULT_TRIGGERS)
        for rule in rules:
            self.assertEqual(set(rule), RULE_KEYS)
            self.assertIs(rule["enabled"], True)
            self.assertRegex(rule["id"], r"^[0-9a-f-]{36}$")
            self.assertEqual(rule["created_at"], rule["updated_at"])
        by_kind = {rule["kind"]: rule for rule in rules}
        self.assertEqual(by_kind["node"]["target_node"], "installation")
        self.assertEqual(by_kind["node"]["amount"], 24)
        self.assertEqual(by_kind["node"]["unit"], "hours")
        material = {rule["target_node"]: rule for rule in rules if rule["kind"] == "material"}
        self.assertEqual(set(material), {"material-receive", "installation"})
        self.assertEqual(material["material-receive"]["amount"], 30)
        self.assertEqual(material["material-receive"]["unit"], "days")
        self.assertEqual(material["installation"]["amount"], 7)
        self.assertEqual(material["installation"]["unit"], "days")

    def test_repeated_startup_does_not_duplicate_or_overwrite_rules(self):
        rules = self.rules()
        edited = self.store.update_reminder_rule(
            rules[0]["id"], {"name": "改过的默认规则", "enabled": False})
        for _ in range(3):
            reopened = Store(self.store.data_dir)
            state = reopened.list_reminder_rules()["rules"]
            self.assertEqual(len(state), 3)
            self.assertEqual(edited["name"], state[0]["name"]
                             if state[0]["id"] == edited["id"] else state[1]["name"])
            kept = next(rule for rule in state if rule["id"] == edited["id"])
            self.assertEqual(kept["name"], "改过的默认规则")
            self.assertIs(kept["enabled"], False)

    def test_older_database_gains_the_table_without_a_version_bump(self):
        with closing(sqlite3.connect(self.store.db_path)) as connection:
            connection.execute("DROP TABLE reminder_rules")
            connection.commit()
        upgraded = Store(self.store.data_dir)
        rules = upgraded.list_reminder_rules()["rules"]
        self.assertEqual(len(rules), 3)
        self.assertEqual({rule["name"] for rule in rules}, DEFAULT_NAMES)
        with closing(sqlite3.connect(upgraded.db_path)) as connection:
            version = json.loads(connection.execute(
                "SELECT value FROM meta WHERE key='schema_version'").fetchone()[0])
        self.assertEqual(version, 5)

    def test_create_returns_complete_rule_and_defaults_enabled(self):
        created = self.store.create_reminder_rule(valid_rule())
        self.assertEqual(set(created), RULE_KEYS)
        self.assertEqual(created["name"], "规则")
        self.assertEqual(created["kind"], "node")
        self.assertEqual(created["trigger_node"], "start")
        self.assertEqual(created["target_node"], "completion")
        self.assertEqual(created["amount"], 4)
        self.assertEqual(created["unit"], "days")
        self.assertIs(created["enabled"], True)
        self.assertEqual(created["created_at"], created["updated_at"])
        self.assertIn(created, self.rules())

    def test_create_trims_name_and_accepts_inclusive_boundaries(self):
        created = self.store.create_reminder_rule(valid_rule(
            name="  名称  ", trigger_node="materials",
            target_node="material-receive", amount=720, unit="hours"))
        self.assertEqual(created["name"], "名称")
        self.assertEqual(created["amount"], 720)
        self.assertEqual(created["unit"], "hours")
        longest = self.store.create_reminder_rule(valid_rule(
            name="名" * 100, trigger_node="safety", target_node="archive",
            amount=365, unit="days"))
        self.assertEqual(len(longest["name"]), 100)
        self.assertEqual(longest["amount"], 365)

    def test_list_orders_by_created_at_then_id(self):
        first = self.store.create_reminder_rule(valid_rule(name="先建"))
        second = self.store.create_reminder_rule(valid_rule(name="后建"))
        with closing(sqlite3.connect(self.store.db_path)) as connection:
            connection.execute("UPDATE reminder_rules SET created_at=? WHERE id=?",
                               ("2026-01-01T00:00:00.000000+00:00", second["id"]))
            connection.execute("UPDATE reminder_rules SET created_at=? WHERE id=?",
                               ("2026-01-02T00:00:00.000000+00:00", first["id"]))
            connection.commit()
        ids = [rule["id"] for rule in self.rules() if rule["id"] in
               {first["id"], second["id"]}]
        self.assertEqual(ids, [second["id"], first["id"]])
        same = self.store.create_reminder_rule(valid_rule(name="同秒甲"))
        same2 = self.store.create_reminder_rule(valid_rule(name="同秒乙"))
        stamp = "2026-02-01T00:00:00.000000+00:00"
        with closing(sqlite3.connect(self.store.db_path)) as connection:
            connection.execute("UPDATE reminder_rules SET created_at=? WHERE id IN (?,?)",
                               (stamp, same["id"], same2["id"]))
            connection.commit()
        ordered = [rule["id"] for rule in self.rules()
                   if rule["created_at"] == stamp]
        self.assertEqual(ordered, sorted([same["id"], same2["id"]]))

    def test_patch_updates_only_supplied_fields_and_preserves_created_at(self):
        created = self.store.create_reminder_rule(valid_rule(
            name="原标题", trigger_node="supervision",
            target_node="installation", amount=24, unit="hours"))
        updated = self.store.update_reminder_rule(created["id"], {
            "name": "新标题", "amount": 8})
        self.assertEqual(updated["name"], "新标题")
        self.assertEqual(updated["amount"], 8)
        self.assertEqual(updated["trigger_node"], "supervision")
        self.assertEqual(updated["target_node"], "installation")
        self.assertEqual(updated["unit"], "hours")
        self.assertEqual(updated["created_at"], created["created_at"])
        toggled = self.store.update_reminder_rule(created["id"], {"enabled": False})
        self.assertIs(toggled["enabled"], False)
        self.assertEqual(toggled["name"], "新标题")

    def test_patch_empty_unknown_field_and_unknown_id(self):
        created = self.store.create_reminder_rule(valid_rule())
        for payload in ({}, {"unknown": True}):
            with self.subTest(payload=repr(payload)):
                with self.assertRaises(ValidationError):
                    self.store.update_reminder_rule(created["id"], payload)
        with self.assertRaises(KeyError):
            self.store.update_reminder_rule("missing-rule", {})
        with self.assertRaises(KeyError):
            self.store.update_reminder_rule("missing-rule", {"name": "改"})
        self.assertEqual(self.rules()[-1], created)

    def test_delete_rule_and_unknown_id(self):
        created = self.store.create_reminder_rule(valid_rule())
        self.assertEqual(self.store.delete_reminder_rule(created["id"]),
                         {"deleted": True})
        self.assertNotIn(created, self.rules())
        with self.assertRaises(KeyError):
            self.store.delete_reminder_rule(created["id"])
        with self.assertRaises(KeyError):
            self.store.delete_reminder_rule("missing-rule")

    def test_name_validation(self):
        invalid = ["", "   ", "名" * 101, None, 123, True, "名\x00字"]
        for name in invalid:
            with self.subTest(name=repr(name)[:40]):
                with self.assertRaises(ValidationError) as caught:
                    self.store.create_reminder_rule(valid_rule(name=name))
                self.assertRegex(str(caught.exception), r"[\u4e00-\u9fff]")
        self.assertEqual(len(self.rules()), 3)
        created = self.store.create_reminder_rule(valid_rule())
        with self.assertRaises(ValidationError):
            self.store.update_reminder_rule(created["id"], {"name": "名" * 101})
        self.assertEqual(self.store.list_reminder_rules()["rules"][-1], created)

    def test_kind_validation(self):
        for kind in ("", "nodex", "NODE", None, 1, True):
            with self.subTest(kind=repr(kind)):
                with self.assertRaises(ValidationError):
                    self.store.create_reminder_rule(valid_rule(kind=kind))
        self.assertEqual(len(self.rules()), 3)

    def test_trigger_node_validation(self):
        # "installation" became an active workflow node; only unknown/blank triggers fail.
        for trigger in ("unknown", "", None, 1, True):
            with self.subTest(trigger=repr(trigger)):
                with self.assertRaises(ValidationError):
                    self.store.create_reminder_rule(
                        valid_rule(trigger_node=trigger,
                                   target_node="completion"))
        for trigger in ("safety", "start", "supervision", "completion",
                        "acceptance", "settlement", "materials", "installation",
                        "resources", "archive"):
            with self.subTest(trigger=trigger):
                created = self.store.create_reminder_rule(
                    valid_rule(name="触发" + trigger, trigger_node=trigger,
                               target_node="archive" if trigger != "archive" else "start"))
                self.assertEqual(created["trigger_node"], trigger)

    def test_target_node_validation(self):
        for target in ("unknown", "", None, 1, True, "material-receiv"):
            with self.subTest(target=repr(target)):
                with self.assertRaises(ValidationError):
                    self.store.create_reminder_rule(
                        valid_rule(trigger_node="start", target_node=target))
        for target in ("installation", "material-receive"):
            with self.subTest(target=target):
                created = self.store.create_reminder_rule(
                    valid_rule(name="目标" + target, trigger_node="materials",
                               target_node=target))
                self.assertEqual(created["target_node"], target)

    def test_node_rule_rejects_identical_trigger_and_target(self):
        for node in ("start", "supervision", "materials", "archive"):
            with self.subTest(node=node):
                with self.assertRaises(ValidationError) as caught:
                    self.store.create_reminder_rule(
                        valid_rule(trigger_node=node, target_node=node))
                self.assertIn("不能与触发节点相同", str(caught.exception))
        created = self.store.create_reminder_rule(valid_rule(
            trigger_node="start", target_node="completion"))
        with self.assertRaises(ValidationError):
            self.store.update_reminder_rule(created["id"],
                                            {"trigger_node": "completion"})
        with self.assertRaises(ValidationError):
            self.store.update_reminder_rule(created["id"], {"target_node": "start"})

    def test_material_rule_accepts_receipt_and_installation_targets(self):
        invalid = [
            {"kind": "material", "trigger_node": "supervision",
             "target_node": "material-receive"},
            {"kind": "material", "trigger_node": "materials",
             "target_node": "completion"},
        ]
        for payload in invalid:
            with self.subTest(payload=payload):
                with self.assertRaises(ValidationError):
                    self.store.create_reminder_rule(valid_rule(**payload))
        for target in ("material-receive", "installation"):
            created = self.store.create_reminder_rule(valid_rule(
                name="物料目标" + target, kind="material", trigger_node="materials",
                target_node=target, amount=7, unit="days"))
            self.assertEqual(created["target_node"], target)
        created = self.store.create_reminder_rule(valid_rule(
            kind="material", trigger_node="materials",
            target_node="material-receive"))
        with self.assertRaises(ValidationError):
            self.store.update_reminder_rule(created["id"], {"kind": "node",
                                                            "trigger_node": "materials",
                                                            "target_node": "materials"})
        updated = self.store.update_reminder_rule(created["id"], {"target_node": "installation"})
        self.assertEqual(updated["target_node"], "installation")

    def test_amount_and_unit_validation(self):
        for amount in (0, -1, 721, 366, 1.5, "24", True, None):
            # The amount is judged against the supplied unit: 366 is legal in
            # hours but not in days, so use days for the upper bound here.
            with self.subTest(amount=repr(amount), unit="days"):
                with self.assertRaises(ValidationError):
                    self.store.create_reminder_rule(
                        valid_rule(amount=amount, unit="days"))
        for amount in (0, -1, 721, 1.5, "24", True, None):
            with self.subTest(amount=repr(amount), unit="hours"):
                with self.assertRaises(ValidationError):
                    self.store.create_reminder_rule(
                        valid_rule(amount=amount, unit="hours"))
        for unit in ("", "weeks", "HOURS", None, 1, True):
            with self.subTest(unit=repr(unit)):
                with self.assertRaises(ValidationError):
                    self.store.create_reminder_rule(valid_rule(unit=unit))
        created = self.store.create_reminder_rule(
            valid_rule(amount=700, unit="hours"))
        # 700 hours is valid, but the same amount is not a valid day count.
        with self.assertRaises(ValidationError):
            self.store.update_reminder_rule(created["id"], {"unit": "days"})
        self.assertEqual(self.store.list_reminder_rules()["rules"][-1], created)

    def test_enabled_must_be_a_json_boolean(self):
        for enabled in (1, 0, "true", "1", None, "false"):
            with self.subTest(enabled=repr(enabled)):
                with self.assertRaises(ValidationError):
                    self.store.create_reminder_rule(valid_rule(enabled=enabled))
        created = self.store.create_reminder_rule(valid_rule(enabled=False))
        self.assertIs(created["enabled"], False)
        for enabled in (1, 0, "true", None):
            with self.subTest(update=enabled):
                with self.assertRaises(ValidationError):
                    self.store.update_reminder_rule(created["id"],
                                                    {"enabled": enabled})
        self.assertIs(self.store.list_reminder_rules()["rules"][-1]["enabled"], False)

    def test_missing_required_and_unknown_fields_are_rejected(self):
        for field in ("name", "kind", "trigger_node", "target_node",
                      "amount", "unit"):
            payload = valid_rule()
            del payload[field]
            with self.subTest(missing=field):
                with self.assertRaises(ValidationError):
                    self.store.create_reminder_rule(payload)
        for payload in (valid_rule(unknown=True),
                        valid_rule(created_at="2026-01-01T00:00:00+00:00"),
                        valid_rule(updated_at="2026-01-01T00:00:00+00:00"),
                        valid_rule(id="chosen-by-caller")):
            with self.subTest(payload=payload):
                with self.assertRaises(ValidationError):
                    self.store.create_reminder_rule(payload)
        self.assertEqual(len(self.rules()), 3)

    def test_deleting_one_default_never_resurrects_it_on_restart(self):
        rules = self.rules()
        deleted = rules[0]
        self.store.delete_reminder_rule(deleted["id"])
        reopened = Store(self.store.data_dir)
        remaining = reopened.list_reminder_rules()["rules"]
        self.assertEqual(len(remaining), 2)
        self.assertNotIn(deleted["id"], {rule["id"] for rule in remaining})

    def test_an_empty_table_is_reseeded_with_the_three_defaults(self):
        for rule in self.rules():
            self.store.delete_reminder_rule(rule["id"])
        self.assertEqual(self.rules(), [])
        reopened = Store(self.store.data_dir)
        rules = reopened.list_reminder_rules()["rules"]
        self.assertEqual(len(rules), 3)
        self.assertEqual({rule["name"] for rule in rules}, DEFAULT_NAMES)

    def test_manual_reminder_table_and_legacy_response_are_unchanged(self):
        reminder = self.store.create_reminder(
            {"title": "手工提醒", "due_date": "2026-12-01"})
        state = self.store.list_reminders()
        self.assertEqual(state["reminders"], [reminder])
        self.assertEqual(set(state), {"reminders", "rules"})
        self.assertEqual(state["rules"], {
            "installation_hours": 24, "material_days": 30,
            "installation_enabled": True, "material_enabled": True})
        self.assertEqual(len(self.rules()), 3)


class ReminderRuleApiTests(unittest.TestCase):
    def setUp(self):
        artifacts = ROOT / "test-artifacts"
        artifacts.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=artifacts,
                                                prefix="reminder-rules-api-")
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

    def get_rules(self):
        status, _, raw = self.call("/api/reminder-rules")
        self.assertEqual(status, 200, raw)
        return json.loads(raw)["rules"]

    def create_rule(self, payload=None):
        status, _, raw = self.call("/api/reminder-rules", "POST",
                                   payload or valid_rule(name="接口规则"))
        self.assertEqual(status, 201, raw)
        return json.loads(raw)["rule"]

    def test_get_defaults_without_token_and_exact_shape(self):
        status, headers, raw = self.call("/api/reminder-rules")
        self.assertEqual(status, 200, raw)
        self.assertEqual(headers["Cache-Control"], "no-store")
        value = json.loads(raw)
        self.assertEqual(set(value), {"rules"})
        rules = value["rules"]
        self.assertEqual(len(rules), 3)
        for rule in rules:
            self.assertEqual(set(rule), RULE_KEYS)
            self.assertIsInstance(rule["enabled"], bool)
        self.assertEqual({rule["name"] for rule in rules}, DEFAULT_NAMES)

    def test_post_create_read_patch_delete_cycle(self):
        created = self.create_rule({
            "name": "  自定义规则 ", "kind": "node",
            "trigger_node": "supervision", "target_node": "completion",
            "amount": 12, "unit": "hours", "enabled": False})
        self.assertEqual(created["name"], "自定义规则")
        self.assertIs(created["enabled"], False)
        self.assertIn(created, self.get_rules())
        path = "/api/reminder-rules/" + created["id"]
        status, _, raw = self.call(path, "PATCH", {"name": "改名",
                                                   "enabled": True})
        self.assertEqual(status, 200, raw)
        updated = json.loads(raw)["rule"]
        self.assertEqual(updated["name"], "改名")
        self.assertIs(updated["enabled"], True)
        self.assertEqual(updated["trigger_node"], "supervision")
        self.assertEqual(updated["amount"], 12)
        self.assertEqual(updated["created_at"], created["created_at"])
        status, _, raw = self.call(path, "DELETE")
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw), {"deleted": True})
        self.assertNotIn(updated, self.get_rules())

    def test_post_enabled_is_optional(self):
        payload = valid_rule(name="默认启用")
        payload.pop("enabled", None)
        created = self.create_rule(payload)
        self.assertIs(created["enabled"], True)

    def test_post_validation_returns_chinese_400_and_never_writes(self):
        invalid = [
            {},
            {"name": "仅名称"},
            valid_rule(name=""),
            valid_rule(name="   "),
            valid_rule(name="名" * 101),
            valid_rule(kind="other"),
            valid_rule(target_node="unknown"),
            valid_rule(trigger_node="start", target_node="start"),
            valid_rule(kind="material", trigger_node="supervision",
                       target_node="material-receive"),
            valid_rule(amount=0),
            valid_rule(amount=721, unit="hours"),
            valid_rule(amount=366, unit="days"),
            valid_rule(amount="24"),
            valid_rule(unit="weeks"),
            valid_rule(enabled=1),
            valid_rule(enabled="true"),
            valid_rule(unknown=True),
        ]
        for payload in invalid:
            with self.subTest(payload=repr(payload)[:140]):
                status, _, raw = self.call("/api/reminder-rules", "POST", payload)
                self.assertEqual(status, 400, raw)
                message = json.loads(raw)["error"]
                self.assertRegex(message, r"[\u4e00-\u9fff]")
        self.assertEqual(len(self.get_rules()), 3)

    def test_patch_validation_returns_400_and_keeps_the_rule(self):
        rule = self.create_rule(valid_rule(name="稳定规则", amount=300,
                                          unit="days"))
        path = "/api/reminder-rules/" + rule["id"]
        invalid = [
            {}, {"unknown": True}, {"name": ""}, {"name": "名" * 101},
            {"kind": "other"}, {"kind": "material"},
            {"trigger_node": "unknown"}, {"target_node": "unknown"},
            {"trigger_node": "completion"}, {"amount": 0},
            {"amount": 400},  # 400 days exceeds the day limit
            {"unit": "weeks"}, {"enabled": 1}, {"enabled": "true"},
        ]
        for payload in invalid:
            with self.subTest(payload=repr(payload)):
                status, _, raw = self.call(path, "PATCH", payload)
                self.assertEqual(status, 400, raw)
                self.assertRegex(json.loads(raw)["error"], r"[\u4e00-\u9fff]")
        self.assertIn(rule, self.get_rules())
        status, _, raw = self.call(path, "PATCH", {"amount": 400, "unit": "hours"})
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw)["rule"]["amount"], 400)

    def test_unknown_rule_id_is_404_for_patch_and_delete(self):
        for payload in ({}, {"name": "不存在"}):
            with self.subTest(payload=payload):
                status, _, _ = self.call("/api/reminder-rules/missing-rule",
                                         "PATCH", payload)
                self.assertEqual(status, 404)
        status, _, _ = self.call("/api/reminder-rules/missing-rule", "DELETE")
        self.assertEqual(status, 404)

    def test_all_writes_require_the_local_token(self):
        rule = self.create_rule(valid_rule(name="鉴权规则"))
        path = "/api/reminder-rules/" + rule["id"]
        for method, target, payload in (
                ("POST", "/api/reminder-rules", valid_rule(name="无令牌")),
                ("PATCH", path, {"name": "无令牌"}),
                ("DELETE", path, None)):
            for headers in ({"X-Local-Token": ""}, {"X-Local-Token": "wrong"}):
                with self.subTest(method=method, headers=headers):
                    status, _, raw = self.call(target, method, payload, headers)
                    self.assertEqual(status, 403, raw)
        rules = self.get_rules()
        self.assertIn(rule, rules)
        self.assertEqual(len(rules), 4)
        status, _, _ = self.call("/api/reminder-rules",
                                 headers={"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(status, 403)

    def test_defaults_are_preserved_after_crud_and_restart(self):
        created = self.create_rule(valid_rule(name="临时规则"))
        status, _, _ = self.call("/api/reminder-rules/" + created["id"], "DELETE")
        self.assertEqual(status, 200)
        rules = self.get_rules()
        self.assertEqual(len(rules), 3)
        self.assertEqual({rule["name"] for rule in rules}, DEFAULT_NAMES)
        reopened = Store(self.store.data_dir)
        self.assertEqual(len(reopened.list_reminder_rules()["rules"]), 3)
        self.assertEqual(reopened.list_reminders()["reminders"], [])

    def test_get_lists_rules_in_created_at_then_id_order(self):
        first = self.create_rule(valid_rule(name="接口先建"))
        second = self.create_rule(valid_rule(name="接口后建"))
        with closing(sqlite3.connect(self.store.db_path)) as connection:
            connection.execute("UPDATE reminder_rules SET created_at=? WHERE id=?",
                               ("2026-03-02T00:00:00.000000+00:00", first["id"]))
            connection.execute("UPDATE reminder_rules SET created_at=? WHERE id=?",
                               ("2026-03-01T00:00:00.000000+00:00", second["id"]))
            connection.commit()
        rules = self.get_rules()
        ids = [rule["id"] for rule in rules if rule["id"] in
               {first["id"], second["id"]}]
        self.assertEqual(ids, [second["id"], first["id"]])


if __name__ == "__main__":
    unittest.main()
