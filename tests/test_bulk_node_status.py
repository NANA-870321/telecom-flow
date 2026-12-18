"""Bulk node-status editing inside POST /api/sites/bulk-update.

Every database is a temporary fixture owned by this module; no production store
is opened and no fixed listening port is used. The batch contract is narrow:
``updates.nodes`` maps a real node id to one of the four legal statuses, writes
only ``nodes.status`` and leaves date/due_date/note (and every other node)
untouched.
"""
import json
import sqlite3
import sys
import tempfile
import unittest
import uuid
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from storage import NODE_IDS, Store, ValidationError
import test_api


def snapshot(path):
    """Read every base table row exactly, so a rejected batch is provably a no-op."""
    with closing(sqlite3.connect(path)) as db:
        tables = [row[0] for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
        rows = {}
        for table in tables:
            rows[table] = db.execute(
                f'SELECT * FROM "{table}" ORDER BY rowid').fetchall()
        return rows


class BulkNodeStatusTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(
            prefix="bulk-node-status-", dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")
        self.first = self.store.create_site({"name": "节点站点A", "type": "基站",
                                             "notes": "A备注"})
        self.second = self.store.create_site({"name": "节点站点B"})

    def test_single_node_status_applies_to_every_site_and_keeps_metadata(self):
        first, second = self.first["id"], self.second["id"]
        self.store.update_site(first, {"nodes": {"safety": {
            "date": "2026-01-02", "due_date": "2026-02-03",
            "note": "A 原安全交底备注"}}})
        self.store.update_site(second, {"nodes": {"safety": {
            "status": "in_progress", "date": "2025-12-31",
            "due_date": "2026-01-15", "note": "B 原安全交底备注"}}})
        before = {site_id: self.store.get_site(site_id)["nodes"]["safety"]
                  for site_id in (first, second)}
        updated = self.store.bulk_update_sites(
            [first, second, first], {"nodes": {"safety": "done"}})
        self.assertEqual(updated, [first, second])
        for site_id in (first, second):
            node = self.store.get_site(site_id)["nodes"]["safety"]
            self.assertEqual(node, dict(before[site_id], status="done"))
            self.assertEqual(node["date"], before[site_id]["date"])
            self.assertEqual(node["due_date"], before[site_id]["due_date"])
            self.assertEqual(node["note"], before[site_id]["note"])

    def test_multiple_nodes_in_one_submission(self):
        first, second = self.first["id"], self.second["id"]
        statuses = {"safety": "done", "start": "in_progress",
                    "installation": "not_started", "archive": "unknown"}
        self.assertEqual(
            self.store.bulk_update_sites([first, second], {"nodes": statuses}),
            [first, second])
        for site_id in (first, second):
            nodes = self.store.get_site(site_id)["nodes"]
            for node_id, status in statuses.items():
                self.assertEqual(nodes[node_id]["status"], status, node_id)
                self.assertEqual((nodes[node_id]["date"], nodes[node_id]["due_date"],
                                  nodes[node_id]["note"]), ("", "", ""), node_id)

    def test_nodes_combine_with_site_field_updates(self):
        project = self.store.create_project({"name": "同批项目", "code": "B-2"})
        first, second = self.first["id"], self.second["id"]
        updated = self.store.bulk_update_sites([first, second], {
            "nodes": {"safety": "done", "installation": "in_progress"},
            "dispatch_date": "2026-07-08", "type": "机房",
            "project_id": project["id"], "problem_status": "problem",
            "construction_company": "同批施工队"})
        self.assertEqual(updated, [first, second])
        for site_id in (first, second):
            site = self.store.get_site(site_id)
            self.assertEqual(site["nodes"]["safety"]["status"], "done")
            self.assertEqual(site["nodes"]["installation"]["status"], "in_progress")
            self.assertEqual(site["nodes"]["acceptance"]["status"], "not_started")
            self.assertEqual(site["dispatch_date"], "2026-07-08")
            self.assertEqual(site["type"], "机房")
            self.assertEqual(site["project_id"], project["id"])
            self.assertEqual(site["problem_status"], "problem")
            self.assertEqual(site["construction_company"], "同批施工队")

    def test_invalid_nodes_are_rejected_before_any_write(self):
        first, second = self.first["id"], self.second["id"]
        self.store.bulk_update_sites([first], {"nodes": {"safety": "done"}})
        before = snapshot(self.store.db_path)
        invalid = [
            {"nodes": {}},
            {"nodes": None},
            {"nodes": []},
            {"nodes": "safety"},
            {"nodes": {"unknown-node": "done"}},
            {"nodes": {"installation ": "done"}},
            {"nodes": {"safety": "approved"}},
            {"nodes": {"safety": None}},
            {"nodes": {"safety": True}},
            {"nodes": {"safety": 1}},
            {"nodes": {"safety": "done", "start": "broken"}},
            {"nodes": {"safety": "done"}, "name": "不允许改名"},
            {"nodes": {"nope": "done"}, "type": "机房"},
        ]
        for updates in invalid:
            for site_ids in ([first], [first, second]):
                with self.subTest(updates=updates, site_ids=site_ids):
                    with self.assertRaises(ValidationError):
                        self.store.bulk_update_sites(site_ids, updates)
                    self.assertEqual(snapshot(self.store.db_path), before)
        node = self.store.get_site(first)["nodes"]["safety"]
        self.assertEqual(node["status"], "done")
        self.assertEqual(self.store.get_site(first)["type"], "基站")

    def test_missing_site_is_rejected_without_partial_write(self):
        first = self.first["id"]
        before = self.store.get_site(first)
        for missing in ("missing-site", str(uuid.uuid4())):
            with self.subTest(missing=missing):
                with self.assertRaises(ValidationError) as raised:
                    self.store.bulk_update_sites(
                        [first, missing], {"nodes": {"safety": "done"}})
                self.assertIn("站点不存在", str(raised.exception))
                self.assertEqual(self.store.get_site(first), before)

    def test_bulk_status_is_visible_in_get_and_bootstrap(self):
        first, second = self.first["id"], self.second["id"]
        self.store.bulk_update_sites([first, second],
                                     {"nodes": {"acceptance": "done"}})
        self.assertEqual(self.store.get_site(first)["nodes"]["acceptance"]["status"],
                         "done")
        by_id = {site["id"]: site for site in self.store.bootstrap()["sites"]}
        for site_id in (first, second):
            self.assertEqual(by_id[site_id]["nodes"]["acceptance"]["status"], "done")
        reopened = Store(self.store.data_dir)
        self.assertEqual(reopened.get_site(second)["nodes"]["acceptance"]["status"],
                         "done")
        reopened_by_id = {site["id"]: site for site in reopened.bootstrap()["sites"]}
        self.assertEqual(reopened_by_id[first]["nodes"]["acceptance"]["status"], "done")

    def test_legacy_site_without_node_row_is_backfilled(self):
        first, second = self.first["id"], self.second["id"]
        with closing(sqlite3.connect(self.store.db_path)) as db, db:
            db.execute("DELETE FROM nodes WHERE site_id=? AND node_id='installation'",
                       (first,))
            self.assertEqual(db.execute(
                "SELECT COUNT(*) FROM nodes WHERE site_id=?",
                (first,)).fetchone()[0], len(NODE_IDS) - 1)
            other_before = {row[0]: tuple(row[1:]) for row in db.execute(
                "SELECT node_id,status,date,due_date,note FROM nodes "
                "WHERE site_id=? AND node_id<>'installation'", (first,))}
        updated = self.store.bulk_update_sites(
            [first, second], {"nodes": {"installation": "done"}})
        self.assertEqual(updated, [first, second])
        site = self.store.get_site(first)
        self.assertEqual(site["nodes"]["installation"],
                         {"status": "done", "date": "", "due_date": "", "note": ""})
        with closing(sqlite3.connect(self.store.db_path)) as db:
            row = db.execute(
                "SELECT status,date,due_date,note FROM nodes "
                "WHERE site_id=? AND node_id='installation'", (first,)).fetchone()
            count = db.execute("SELECT COUNT(*) FROM nodes WHERE site_id=?",
                               (first,)).fetchone()[0]
            other_after = {item[0]: tuple(item[1:]) for item in db.execute(
                "SELECT node_id,status,date,due_date,note FROM nodes "
                "WHERE site_id=? AND node_id<>'installation'", (first,))}
        self.assertEqual(tuple(row), ("done", "", "", ""))
        self.assertEqual(count, len(NODE_IDS))
        self.assertEqual(other_after, other_before)
        # The site that already had the row keeps its metadata and changes only
        # the requested status.
        second_node = self.store.get_site(second)["nodes"]["installation"]
        self.assertEqual(second_node["status"], "done")
        self.assertEqual((second_node["date"], second_node["due_date"],
                          second_node["note"]), ("", "", ""))

    def test_other_nodes_and_design_change_fields_are_untouched(self):
        first = self.store.create_site({
            "name": "设计变更站点", "design_change_status": "in_progress",
            "design_change_date": "2026-03-04", "design_change_note": "设计变更说明"})
        before = self.store.get_site(first["id"])
        self.store.bulk_update_sites([first["id"]],
                                     {"nodes": {"safety": "done"}})
        after = self.store.get_site(first["id"])
        for node_id in NODE_IDS:
            if node_id == "safety":
                continue
            self.assertEqual(after["nodes"][node_id], before["nodes"][node_id], node_id)
        for field in ("design_change_status", "design_change_date",
                      "design_change_note"):
            self.assertEqual(after[field], before[field], field)
        self.assertEqual(after["nodes"]["safety"]["status"], "done")
        self.assertEqual(after["nodes"]["safety"]["date"],
                         before["nodes"]["safety"]["date"])
        self.assertEqual(after["nodes"]["safety"]["due_date"],
                         before["nodes"]["safety"]["due_date"])
        self.assertEqual(after["nodes"]["safety"]["note"],
                         before["nodes"]["safety"]["note"])

    def test_sql_failure_rolls_back_every_site_in_the_batch(self):
        first, second = self.first["id"], self.second["id"]
        with closing(sqlite3.connect(self.store.db_path)) as db, db:
            db.execute(f"""CREATE TRIGGER fail_second_safety
                BEFORE UPDATE ON nodes
                WHEN old.site_id = '{second}' AND old.node_id = 'safety'
                BEGIN SELECT RAISE(ABORT, 'forced node failure'); END""")
        before = snapshot(self.store.db_path)
        with self.assertRaises(sqlite3.IntegrityError) as raised:
            self.store.bulk_update_sites([first, second],
                                         {"nodes": {"safety": "done"}})
        self.assertIn("forced node failure", str(raised.exception))
        self.assertEqual(snapshot(self.store.db_path), before)
        self.assertEqual(self.store.get_site(first)["nodes"]["safety"]["status"],
                         "not_started")


class BulkNodeStatusApiTests(unittest.TestCase):
    setUp = test_api.LocalApiTests.setUp
    tearDown = test_api.LocalApiTests.tearDown
    call = test_api.LocalApiTests.call

    def test_route_accepts_nodes_and_rejects_invalid_payloads(self):
        first = self.store.create_site({"name": "接口节点A"})
        second = self.store.create_site({"name": "接口节点B"})
        status, _, raw = self.call('/api/sites/bulk-update', 'POST', {
            "ids": [first["id"], second["id"], first["id"]],
            "updates": {"nodes": {"safety": "done", "installation": "in_progress"},
                        "type": "机房"}})
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw), {"updated": [first["id"], second["id"]]})
        site = json.loads(self.call('/api/sites/' + first["id"])[2])["site"]
        self.assertEqual(site["nodes"]["safety"]["status"], "done")
        self.assertEqual(site["nodes"]["installation"]["status"], "in_progress")
        self.assertEqual(site["type"], "机房")
        bootstrap = json.loads(self.call('/api/bootstrap')[2])
        by_id = {item["id"]: item for item in bootstrap["sites"]}
        self.assertEqual(by_id[second["id"]]["nodes"]["safety"]["status"], "done")
        self.assertEqual(by_id[second["id"]]["nodes"]["installation"]["status"],
                         "in_progress")
        for updates in ({"nodes": {}}, {"nodes": {"nope": "done"}},
                        {"nodes": {"safety": "approved"}},
                        {"nodes": {"safety": "not_started"}, "name": "改名"},
                        {"nodes": {"safety": "not_started"}, "node": "done"}):
            with self.subTest(updates=updates):
                status, _, raw = self.call('/api/sites/bulk-update', 'POST',
                                           {"ids": [first["id"], second["id"]],
                                            "updates": updates})
                self.assertEqual(status, 400, raw)
                self.assertIn("error", json.loads(raw))
        unchanged = json.loads(self.call('/api/sites/' + first["id"])[2])["site"]
        self.assertEqual(unchanged["nodes"]["safety"]["status"], "done")
        self.assertEqual(unchanged["nodes"]["installation"]["status"], "in_progress")
        self.assertEqual(unchanged["type"], "机房")


if __name__ == "__main__":
    unittest.main()
