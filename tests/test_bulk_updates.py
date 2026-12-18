"""Batch site editing, manual construction company and batch document status.

Every database is a temporary fixture owned by this module; no production store
is opened and no fixed listening port is used. The legacy fixture rebuilds the
pre-construction-company sites table with its own DDL, so changing Store._schema
cannot hide a missing in-place migration.
"""
import csv
import io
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
from storage import NODE_IDS, NODES, Store, ValidationError
import materials
import test_api


# The schema5 sites table exactly as it existed before the manual construction
# company column was added in place.
OLD_SCHEMA5_SITES = """CREATE TABLE sites (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id), type TEXT NOT NULL,
    actual_completed_at TEXT NOT NULL, notes TEXT NOT NULL,
    issues TEXT NOT NULL, source_labels TEXT NOT NULL, updated_at TEXT NOT NULL,
    problem_status TEXT CHECK(problem_status IN ('problem','normal','unknown')),
    resource_entry_name TEXT,
    dispatch_date TEXT NOT NULL DEFAULT '')"""


def snapshot(path, columns=None):
    """Read every table/column exactly, including raw JSON and meta strings."""
    with closing(sqlite3.connect(path)) as db:
        if columns is None:
            tables = [row[0] for row in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
            columns = {table: [row[1] for row in db.execute(f'PRAGMA table_info("{table}")')]
                       for table in tables}
        rows = {}
        for table, fields in columns.items():
            projection = ','.join('"' + field + '"' for field in fields)
            rows[table] = db.execute(
                f'SELECT {projection} FROM "{table}" ORDER BY rowid').fetchall()
        return columns, rows


def site_columns(path):
    with closing(sqlite3.connect(path)) as db:
        return [row for row in db.execute("PRAGMA table_info(sites)")]


def uid():
    return str(uuid.uuid4())


def line(quantity="10", allocations=(), name="光缆", unit="KM", spec="24芯"):
    return {"id": uid(), "material_name": name, "spec": spec, "unit": unit,
            "quantity": quantity,
            "allocations": [{"id": uid(), "site_id": site, "quantity": amount}
                            for site, amount in allocations]}


class ConstructionCompanyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="construction-company-",
                                                dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")

    def raw(self, site_id):
        with closing(sqlite3.connect(self.store.db_path)) as db:
            return db.execute("SELECT construction_company FROM sites WHERE id=?",
                              (site_id,)).fetchone()[0]

    def test_new_database_declares_non_null_blank_column_and_stays_schema5(self):
        column = {row[1]: row for row in site_columns(self.store.db_path)}["construction_company"]
        self.assertEqual(column[2], "TEXT")
        self.assertEqual(column[3], 1)          # NOT NULL
        self.assertEqual(column[4], "''")       # constant blank default
        manager = {row[1]: row for row in site_columns(self.store.db_path)}["construction_manager"]
        self.assertEqual(manager[2:5], ("TEXT", 1, "''"))
        self.assertEqual(self.store.bootstrap()["meta"]["schema_version"], 5)

    def test_construction_manager_round_trip_and_export(self):
        default = self.store.create_site({"name": "未填施工队长"})
        self.assertEqual(default["construction_manager"], "")
        created = self.store.create_site({"name": "队长测试站", "type": "基站",
                                          "construction_manager": "张队长"})
        self.assertEqual(created["construction_manager"], "张队长")
        changed = self.store.update_site(created["id"], {"construction_manager": "李队长"})
        self.assertEqual(changed["construction_manager"], "李队长")
        self.assertEqual(changed["name"], "队长测试站")
        self.assertEqual(self.store.update_site(created["id"], {"construction_manager": None})
                         ["construction_manager"], "")
        with self.assertRaises(ValidationError) as raised:
            self.store.create_site({"name": "超长", "construction_manager": "队" * 101})
        self.assertIn("施工队长", str(raised.exception))
        self.store.update_site(created["id"], {"construction_manager": "王队长"})
        rows = list(csv.reader(io.StringIO(self.store.export_csv([created["id"]]).lstrip("\ufeff"))))
        self.assertIn("施工队长", rows[0])
        self.assertEqual(rows[1][rows[0].index("施工队长")], "王队长")

    def test_create_patch_clear_and_reopen_round_trip(self):
        default = self.store.create_site({"name": "未填施工单位"})
        self.assertEqual(default["construction_company"], "")
        self.assertEqual(self.raw(default["id"]), "")
        created = self.store.create_site({"name": "创建时施工单位", "type": "基站",
                                          "construction_company": "示例施工队"})
        self.assertEqual(created["construction_company"], "示例施工队")
        self.assertEqual(self.raw(created["id"]), "示例施工队")
        changed = self.store.update_site(created["id"], {"construction_company": " 新施工队 "})
        # Manual text is stored exactly as entered (only the length is limited).
        self.assertEqual(changed["construction_company"], " 新施工队 ")
        self.assertEqual(changed["name"], "创建时施工单位")
        self.assertEqual(self.raw(created["id"]), " 新施工队 ")
        self.assertEqual(Store(self.store.data_dir).get_site(created["id"]), changed)
        cleared = self.store.update_site(created["id"], {"construction_company": ""})
        self.assertEqual(cleared["construction_company"], "")
        self.assertEqual(self.raw(created["id"]), "")
        nulled = self.store.update_site(created["id"], {"construction_company": None})
        self.assertEqual(nulled["construction_company"], "")

    def test_validation_boundaries_are_atomic_for_create_and_patch(self):
        site = self.store.create_site({"name": "保持原值", "notes": "原备注",
                                       "construction_company": "原施工队"})
        before = snapshot(self.store.db_path)
        invalid = [True, False, 0, 1, 1.5, [], {}, b"bytes", "含\x00空字符", "队" * 201]
        for value in invalid:
            with self.subTest(value=repr(value)[:40]):
                with self.assertRaises(ValidationError) as created:
                    self.store.create_site({"name": "不得新增", "construction_company": value})
                self.assertIn("施工单位", str(created.exception))
                with self.assertRaises(ValidationError) as patched:
                    self.store.update_site(site["id"], {"name": "不得改名", "notes": "不得改",
                                                        "construction_company": value})
                self.assertIn("施工单位", str(patched.exception))
                self.assertEqual(snapshot(self.store.db_path), before)
                self.assertEqual(self.store.get_site(site["id"]), site)
        # Exactly 200 characters is valid on both paths.
        boundary = "队" * 200
        self.assertEqual(self.store.update_site(site["id"], {
            "construction_company": boundary})["construction_company"], boundary)
        self.assertEqual(self.store.create_site({"name": "边界", "construction_company": boundary})
                         ["construction_company"], boundary)

    def test_bootstrap_single_get_and_csv_append_manual_column(self):
        filled = self.store.create_site({"name": "有施工单位", "type": "基站",
                                         "construction_company": "施工一队",
                                         "construction_manager": "张队长"})
        blank = self.store.create_site({"name": "无施工单位", "type": "机房"})
        state = self.store.bootstrap()
        self.assertEqual([site["construction_company"] for site in state["sites"]],
                         ["施工一队", ""])
        self.assertEqual(self.store.get_site(filled["id"])["construction_company"], "施工一队")
        self.assertEqual(self.store.get_site(blank["id"])["construction_company"], "")
        text = self.store.export_csv()
        self.assertTrue(text.startswith("\ufeff"))
        reader = csv.DictReader(io.StringIO(text.lstrip("\ufeff")))
        self.assertEqual(reader.fieldnames.count("施工单位（手工）"), 1)
        self.assertEqual(reader.fieldnames[-5], "施工单位（手工）")
        self.assertEqual(reader.fieldnames[-4], "施工队长")
        self.assertEqual(len(reader.fieldnames), 19 + 4 * len(NODES))
        rows = {row["站点ID"]: row for row in reader}
        self.assertEqual(rows[filled["id"]]["施工单位（手工）"], "施工一队")
        self.assertEqual(rows[filled["id"]]["施工队长"], "张队长")
        self.assertEqual(rows[blank["id"]]["施工单位（手工）"], "")
        self.assertEqual(rows[blank["id"]]["施工队长"], "")


class ConstructionCompanyMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="construction-migration-",
                                                dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path = self.root / "flow.sqlite3"

    def legacy_schema5_database(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(OLD_SCHEMA5_SITES)
            Store._schema(db)
            materials.create_schema(db)
            db.executemany("INSERT INTO meta VALUES(?,?)", [
                ("schema_version", "5"), ("seed_imported", "true"),
                ("seed_info", '{"original":"preserve raw metadata","candidate_sites":2}'),
                ("updated_at", '"historic meta timestamp"')])
            db.execute("INSERT INTO projects VALUES('old-project','P 01','旧项目','',0)")
            for index in range(2):
                db.execute("INSERT INTO sites VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", (
                    f"old-site-{index}", f"旧站点{index}", f" raw code {index} ",
                    "old-project", "原类型", "2025-01-02", f"旧备注\n保留{index}",
                    '["旧问题"]', '["旧来源"]', f"old-time-{index}",
                    (None, "problem")[index], (None, "原文案")[index],
                    ("2026-01-02", "")[index]))
                for node_id in NODE_IDS:
                    db.execute("INSERT INTO nodes VALUES(?,?,?,?,?,?)", (
                        f"old-site-{index}", node_id, "done", "2025-02-03",
                        "2025-03-04", f"旧节点{node_id}"))

    def test_legacy_column_is_added_old_rows_blank_and_schema_stays_5(self):
        self.legacy_schema5_database()
        columns, before = snapshot(self.path)
        self.assertNotIn("construction_company", columns["sites"])
        state = Store(self.root, self.root / "missing-seed-must-not-be-read").bootstrap()
        self.assertEqual(state["meta"]["schema_version"], 5)
        self.assertEqual([site["construction_company"] for site in state["sites"]], ["", ""])
        self.assertEqual([site["construction_manager"] for site in state["sites"]], ["", ""])
        added = [row for row in site_columns(self.path) if row[1] == "construction_company"]
        self.assertEqual(len(added), 1)
        self.assertEqual(added[0][2:5], ("TEXT", 1, "''"))
        manager_added = [row for row in site_columns(self.path) if row[1] == "construction_manager"]
        self.assertEqual(len(manager_added), 1)
        self.assertEqual(manager_added[0][2:5], ("TEXT", 1, "''"))
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT construction_company FROM sites ORDER BY rowid")
                             .fetchall(), [("",), ("",)])
            self.assertEqual(db.execute("SELECT construction_manager FROM sites ORDER BY rowid")
                             .fetchall(), [("",), ("",)])
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        # Every pre-existing column and row value is byte-for-byte unchanged.
        self.assertEqual(snapshot(self.path, columns)[1], before)
        # A migrated database accepts the new field through the batch writer.
        store = Store(self.root)
        self.assertEqual(store.bulk_update_sites(["old-site-0"], {
            "construction_company": "迁移后写入", "type": "基站"}), ["old-site-0"])
        migrated = store.get_site("old-site-0")
        self.assertEqual((migrated["construction_company"], migrated["type"]),
                         ("迁移后写入", "基站"))
        self.assertEqual(migrated["dispatch_date"], "2026-01-02")
        self.assertEqual(Store(self.root).get_site("old-site-1")["construction_company"], "")

    def test_repeated_startups_are_idempotent_and_never_rewrite_old_rows(self):
        self.legacy_schema5_database()
        columns, before = snapshot(self.path)
        upgraded = None
        for _ in range(3):
            Store(self.root).bootstrap()
            if upgraded is None:
                upgraded = snapshot(self.path)
            else:
                self.assertEqual(snapshot(self.path), upgraded)
        self.assertIn("construction_company", upgraded[0]["sites"])
        self.assertEqual(snapshot(self.path, columns)[1], before)
        self.assertEqual(len([row for row in site_columns(self.path)
                              if row[1] == "construction_company"]), 1)
        self.assertEqual(Store(self.root).get_site("old-site-0")["construction_company"], "")

    def test_preexisting_manual_values_are_never_overwritten_or_duplicated(self):
        self.legacy_schema5_database()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("ALTER TABLE sites ADD COLUMN construction_company "
                       "TEXT NOT NULL DEFAULT ''")
            db.execute("UPDATE sites SET construction_company='手工既有' WHERE id='old-site-0'")
        store = Store(self.root)
        self.assertEqual(store.get_site("old-site-0")["construction_company"], "手工既有")
        self.assertEqual(store.get_site("old-site-1")["construction_company"], "")
        before = snapshot(self.path)
        Store(self.root)
        self.assertEqual(snapshot(self.path), before)
        self.assertEqual(len([row for row in site_columns(self.path)
                              if row[1] == "construction_company"]), 1)


class BulkUpdateSitesTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="bulk-sites-", dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")
        self.sites = [self.store.create_site({"name": f"站点{index}", "type": "基站",
                                              "notes": f"备注{index}"})
                      for index in range(3)]
        self.project = self.store.create_project({"name": "批量项目", "code": "B-1"})

    def test_multi_field_update_applies_to_every_listed_site_and_dedupes(self):
        first, second, third = [site["id"] for site in self.sites]
        updated = self.store.bulk_update_sites([first, second, first], {
            "dispatch_date": "2026-07-08", "type": "机房",
            "project_id": self.project["id"], "problem_status": "problem",
            "construction_company": "批量施工队"})
        self.assertEqual(updated, [first, second])
        for site_id in (first, second):
            site = self.store.get_site(site_id)
            self.assertEqual(site["dispatch_date"], "2026-07-08")
            self.assertEqual(site["type"], "机房")
            self.assertEqual(site["project_id"], self.project["id"])
            self.assertEqual(site["problem_status"], "problem")
            self.assertEqual(site["construction_company"], "批量施工队")
        untouched = self.store.get_site(third)
        self.assertEqual(untouched["dispatch_date"], "")
        self.assertEqual(untouched["type"], "基站")
        self.assertIsNone(untouched["project_id"])
        self.assertEqual(untouched["construction_company"], "")
        self.assertEqual(Store(self.store.data_dir).get_site(first)["type"], "机房")

    def test_only_requested_fields_change_and_blank_values_clear(self):
        target = self.store.update_site(self.sites[0]["id"], {
            "dispatch_date": "2026-01-02", "type": "基站",
            "construction_company": "原施工队", "project_id": self.project["id"],
            "problem_status": "normal"})
        nodes = target["nodes"]
        self.store.bulk_update_sites([target["id"]], {"type": "机房"})
        after = self.store.get_site(target["id"])
        for key in ("id", "name", "code", "notes", "dispatch_date", "construction_company",
                    "project_id", "problem_status"):
            self.assertEqual(after[key], target[key], key)
        self.assertEqual(after["nodes"], nodes)
        self.assertEqual(after["type"], "机房")
        self.assertNotEqual(after["updated_at"], target["updated_at"])
        cleared = self.store.bulk_update_sites([target["id"]], {
            "dispatch_date": "", "construction_company": "", "type": None,
            "project_id": None})
        self.assertEqual(cleared, [target["id"]])
        site = self.store.get_site(target["id"])
        self.assertEqual(site["dispatch_date"], "")
        self.assertEqual(site["construction_company"], "")
        self.assertEqual(site["type"], "")
        self.assertIsNone(site["project_id"])
        self.assertEqual(site["problem_status"], "normal")
        self.assertEqual(site["nodes"], nodes)

    def test_every_invalid_batch_is_rejected_before_anything_is_written(self):
        first, second, _third = [site["id"] for site in self.sites]
        self.store.bulk_update_sites([first], {"construction_company": "先有值"})
        before = snapshot(self.store.db_path)
        invalid = [
            ([], {"type": "机房"}),
            (None, {"type": "机房"}),
            ("not-a-list", {"type": "机房"}),
            ([first, "missing-site"], {"type": "机房"}),
            ([first], {}),
            (None, {}),
            ([first], {"name": "不允许改名"}),
            ([first], {"notes": "不允许"}),
            ([first], {"dispatch_date": "2026-02-30"}),
            ([first], {"dispatch_date": "2026-1-01"}),
            ([first], {"dispatch_date": "20260101"}),
            ([first], {"dispatch_date": None}),
            ([first], {"project_id": uid()}),
            ([first], {"problem_status": "yes"}),
            ([first], {"problem_status": None}),
            ([first], {"type": "类" * 201}),
            ([first], {"construction_company": "队" * 201}),
            ([first], {"type": "机房", "problem_status": "broken"}),
        ]
        for ids, updates in invalid:
            with self.subTest(ids=ids, updates=updates):
                with self.assertRaises(ValidationError):
                    self.store.bulk_update_sites(ids, updates)
                self.assertEqual(snapshot(self.store.db_path), before)
        site = self.store.get_site(first)
        self.assertEqual(site["type"], "基站")
        self.assertEqual(site["construction_company"], "先有值")
        self.assertIsNone(site["project_id"])
        self.assertEqual(site["problem_status"], "unknown")
        # An unknown site after a valid id must still leave that valid id alone.
        with self.assertRaises(ValidationError) as missing:
            self.store.bulk_update_sites([second, "missing-site"], {"type": "机房"})
        self.assertIn("站点不存在", str(missing.exception))
        self.assertEqual(self.store.get_site(second)["type"], "基站")
        self.assertEqual(snapshot(self.store.db_path), before)
        self.assertEqual(len(self.store.bootstrap()["sites"]), 3)


class BulkSetStatusTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="bulk-status-", dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")
        self.sites = [self.store.create_site({"name": name}) for name in ("A", "B")]

    def create(self, **fields):
        return self.store.create_material_document({"id": uid(), **fields})

    def reviewable(self):
        return self.create(channel="paper", mode="physical",
                           lines=[line("2", [(self.sites[0]["id"], "2")])])

    def test_needs_review_voided_requested_and_received_all_succeed(self):
        first, second = self.reviewable(), self.reviewable()
        result = self.store.bulk_set_status([first["id"], second["id"], first["id"]],
                                            "needs_review")
        self.assertEqual(result, {"updated": [first["id"], second["id"]], "failed": []})
        for identifier, version in ((first["id"], 2), (second["id"], 2)):
            site = self.store.get_material_document(identifier)
            self.assertEqual(site["status"], "needs_review")
            self.assertEqual(site["version"], version)
        voided = self.store.bulk_set_status([second["id"]], "voided")
        self.assertEqual(voided, {"updated": [second["id"]], "failed": []})
        self.assertEqual(self.store.get_material_document(second["id"])["status"], "voided")
        requested = self.store.bulk_set_status([first["id"]], "requested")
        self.assertEqual(requested, {"updated": [first["id"]], "failed": []})
        self.assertEqual(self.store.get_material_document(first["id"])["status"], "requested")
        received = self.store.bulk_set_status([first["id"]], "received")
        self.assertEqual(received, {"updated": [first["id"]], "failed": []})
        doc = self.store.get_material_document(first["id"])
        self.assertEqual(doc["status"], "received")
        self.assertEqual(doc["version"], 4)
        # The single-document PATCH pipeline still sees the same aggregate.
        self.assertEqual(doc["lines"][0]["allocations"][0]["site_id"], self.sites[0]["id"])

    def test_one_failure_is_reported_and_never_changes_that_document(self):
        good = self.reviewable()
        missing_number = self.create(channel="pms", mode="writeoff",
                                     lines=[line("2", [(self.sites[1]["id"], "2")])])
        # A retained but still-unassigned allocation can stay in a draft; it is
        # exactly what the single-document PATCH rules reject on 已申领/已领用.
        missing_allocation = self.create(channel="paper", mode="physical",
                                         lines=[line("2", [(None, None)])])
        before = {doc["id"]: self.store.get_material_document(doc["id"])
                  for doc in (good, missing_number, missing_allocation)}
        result = self.store.bulk_set_status(
            [missing_number["id"], good["id"], missing_allocation["id"]], "received")
        self.assertEqual(result["updated"], [good["id"]])
        self.assertEqual([item["id"] for item in result["failed"]],
                         [missing_number["id"], missing_allocation["id"]])
        self.assertIn("PMS单据", result["failed"][0]["reason"])
        self.assertIn("分配", result["failed"][1]["reason"])
        self.assertEqual(self.store.get_material_document(good["id"])["status"], "received")
        for identifier in (missing_number["id"], missing_allocation["id"]):
            # Failed documents are byte-for-byte unchanged, including version.
            self.assertEqual(self.store.get_material_document(identifier), before[identifier])
            self.assertEqual(before[identifier]["status"], "draft")

    def test_unknown_document_is_a_failed_entry_not_a_batch_error(self):
        good = self.reviewable()
        missing = uid()
        result = self.store.bulk_set_status([good["id"], missing], "needs_review")
        self.assertEqual(result["updated"], [good["id"]])
        self.assertEqual(result["failed"], [{"id": missing, "reason": "物资单据不存在"}])
        self.assertEqual(self.store.get_material_document(good["id"])["status"], "needs_review")

    def test_empty_ids_and_invalid_status_are_rejected_without_changes(self):
        doc = self.reviewable()
        before = self.store.get_material_document(doc["id"])
        for ids in ([], None, "not-a-list", [None], ["not-a-uuid"]):
            with self.subTest(ids=ids):
                with self.assertRaises(ValidationError):
                    self.store.bulk_set_status(ids, "needs_review")
        for status in (None, "", "approved", "Draft", " received", ["draft"], True, 1):
            with self.subTest(status=status):
                with self.assertRaises(ValidationError):
                    self.store.bulk_set_status([doc["id"]], status)
        self.assertEqual(self.store.get_material_document(doc["id"]), before)
        self.assertEqual(self.store.materials_bootstrap()["summary"]["needs_review_count"], 0)


class BulkApiTests(unittest.TestCase):
    setUp = test_api.LocalApiTests.setUp
    tearDown = test_api.LocalApiTests.tearDown
    call = test_api.LocalApiTests.call

    def test_site_bulk_update_route_round_trip_and_errors(self):
        first = self.store.create_site({"name": "批量A"})
        second = self.store.create_site({"name": "批量B"})
        status, _, raw = self.call('/api/sites/bulk-update', 'POST', {
            "ids": [first["id"], second["id"], first["id"]],
            "updates": {"type": "机房", "construction_company": "接口施工队",
                        "problem_status": "normal"}})
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw)["updated"], [first["id"], second["id"]])
        site = json.loads(self.call('/api/sites/' + first["id"])[2])["site"]
        self.assertEqual((site["type"], site["construction_company"], site["problem_status"]),
                         ("机房", "接口施工队", "normal"))
        invalid = [
            {"ids": [], "updates": {"type": "机房"}},
            {"ids": [first["id"]], "updates": {}},
            {"ids": [first["id"]], "updates": {"name": "改名"}},
            {"ids": [first["id"]], "updates": {"dispatch_date": "2026-02-30"}},
            {"ids": [first["id"]], "updates": {"project_id": uid()}},
            {"ids": [first["id"]], "updates": {"problem_status": "yes"}},
            {"ids": [first["id"], "missing-site"], "updates": {"type": "基站"}},
            {"ids": [first["id"]], "updates": {"type": "机房"}, "extra": 1},
        ]
        for payload in invalid:
            with self.subTest(payload=payload):
                status, _, raw = self.call('/api/sites/bulk-update', 'POST', payload)
                self.assertEqual(status, 400, raw)
                self.assertIn("error", json.loads(raw))
        unchanged = json.loads(self.call('/api/sites/' + first["id"])[2])["site"]
        self.assertEqual(unchanged["type"], "机房")
        self.assertEqual(unchanged["construction_company"], "接口施工队")

    def test_material_bulk_status_route_returns_updated_and_failed(self):
        site = self.store.create_site({"name": "接口站点"})
        good = self.store.create_material_document({
            "id": uid(), "channel": "paper", "mode": "physical",
            "lines": [line("2", [(site["id"], "2")])]})
        broken = self.store.create_material_document({
            "id": uid(), "channel": "pms", "mode": "writeoff",
            "lines": [line("2", [(site["id"], "2")])]})
        status, _, raw = self.call('/api/materials/documents/bulk-status', 'POST',
                                   {"ids": [good["id"], broken["id"]], "status": "received"})
        self.assertEqual(status, 200, raw)
        body = json.loads(raw)
        self.assertEqual(body["updated"], [good["id"]])
        self.assertEqual(len(body["failed"]), 1)
        self.assertEqual(body["failed"][0]["id"], broken["id"])
        self.assertTrue(body["failed"][0]["reason"])
        self.assertEqual(json.loads(self.call('/api/materials/documents/' + good["id"])
                                    [2])["document"]["status"], "received")
        for payload in ({"ids": [], "status": "draft"},
                        {"ids": [good["id"]], "status": "approved"},
                        {"ids": [good["id"]]},
                        {"ids": [good["id"]], "status": "draft", "extra": 1}):
            with self.subTest(payload=payload):
                status, _, raw = self.call('/api/materials/documents/bulk-status',
                                           'POST', payload)
                self.assertEqual(status, 400, raw)

    def test_both_batch_posts_require_the_local_token(self):
        site = self.store.create_site({"name": "鉴权站点"})
        doc = self.store.create_material_document({"id": uid()})
        site_before = self.store.get_site(site["id"])
        doc_before = self.store.get_material_document(doc["id"])
        for path, payload in (
                ('/api/sites/bulk-update',
                 {"ids": [site["id"]], "updates": {"type": "机房"}}),
                ('/api/materials/documents/bulk-status',
                 {"ids": [doc["id"]], "status": "needs_review"})):
            for headers in ({'X-Local-Token': ''}, {'X-Local-Token': 'wrong-token'},
                            {'Origin': 'https://example.invalid'},
                            {'Sec-Fetch-Site': 'cross-site'}):
                with self.subTest(path=path, headers=headers):
                    status, _, _ = self.call(path, 'POST', payload, headers)
                    self.assertEqual(status, 403)
        self.assertEqual(self.store.get_site(site["id"]), site_before)
        self.assertEqual(self.store.get_material_document(doc["id"]), doc_before)


if __name__ == "__main__":
    unittest.main()
