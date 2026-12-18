"""Optional design-change fields, schema stays 5.

A design change happens after 开工 and before 完工, but it is deliberately NOT
one of the workflow nodes: it defaults to 'na' (不涉及), never creates a node,
never changes node status and never enters completion statistics, reminders or
material summaries. Every database here is a temporary fixture owned by this
module; no production store is opened and no fixed listening port is used.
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
from storage import (DESIGN_CHANGE_STATUSES, NODE_IDS, NODES, Store,
                     ValidationError)
import materials


# The schema5 sites table exactly as it existed before the optional
# design-change columns were added in place.
OLD_SCHEMA5_SITES = """CREATE TABLE sites (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id), type TEXT NOT NULL,
    actual_completed_at TEXT NOT NULL, notes TEXT NOT NULL,
    issues TEXT NOT NULL, source_labels TEXT NOT NULL, updated_at TEXT NOT NULL,
    problem_status TEXT CHECK(problem_status IN ('problem','normal','unknown')),
    resource_entry_name TEXT,
    dispatch_date TEXT NOT NULL DEFAULT '',
    construction_company TEXT NOT NULL DEFAULT '')"""

DESIGN_COLUMNS = ("design_change_status", "design_change_date", "design_change_note")
DESIGN_LABELS = ("设计变更状态", "设计变更日期", "设计变更说明")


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


def design_values(site):
    return tuple(site[name] for name in DESIGN_COLUMNS)


class DesignChangeStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="design-change-",
                                                dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")

    def raw(self, site_id):
        with closing(sqlite3.connect(self.store.db_path)) as db:
            return db.execute(
                "SELECT design_change_status,design_change_date,design_change_note "
                "FROM sites WHERE id=?", (site_id,)).fetchone()

    def test_new_database_declares_three_non_null_columns_and_stays_version_5(self):
        columns = site_columns(self.store.db_path)
        for name in DESIGN_COLUMNS:
            self.assertIn(name, columns)
        self.assertEqual(columns["design_change_status"][2:5], ("TEXT", 1, "'na'"))
        for name in ("design_change_date", "design_change_note"):
            self.assertEqual(columns[name][2:5], ("TEXT", 1, "''"))
        with closing(sqlite3.connect(self.store.db_path)) as db:
            ddl = db.execute("SELECT sql FROM sqlite_master WHERE type='table' "
                             "AND name='sites'").fetchone()[0]
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.assertIn("design_change_status", ddl)
        for value in DESIGN_CHANGE_STATUSES:
            self.assertIn(f"'{value}'", ddl)
        self.assertEqual(self.store.bootstrap()["meta"]["schema_version"], 5)
        # The design change is not a workflow node; the ten nodes are untouched.
        self.assertEqual(len(NODE_IDS), 10)
        self.assertFalse(set(DESIGN_COLUMNS) & set(NODE_IDS))

    def test_database_check_rejects_unknown_status(self):
        site = self.store.create_site({"name": "数据库约束站点"})
        with closing(sqlite3.connect(self.store.db_path)) as db, db:
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("UPDATE sites SET design_change_status='unknown' WHERE id=?",
                           (site["id"],))
        self.assertEqual(self.store.get_site(site["id"])["design_change_status"], "na")

    def test_create_and_import_default_to_na_and_blank(self):
        created = self.store.create_site({"name": "默认站点"})
        self.assertEqual(design_values(created), ("na", "", ""))
        self.assertEqual(self.raw(created["id"]), ("na", "", ""))
        imported = self.store.import_sites([{"name": "导入站点", "code": "C1"}])
        self.assertEqual(len(imported["created"]), 1)
        self.assertEqual(design_values(imported["created"][0]), ("na", "", ""))
        self.assertEqual(self.raw(imported["created"][0]["id"]), ("na", "", ""))

    def test_all_four_statuses_and_values_round_trip(self):
        for status in DESIGN_CHANGE_STATUSES:
            with self.subTest(status=status):
                site = self.store.create_site({
                    "name": f"站点-{status}", "design_change_status": status,
                    "design_change_date": "2026-02-03",
                    "design_change_note": "现场条件变化"})
                self.assertEqual(design_values(site), (status, "2026-02-03", "现场条件变化"))
                self.assertEqual(self.raw(site["id"]), (status, "2026-02-03", "现场条件变化"))
                self.assertEqual(Store(self.store.data_dir).get_site(site["id"]), site)

    def test_patch_sets_changes_and_clears_only_design_change_fields(self):
        site = self.store.create_site({"name": "站点", "type": "基站",
                                       "notes": "独立备注",
                                       "actual_completed_at": "2026-01-02"})
        changed = self.store.update_site(site["id"], {
            "design_change_status": "in_progress",
            "design_change_date": "2026-03-04",
            "design_change_note": "设计变更说明"})
        self.assertEqual(design_values(changed), ("in_progress", "2026-03-04", "设计变更说明"))
        self.assertEqual(self.raw(site["id"]), ("in_progress", "2026-03-04", "设计变更说明"))
        self.assertEqual(changed["nodes"], site["nodes"])
        self.assertEqual((changed["type"], changed["notes"], changed["actual_completed_at"]),
                         ("基站", "独立备注", "2026-01-02"))
        leap = self.store.update_site(site["id"], {"design_change_date": "2024-02-29"})
        self.assertEqual(design_values(leap), ("in_progress", "2024-02-29", "设计变更说明"))
        self.assertEqual(leap["notes"], "独立备注")
        cleared = self.store.update_site(site["id"], {
            "design_change_status": "na", "design_change_date": "",
            "design_change_note": ""})
        self.assertEqual(design_values(cleared), ("na", "", ""))
        self.assertEqual(self.raw(site["id"]), ("na", "", ""))
        nulled = self.store.update_site(site["id"], {"design_change_note": None})
        self.assertEqual(nulled["design_change_note"], "")
        self.assertEqual(Store(self.store.data_dir).get_site(site["id"]), nulled)

    def test_invalid_status_is_rejected_atomically_for_create_and_patch(self):
        site = self.store.create_site({"name": "原站点"})
        before = snapshot(self.store.db_path)
        invalid = ["", "unknown", "pending", "done ", "NA", "不涉及", None, True,
                   False, 1, 1.5, [], {}, b"done"]
        for value in invalid:
            with self.subTest(value=repr(value)[:60]):
                with self.assertRaises(ValidationError) as created:
                    self.store.create_site({"name": "不得新建",
                                            "design_change_status": value})
                self.assertIn("设计变更状态", str(created.exception))
                with self.assertRaises(ValidationError) as patched:
                    self.store.update_site(site["id"], {
                        "name": "不得改名", "design_change_status": value})
                self.assertIn("设计变更状态", str(patched.exception))
                self.assertEqual(snapshot(self.store.db_path), before)
                self.assertEqual(self.store.get_site(site["id"]), site)

    def test_invalid_dates_are_rejected_atomically_for_create_and_patch(self):
        site = self.store.create_site({"name": "原站点",
                                       "design_change_date": "2026-01-02"})
        before = snapshot(self.store.db_path)
        invalid = ["2026-13-01", "2026-02-30", "2025-02-29", "2026/01/01",
                   "2026-1-01", "20260101", " 2026-01-02", "2026-01-02 ",
                   "2026-01-02x", "2026-00-10", "2026-01-32", "0000-01-01",
                   "2026-01-02\n", None, True, False, 20260102, 1.5, [], {},
                   b"2026-01-02"]
        for value in invalid:
            with self.subTest(value=repr(value)[:60]):
                with self.assertRaises(ValidationError) as created:
                    self.store.create_site({"name": "不得新建",
                                            "design_change_date": value})
                self.assertIn("设计变更日期", str(created.exception))
                with self.assertRaises(ValidationError) as patched:
                    self.store.update_site(site["id"], {
                        "name": "不得改名", "design_change_date": value})
                self.assertIn("设计变更日期", str(patched.exception))
                self.assertEqual(snapshot(self.store.db_path), before)
                self.assertEqual(self.store.get_site(site["id"]), site)

    def test_note_length_boundary_and_text_validation(self):
        exact = "变" * 500
        site = self.store.create_site({"name": "站点", "design_change_note": exact})
        self.assertEqual(site["design_change_note"], exact)
        self.assertEqual(self.raw(site["id"])[2], exact)
        before = snapshot(self.store.db_path)
        with self.assertRaises(ValidationError) as created:
            self.store.create_site({"name": "不得新建", "design_change_note": "说" * 501})
        self.assertIn("设计变更说明", str(created.exception))
        with self.assertRaises(ValidationError) as patched:
            self.store.update_site(site["id"], {"design_change_note": "说" * 501})
        self.assertIn("设计变更说明", str(patched.exception))
        self.assertEqual(snapshot(self.store.db_path), before)
        self.assertEqual(self.store.get_site(site["id"]), site)
        for value in (123, True, ["说明"], b"text", "坏\x00字符"):
            with self.subTest(value=repr(value)[:40]):
                with self.assertRaises(ValidationError):
                    self.store.create_site({"name": "不得新建",
                                            "design_change_note": value})

    def test_bootstrap_single_get_and_csv_expose_three_columns(self):
        filled = self.store.create_site({
            "name": "有变更", "type": "基站", "design_change_status": "done",
            "design_change_date": "2026-04-05", "design_change_note": "现场调整"})
        blank = self.store.create_site({"name": "无变更", "type": "机房"})
        state = self.store.bootstrap()
        by_id = {site["id"]: site for site in state["sites"]}
        self.assertEqual(design_values(by_id[filled["id"]]), ("done", "2026-04-05", "现场调整"))
        self.assertEqual(design_values(by_id[blank["id"]]), ("na", "", ""))
        self.assertEqual(design_values(self.store.get_site(filled["id"])),
                         ("done", "2026-04-05", "现场调整"))
        self.assertEqual(design_values(self.store.get_site(blank["id"])), ("na", "", ""))
        text = self.store.export_csv()
        self.assertTrue(text.startswith("\ufeff"))
        reader = csv.DictReader(io.StringIO(text.lstrip("\ufeff")))
        self.assertEqual(reader.fieldnames[-3:], list(DESIGN_LABELS))
        self.assertEqual(reader.fieldnames[-5], "施工单位（手工）")
        self.assertEqual(reader.fieldnames[-4], "施工队长")
        self.assertEqual(len(reader.fieldnames), 19 + 4 * len(NODES))
        for label in DESIGN_LABELS:
            self.assertEqual(reader.fieldnames.count(label), 1)
        rows = {row["站点ID"]: row for row in reader}
        self.assertEqual([rows[filled["id"]][label] for label in DESIGN_LABELS],
                         ["done", "2026-04-05", "现场调整"])
        self.assertEqual([rows[blank["id"]][label] for label in DESIGN_LABELS],
                         ["na", "", ""])
        self.assertEqual(rows[filled["id"]]["类型"], "基站")
        self.assertEqual(rows[blank["id"]]["类型"], "机房")

    def test_design_change_is_not_a_node_and_never_changes_statistics(self):
        site = self.store.create_site({"name": "统计站点"})
        before_summary = self.store.summary()
        before_nodes = self.store.get_site(site["id"])["nodes"]
        before_materials = self.store.material_site_summary(site["id"])
        self.store.create_reminder({"title": "提醒", "site_id": site["id"],
                                    "due_date": "2026-05-06"})
        before_reminders = self.store.list_reminders()
        changed = self.store.update_site(site["id"], {
            "design_change_status": "done", "design_change_date": "2026-04-05",
            "design_change_note": "变更完成"})
        self.assertEqual(changed["nodes"], before_nodes)
        self.assertEqual(self.store.summary(), before_summary)
        self.assertEqual(self.store.material_site_summary(site["id"]), before_materials)
        self.assertEqual(self.store.list_reminders(), before_reminders)
        self.assertEqual(set(changed["nodes"]), set(NODE_IDS))
        with closing(sqlite3.connect(self.store.db_path)) as db:
            nodes = db.execute("SELECT node_id FROM nodes WHERE site_id=? "
                               "ORDER BY node_id", (site["id"],)).fetchall()
            self.assertEqual(len(nodes), len(NODE_IDS))
            self.assertFalse(set(DESIGN_COLUMNS) & {row[0] for row in nodes})
        # A node write never touches the design-change fields either.
        saved = self.store.update_site(site["id"], {
            "nodes": {"completion": {"status": "done", "date": "2026-04-06"}}})
        self.assertEqual(design_values(saved), ("done", "2026-04-05", "变更完成"))
        self.assertEqual(saved["nodes"]["completion"]["status"], "done")
        after_summary = self.store.summary()
        self.assertEqual(after_summary["total_sites"], before_summary["total_sites"])
        self.assertEqual(after_summary["nodes"]["completion"]["done"],
                         before_summary["nodes"]["completion"]["done"] + 1)
        self.assertEqual(after_summary["pending"], before_summary["pending"] - 1)


class DesignChangeMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="design-migration-",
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
                db.execute("INSERT INTO sites VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
                    f"old-site-{index}", f"旧站点{index}", f" raw code {index} ",
                    "old-project", "原类型", "2025-01-02", f"旧备注\n保留{index}",
                    '["旧问题"]', '["旧来源"]', f"old-time-{index}",
                    (None, "problem")[index], (None, "原文案")[index],
                    ("2026-01-02", "")[index], ("旧施工队", "")[index]))
                for node_id in NODE_IDS:
                    db.execute("INSERT INTO nodes VALUES(?,?,?,?,?,?)", (
                        f"old-site-{index}", node_id, "done", "2025-02-03",
                        "2025-03-04", f"旧节点{node_id}"))
                db.execute("INSERT INTO source_records VALUES(?,?,?,?,?)", (
                    f"old-source-{index}", f"old-site-{index}", "progress",
                    index + 2, '{"备注":"来源保留","raw":null}'))

    def test_legacy_database_gains_columns_old_rows_default_and_schema_stays_5(self):
        self.legacy_schema5_database()
        columns, before = snapshot(self.path)
        self.assertFalse(set(DESIGN_COLUMNS) & set(columns["sites"]))
        state = Store(self.root, self.root / "missing-seed-must-not-be-read").bootstrap()
        self.assertEqual(state["meta"]["schema_version"], 5)
        self.assertEqual([design_values(site) for site in state["sites"]],
                         [("na", "", ""), ("na", "", "")])
        added = site_columns(self.path)
        self.assertEqual(added["design_change_status"][2:5], ("TEXT", 1, "'na'"))
        for name in ("design_change_date", "design_change_note"):
            self.assertEqual(added[name][2:5], ("TEXT", 1, "''"))
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(
                db.execute("SELECT design_change_status,design_change_date,"
                           "design_change_note FROM sites ORDER BY rowid").fetchall(),
                [("na", "", "")] * 2)
            ddl = db.execute("SELECT sql FROM sqlite_master WHERE type='table' "
                             "AND name='sites'").fetchone()[0]
            for value in DESIGN_CHANGE_STATUSES:
                self.assertIn(f"'{value}'", ddl)
            self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        # Every historical column and row value stays byte-for-byte identical.
        self.assertEqual(snapshot(self.path, columns)[1], before)
        # A migrated database accepts the new fields through the normal writer.
        changed = Store(self.root).update_site("old-site-0", {
            "design_change_status": "done", "design_change_date": "2026-06-07",
            "design_change_note": "迁移后写入"})
        self.assertEqual(design_values(changed), ("done", "2026-06-07", "迁移后写入"))
        self.assertEqual(design_values(Store(self.root).get_site("old-site-1")),
                         ("na", "", ""))

    def test_three_restarts_are_idempotent_and_never_rewrite_old_rows(self):
        self.legacy_schema5_database()
        columns, before = snapshot(self.path)
        Store(self.root).bootstrap()
        upgraded = snapshot(self.path)
        self.assertTrue(set(DESIGN_COLUMNS) <= set(upgraded[0]["sites"]))
        for _ in range(3):
            Store(self.root).bootstrap()
            self.assertEqual(snapshot(self.path), upgraded)
        self.assertEqual(snapshot(self.path, columns)[1], before)
        with closing(sqlite3.connect(self.path)) as db:
            names = [row[1] for row in db.execute("PRAGMA table_info(sites)")]
            for name in DESIGN_COLUMNS:
                self.assertEqual(names.count(name), 1)
            self.assertEqual(db.execute("SELECT design_change_status,"
                                        "design_change_date,design_change_note "
                                        "FROM sites").fetchall(), [("na", "", "")] * 2)

    def test_preexisting_values_are_never_overwritten_or_duplicated(self):
        self.legacy_schema5_database()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("ALTER TABLE sites ADD COLUMN design_change_status TEXT NOT NULL "
                       "DEFAULT 'na' CHECK(design_change_status IN "
                       "('na','not_started','in_progress','done'))")
            db.execute("ALTER TABLE sites ADD COLUMN design_change_date "
                       "TEXT NOT NULL DEFAULT ''")
            db.execute("ALTER TABLE sites ADD COLUMN design_change_note "
                       "TEXT NOT NULL DEFAULT ''")
            db.execute("UPDATE sites SET design_change_status='done',"
                       "design_change_date='2026-05-06',"
                       "design_change_note='手工既有' WHERE id='old-site-0'")
        store = Store(self.root)
        self.assertEqual(design_values(store.get_site("old-site-0")),
                         ("done", "2026-05-06", "手工既有"))
        self.assertEqual(design_values(store.get_site("old-site-1")), ("na", "", ""))
        before = snapshot(self.path)
        Store(self.root)
        self.assertEqual(snapshot(self.path), before)
        self.assertEqual(design_values(Store(self.root).get_site("old-site-0")),
                         ("done", "2026-05-06", "手工既有"))

    def test_partial_columns_are_completed_without_touching_existing_values(self):
        self.legacy_schema5_database()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("ALTER TABLE sites ADD COLUMN design_change_status TEXT NOT NULL "
                       "DEFAULT 'na' CHECK(design_change_status IN "
                       "('na','not_started','in_progress','done'))")
            db.execute("UPDATE sites SET design_change_status='in_progress' "
                       "WHERE id='old-site-0'")
        store = Store(self.root)
        self.assertTrue(set(DESIGN_COLUMNS) <= set(site_columns(self.path)))
        self.assertEqual(design_values(store.get_site("old-site-0")),
                         ("in_progress", "", ""))
        self.assertEqual(design_values(store.get_site("old-site-1")), ("na", "", ""))

    def test_failed_migration_rolls_back_all_three_added_columns(self):
        self.legacy_schema5_database()
        columns, before = snapshot(self.path)
        original = Store._set_meta

        def fail_after_alter(db, key, value):
            if key == "schema_version":
                names = [row[1] for row in db.execute("PRAGMA table_info(sites)")]
                for name in DESIGN_COLUMNS:
                    self.assertIn(name, names)
                original(db, key, value)
                raise RuntimeError("interrupted after design-change ALTERs")
            return original(db, key, value)

        with mock.patch.object(Store, "_set_meta", side_effect=fail_after_alter):
            with self.assertRaises(RuntimeError):
                Store(self.root)
        self.assertEqual(snapshot(self.path), (columns, before))
        self.assertFalse(set(DESIGN_COLUMNS) & set(site_columns(self.path)))
        self.assertEqual(Store(self.root).bootstrap()["meta"]["schema_version"], 5)
        self.assertTrue(set(DESIGN_COLUMNS) <= set(site_columns(self.path)))


class DesignChangeTicketTests(unittest.TestCase):
    """Per-site design-change ticket (owner/SLA/cost/单号), schema stays 5."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="design-ticket-",
                                                dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")
        self.site = self.store.create_site({"name": "变更站点"})

    def test_new_site_has_empty_ticket_and_table_exists(self):
        self.assertEqual(self.site["design_ticket"],
                         {"site_id": self.site["id"], "owner": "", "due_date": "",
                          "cost": "", "ticket_no": "", "updated_at": ""})
        with closing(sqlite3.connect(self.store.db_path)) as db:
            ddl = db.execute("SELECT sql FROM sqlite_master WHERE type='table' "
                             "AND name='design_change_tickets'").fetchone()[0]
            self.assertIn("site_id", ddl)
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(db.execute("SELECT value FROM meta WHERE key='schema_version'")
                             .fetchone()[0], "5")

    def test_full_and_single_field_updates_round_trip(self):
        ticket = self.store.update_design_ticket(self.site["id"], {
            "owner": "张三", "due_date": "2026-12-15", "cost": "12000",
            "ticket_no": "BG-2026-001"})
        self.assertEqual((ticket["owner"], ticket["due_date"], ticket["cost"],
                          ticket["ticket_no"]),
                         ("张三", "2026-12-15", "12000", "BG-2026-001"))
        # A single-field patch keeps every other field.
        ticket = self.store.update_design_ticket(self.site["id"], {"owner": "李四"})
        self.assertEqual((ticket["owner"], ticket["due_date"], ticket["cost"],
                          ticket["ticket_no"]),
                         ("李四", "2026-12-15", "12000", "BG-2026-001"))
        # Reloading the store returns the persisted values.
        reloaded = Store(self.store.data_dir).get_site(self.site["id"])["design_ticket"]
        self.assertEqual((reloaded["owner"], reloaded["cost"]), ("李四", "12000"))
        # Explicit empty strings clear fields.
        ticket = self.store.update_design_ticket(self.site["id"], {
            "owner": "", "cost": "", "due_date": "", "ticket_no": ""})
        self.assertEqual((ticket["owner"], ticket["due_date"], ticket["cost"],
                          ticket["ticket_no"]), ("", "", "", ""))

    def test_ticket_update_does_not_touch_nodes_or_design_fields(self):
        before = self.store.get_site(self.site["id"])
        self.store.update_design_ticket(self.site["id"], {
            "owner": "王五", "due_date": "2026-12-20"})
        after = self.store.get_site(self.site["id"])
        self.assertEqual(after["nodes"], before["nodes"])
        self.assertEqual(design_values(after), design_values(before))

    def test_validation_rejects_bad_values_and_unknown_keys(self):
        for payload, label in (({"cost": "abc"}, "预计费用"),
                               ({"cost": "-5"}, "预计费用"),
                               ({"due_date": "2026/01/01"}, "完成时限"),
                               ({"due_date": "2026-13-01"}, "完成时限"),
                               ({"owner": "长" * 101}, "负责人"),
                               ({"ticket_no": "单" * 101}, "变更单号")):
            with self.subTest(payload=payload):
                with self.assertRaises(ValidationError) as caught:
                    self.store.update_design_ticket(self.site["id"], payload)
                self.assertIn(label, str(caught.exception))
        with self.assertRaises(ValidationError):
            self.store.update_design_ticket(self.site["id"], {"hacker": "x"})
        # Failed writes leave the ticket untouched.
        self.assertEqual(self.store.get_site(self.site["id"])["design_ticket"],
                         {"site_id": self.site["id"], "owner": "", "due_date": "",
                          "cost": "", "ticket_no": "", "updated_at": ""})

    def test_changes_are_written_to_activity_log(self):
        self.store.update_design_ticket(self.site["id"], {"owner": "张三"})
        self.store.update_design_ticket(self.site["id"], {"owner": "张三"})  # no change
        with closing(sqlite3.connect(self.store.db_path)) as db:
            rows = db.execute(
                "SELECT summary FROM activity_log WHERE entity_id=? "
                "AND summary LIKE '更新设计变更%'", (self.site["id"],)).fetchall()
        self.assertEqual(len(rows), 1)
        self.assertIn("设计变更负责人", rows[0][0])


if __name__ == "__main__":
    unittest.main()
