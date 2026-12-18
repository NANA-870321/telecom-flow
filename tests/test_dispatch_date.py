"""Editable dispatch date (派单日期) on the site ledger, schema stays 5.

Every writable database is a temporary fixture under this tests folder. The
legacy fixture builds the pre-dispatch sites table with its own DDL so that
changing Store._schema cannot hide a missing migration.
"""
import csv
import io
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from storage import NODE_IDS, NODES, Store, ValidationError
import materials


# The schema5 sites table as it existed before the editable dispatch date.
OLD_SCHEMA5_SITES = """CREATE TABLE sites (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id), type TEXT NOT NULL,
    actual_completed_at TEXT NOT NULL, notes TEXT NOT NULL,
    issues TEXT NOT NULL, source_labels TEXT NOT NULL, updated_at TEXT NOT NULL,
    problem_status TEXT CHECK(problem_status IN ('problem','normal','unknown')),
    resource_entry_name TEXT)"""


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
        return {row[1]: row for row in db.execute("PRAGMA table_info(sites)")}


class DispatchDateStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="dispatch-date-", dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")

    def raw(self, site_id):
        with closing(sqlite3.connect(self.store.db_path)) as db:
            return db.execute("SELECT dispatch_date FROM sites WHERE id=?",
                              (site_id,)).fetchone()[0]

    def test_new_database_declares_blank_non_null_column_and_stays_version_5(self):
        column = site_columns(self.store.db_path)["dispatch_date"]
        self.assertEqual(column[2], "TEXT")
        self.assertEqual(column[3], 1)          # NOT NULL
        self.assertEqual(column[4], "''")       # constant blank default
        self.assertEqual(self.store.bootstrap()["meta"]["schema_version"], 5)
        with closing(sqlite3.connect(self.store.db_path)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sites").fetchone()[0], 0)
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_create_without_value_defaults_to_blank_and_with_value_round_trips(self):
        blank = self.store.create_site({"name": "未派单站点"})
        self.assertEqual(blank["dispatch_date"], "")
        self.assertEqual(self.raw(blank["id"]), "")
        dated = self.store.create_site({"name": "已派单站点", "type": "基站",
                                        "dispatch_date": "2026-01-02"})
        self.assertEqual(dated["dispatch_date"], "2026-01-02")
        self.assertEqual(self.raw(dated["id"]), "2026-01-02")
        self.assertEqual(dated["type"], "基站")
        self.assertEqual(dated["actual_completed_at"], "")
        self.assertEqual(Store(self.store.data_dir).get_site(dated["id"]), dated)

    def test_create_default_is_blank_for_spreadsheet_import_too(self):
        result = self.store.import_sites([{"name": "导入站点", "code": "C1", "type": "基站"}])
        self.assertEqual(len(result["created"]), 1)
        self.assertEqual(result["created"][0]["dispatch_date"], "")

    def test_patch_sets_changes_and_clears_only_dispatch_date(self):
        site = self.store.create_site({"name": "站点", "notes": "独立备注",
                                       "actual_completed_at": "2026-03-04"})
        changed = self.store.update_site(site["id"], {"dispatch_date": "2026-05-06"})
        self.assertEqual(changed["dispatch_date"], "2026-05-06")
        self.assertEqual(changed["notes"], "独立备注")
        self.assertEqual(changed["actual_completed_at"], "2026-03-04")
        self.assertEqual(changed["nodes"], site["nodes"])
        leap = self.store.update_site(site["id"], {"dispatch_date": "2024-02-29"})
        self.assertEqual(leap["dispatch_date"], "2024-02-29")
        self.assertEqual(self.raw(site["id"]), "2024-02-29")
        cleared = self.store.update_site(site["id"], {"dispatch_date": ""})
        self.assertEqual(cleared["dispatch_date"], "")
        self.assertEqual(self.raw(site["id"]), "")
        self.assertEqual(cleared["notes"], "独立备注")
        self.assertEqual(cleared["actual_completed_at"], "2026-03-04")
        self.assertEqual(Store(self.store.data_dir).get_site(site["id"]), cleared)

    def test_node_saves_and_site_updates_leave_dispatch_date_untouched(self):
        site = self.store.create_site({"name": "站点", "dispatch_date": "2026-01-02"})
        saved = self.store.update_site(site["id"], {"nodes": {
            "materials": {"status": "in_progress", "note": "节点保存"},
            "archive": {"status": "done", "date": "2026-02-03"}}})
        self.assertEqual(saved["dispatch_date"], "2026-01-02")
        self.assertEqual(saved["nodes"]["materials"]["note"], "节点保存")
        renamed = self.store.update_site(site["id"], {"name": "改名站点", "notes": "新备注"})
        self.assertEqual(renamed["dispatch_date"], "2026-01-02")
        self.assertEqual(renamed["nodes"]["materials"]["note"], "节点保存")
        self.assertEqual(renamed["nodes"]["archive"]["date"], "2026-02-03")
        relative = self.store.update_site(site["id"], {"nodes": {"archive": {"note": "再保存"}}})
        self.assertEqual(relative["dispatch_date"], "2026-01-02")

    def test_invalid_values_are_rejected_atomically_for_create_and_patch(self):
        site = self.store.create_site({"name": "原站点", "dispatch_date": "2026-01-02"})
        before = snapshot(self.store.db_path)
        invalid = ["2026-13-01", "2026-02-30", "2025-02-29", "2026/01/01", "2026-1-01",
                   "20260101", " 2026-01-02", "2026-01-02 ", "2026-01-02x", "2026-00-10",
                   "2026-01-32", "0000-01-01", "2026-01-02\n",
                   None, True, False, 20260102, 1.5, [], {}, b"2026-01-02"]
        for value in invalid:
            with self.subTest(value=repr(value)[:60]):
                with self.assertRaises(ValidationError) as created:
                    self.store.create_site({"name": "不得新建", "dispatch_date": value})
                self.assertIn("派单日期", str(created.exception))
                with self.assertRaises(ValidationError) as patched:
                    self.store.update_site(site["id"], {
                        "name": "不得改名", "dispatch_date": value,
                        "nodes": {"resources": {"status": "done"}}})
                self.assertIn("派单日期", str(patched.exception))
                self.assertEqual(snapshot(self.store.db_path), before)
                self.assertEqual(self.store.get_site(site["id"]), site)

    def test_bootstrap_get_and_csv_expose_dispatch_date_before_type(self):
        dated = self.store.create_site({"name": "已派单", "type": "基站",
                                        "dispatch_date": "2026-06-07"})
        blank = self.store.create_site({"name": "空派单", "type": "机房"})
        state = self.store.bootstrap()
        self.assertEqual([site["dispatch_date"] for site in state["sites"]],
                         ["2026-06-07", ""])
        self.assertEqual(self.store.get_site(dated["id"])["dispatch_date"], "2026-06-07")
        self.assertEqual(self.store.get_site(blank["id"])["dispatch_date"], "")
        text = self.store.export_csv()
        self.assertTrue(text.startswith("\ufeff"))
        reader = csv.DictReader(io.StringIO(text.lstrip("\ufeff")))
        rows = {row["站点ID"]: row for row in reader}
        self.assertEqual(len(reader.fieldnames), 19 + 4 * len(NODES))
        self.assertEqual(reader.fieldnames.count("派单日期"), 1)
        index = reader.fieldnames.index("派单日期")
        self.assertEqual(reader.fieldnames[index - 1], "项目编码")
        self.assertEqual(reader.fieldnames[index + 1], "立项日期")
        self.assertEqual(reader.fieldnames[index + 2], "类型")
        self.assertLess(index, reader.fieldnames.index("类型"))
        self.assertEqual(rows[dated["id"]]["派单日期"], "2026-06-07")
        self.assertEqual(rows[dated["id"]]["类型"], "基站")
        self.assertEqual(rows[blank["id"]]["派单日期"], "")

    def test_backup_keeps_dispatch_date_even_after_the_live_value_changes(self):
        site = self.store.create_site({"name": "备份站点", "dispatch_date": "2026-03-04"})
        backup_path = Path(self.store.backup()["path"])
        self.store.update_site(site["id"], {"dispatch_date": "2026-09-10"})
        with closing(sqlite3.connect(backup_path / "flow.sqlite3")) as db:
            self.assertEqual(db.execute("SELECT dispatch_date FROM sites WHERE id=?",
                                        (site["id"],)).fetchone()[0], "2026-03-04")
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.assertEqual(Store(backup_path).get_site(site["id"])["dispatch_date"],
                         "2026-03-04")
        self.assertEqual(self.store.get_site(site["id"])["dispatch_date"], "2026-09-10")


class DispatchDateMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="dispatch-migration-",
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
                ("seed_info", '{"original":"preserve raw metadata","candidate_sites":3}'),
                ("updated_at", '"historic meta timestamp"')])
            db.execute("INSERT INTO projects VALUES('old-project',' P 01 ','旧项目','',0)")
            for index in range(3):
                db.execute("INSERT INTO sites VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", (
                    f"old-site-{index}", f"旧站点{index}", f" raw code {index} ",
                    "old-project", "原类型", "2025-01-02", f"旧备注\n保留{index}",
                    '["旧问题"]', '["旧来源"]', f"old-time-{index}",
                    (None, "problem", "normal")[index],
                    (None, "原文案", "")[index]))
                for node_id in NODE_IDS:
                    db.execute("INSERT INTO nodes VALUES(?,?,?,?,?,?)", (
                        f"old-site-{index}", node_id, "done", "2025-02-03",
                        "2025-03-04", f"旧节点{node_id}"))
                db.execute("INSERT INTO source_records VALUES(?,?,?,?,?)", (
                    f"old-source-{index}", f"old-site-{index}", "progress", index + 2,
                    '{"备注":"来源保留","raw":null}'))

    def test_legacy_column_is_added_old_rows_stay_blank_and_schema_stays_5(self):
        self.legacy_schema5_database()
        columns, before = snapshot(self.path)
        self.assertNotIn("dispatch_date", columns["sites"])
        state = Store(self.root, self.root / "missing-seed-must-not-be-read").bootstrap()
        self.assertEqual(state["meta"]["schema_version"], 5)
        self.assertEqual([site["dispatch_date"] for site in state["sites"]], ["", "", ""])
        self.assertEqual([site["id"] for site in state["sites"]],
                         ["old-site-0", "old-site-1", "old-site-2"])
        with closing(sqlite3.connect(self.path)) as db:
            column = [row for row in db.execute("PRAGMA table_info(sites)")
                      if row[1] == "dispatch_date"]
            self.assertEqual(len(column), 1)
            self.assertEqual(column[0][2:5], ("TEXT", 1, "''"))
            self.assertEqual(db.execute("SELECT dispatch_date FROM sites ORDER BY rowid")
                             .fetchall(), [("",)] * 3)
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        # Historical columns and every row value remain byte-for-byte identical.
        self.assertEqual(snapshot(self.path, columns)[1], before)

    def test_three_restarts_are_idempotent_and_never_rewrite_old_rows(self):
        self.legacy_schema5_database()
        columns, before = snapshot(self.path)
        store = Store(self.root)
        self.assertEqual(store.bootstrap()["meta"]["schema_version"], 5)
        upgraded = snapshot(self.path)
        self.assertIn("dispatch_date", upgraded[0]["sites"])
        for _ in range(3):
            Store(self.root).bootstrap()
            self.assertEqual(snapshot(self.path), upgraded)
        self.assertEqual(snapshot(self.path, columns)[1], before)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(len([row for row in db.execute("PRAGMA table_info(sites)")
                                  if row[1] == "dispatch_date"]), 1)
            self.assertEqual(db.execute("SELECT dispatch_date FROM sites").fetchall(),
                             [("",)] * 3)
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_preexisting_column_with_manual_values_is_never_overwritten(self):
        self.legacy_schema5_database()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("ALTER TABLE sites ADD COLUMN dispatch_date TEXT NOT NULL DEFAULT ''")
            db.execute("UPDATE sites SET dispatch_date='2026-05-06' WHERE id='old-site-0'")
        store = Store(self.root)
        self.assertEqual(store.get_site("old-site-0")["dispatch_date"], "2026-05-06")
        self.assertEqual(store.get_site("old-site-1")["dispatch_date"], "")
        before = snapshot(self.path)
        Store(self.root)
        self.assertEqual(snapshot(self.path), before)
        self.assertEqual(Store(self.root).get_site("old-site-0")["dispatch_date"],
                         "2026-05-06")

    def test_failed_migration_rolls_back_the_added_column(self):
        self.legacy_schema5_database()
        columns, before = snapshot(self.path)
        original = Store._set_meta

        def fail_after_alter(db, key, value):
            if key == "schema_version":
                self.assertIn("dispatch_date", [row[1] for row in
                                                db.execute("PRAGMA table_info(sites)")])
                original(db, key, value)
                raise RuntimeError("interrupted after dispatch date ALTER")
            return original(db, key, value)

        with mock.patch.object(Store, "_set_meta", side_effect=fail_after_alter):
            with self.assertRaises(RuntimeError):
                Store(self.root)
        self.assertEqual(snapshot(self.path), (columns, before))
        self.assertNotIn("dispatch_date", site_columns(self.path))
        self.assertEqual(Store(self.root).bootstrap()["meta"]["schema_version"], 5)
        self.assertIn("dispatch_date", site_columns(self.path))


if __name__ == "__main__":
    unittest.main()
