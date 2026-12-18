"""Manual engineering flags and lossless v3 migration on test-owned databases only."""
import csv
import io
import json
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


OLD_SITES_DDL = """CREATE TABLE sites (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id), type TEXT NOT NULL,
    actual_completed_at TEXT NOT NULL, notes TEXT NOT NULL,
    issues TEXT NOT NULL, source_labels TEXT NOT NULL, updated_at TEXT NOT NULL)"""


def snapshot(path, columns=None):
    """Project every original column in every table, including exact JSON strings."""
    with closing(sqlite3.connect(path)) as db:
        if columns is None:
            names = [r[0] for r in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
            columns = {name: [r[1] for r in db.execute(f'PRAGMA table_info("{name}")')]
                       for name in names}
        rows = {}
        for name, fields in columns.items():
            projection = ','.join('"' + f + '"' for f in fields)
            rows[name] = db.execute(f'SELECT {projection} FROM "{name}" ORDER BY rowid').fetchall()
        return columns, rows


class ProblemStatusTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="problem-status-", dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")

    def sources(self, site_id, records, issues=None):
        with closing(sqlite3.connect(self.store.db_path)) as db, db:
            for index, record in enumerate(records, 2):
                db.execute("INSERT INTO source_records VALUES(?,?,?,?,?)", (
                    f"{site_id}-{index}", site_id, "progress", index + self.next_row,
                    json.dumps(record, ensure_ascii=False)))
            self.next_row += len(records) + 1
            if issues is not None:
                db.execute("UPDATE sites SET issues=? WHERE id=?", (
                    json.dumps(issues, ensure_ascii=False), site_id))

    def test_create_patch_exact_enums_and_persist_across_reinitialization(self):
        default = self.store.create_site({"name": "未标记", "notes": "旧备注\n原样"})
        self.assertEqual(default["problem_status"], "unknown")
        with closing(sqlite3.connect(self.store.db_path)) as db:
            self.assertIsNone(db.execute("SELECT problem_status FROM sites WHERE id=?",
                                         (default["id"],)).fetchone()[0])
        for status in ("problem", "normal", "unknown"):
            with self.subTest(status=status):
                site = self.store.create_site({"name": status, "problem_status": status})
                self.assertEqual(site["problem_status"], status)
                self.assertEqual(Store(self.store.data_dir).get_site(site["id"]), site)
                changed = self.store.update_site(default["id"], {"problem_status": status})
                self.assertEqual(changed["problem_status"], status)
                self.assertEqual(changed["id"], default["id"])
                self.assertEqual(changed["notes"], default["notes"])
                self.assertEqual(changed["nodes"], default["nodes"])
                self.assertEqual(Store(self.store.data_dir).get_site(default["id"]), changed)
                with closing(sqlite3.connect(self.store.db_path)) as db:
                    self.assertEqual(db.execute("SELECT problem_status FROM sites WHERE id=?",
                                                (default["id"],)).fetchone()[0], status)

    def test_invalid_status_create_and_patch_are_atomic(self):
        site = self.store.create_site({"name": "保持原值", "notes": "保持旧备注"})
        invalid = [None, True, False, 0, 1, 1.0, "", "是", "否", "Problem", "UNKNOWN",
                   " problem", "normal ", "unknown\n", "problem\x00", [], {}, {"value": "problem"}]
        for status in invalid:
            with self.subTest(status=status):
                with self.assertRaises(ValidationError):
                    self.store.create_site({"name": "不能新增", "problem_status": status})
                with self.assertRaises(ValidationError):
                    self.store.update_site(site["id"], {
                        "name": "不能改名", "notes": "不能改备注", "problem_status": status,
                        "nodes": {"safety": {"status": "done"}}})
                self.assertEqual(self.store.get_site(site["id"]), site)
                self.assertEqual(self.store.summary()["total_sites"], 1)

    def test_resolution_uses_only_exact_source_flag_and_never_mutates_reads(self):
        self.next_row = 0
        cases = [([], "unknown"), ([{}], "unknown"),
                 ([{"是否问题站点": " \t是\n"}], "problem"),
                 ([{"是否问题站点": "\n否  "}], "normal"),
                 ([{"是否问题站点": "是"}, {"是否问题站点": "是"}], "problem"),
                 ([{"是否问题站点": "否"}, {"是否问题站点": ""}], "normal"),
                 ([{"是否问题站点": "是"}, {"是否问题站点": " 否 "}], "unknown"),
                 ([{"是否问题站点": "待核对"}, {"是否问题站点": "   "}], "unknown"),
                 ([{"是否问题站点": None}, {"是否问题站点": True},
                   {"是否问题站点": 1}, {"是否问题站点": {}},
                   {"是否问题站点": ["是"]}], "unknown"),
                 ([{"备注": "是问题站点", "问题站点": "是", "是否完工": "否"}], "unknown"),
                 ([{"是否问题站点": "否", "备注": "工程问题待处理"}], "normal")]
        expected = {}
        for index, (records, status) in enumerate(cases):
            site = self.store.create_site({"name": f"来源{index}", "notes": "问题备注不推断"})
            self.sources(site["id"], records, ["多条子记录，来源日期冲突，导入问题待核对"])
            expected[site["id"]] = (records, status)
        before = snapshot(self.store.db_path)
        for site_id, (records, status) in expected.items():
            with self.subTest(records=records):
                site = self.store.get_site(site_id)
                self.assertEqual(site["problem_status"], status)
                self.assertEqual([s["record"] for s in site["source_records"]], records)
                self.assertEqual(site["notes"], "问题备注不推断")
        state = self.store.bootstrap()
        self.assertEqual({s["id"]: s["problem_status"] for s in state["sites"]},
                         {key: pair[1] for key, pair in expected.items()})
        self.store.export_csv()
        Store(self.store.data_dir).bootstrap()
        self.assertEqual(snapshot(self.store.db_path), before)

    def test_manual_including_unknown_overrides_sources_and_unrelated_autosave_keeps_it(self):
        self.next_row = 0
        for raw_flag in ("是", "否"):
            for override in ("problem", "normal", "unknown"):
                with self.subTest(raw_flag=raw_flag, override=override):
                    site = self.store.create_site(
                        {"name": f"手工优先-{raw_flag}-{override}", "notes": "来源外备注"})
                    records = [{"是否问题站点": raw_flag, "备注": "原始来源备注"}]
                    self.sources(site["id"], records)
                    changed = self.store.update_site(site["id"], {"problem_status": override})
                    self.assertEqual(changed["problem_status"], override)
                    self.assertEqual(changed["nodes"], site["nodes"])
                    changed = self.store.update_site(site["id"], {"notes": "用户新备注",
                        "nodes": {"completion": {"note": "单节点自动保存", "status": "done"}}})
                    self.assertEqual(changed["problem_status"], override)
                    reopened = Store(self.store.data_dir).get_site(site["id"])
                    self.assertEqual(reopened, changed)
                    self.assertEqual([r["record"] for r in reopened["source_records"]], records)
                    self.assertEqual(reopened["notes"], "用户新备注")
                    self.assertEqual(reopened["nodes"]["safety"], site["nodes"]["safety"])
                    self.assertEqual(reopened["nodes"]["completion"]["note"], "单节点自动保存")
        # An override supplied at creation also wins over evidence loaded later.
        site = self.store.create_site({"name": "创建时待核对", "problem_status": "unknown"})
        self.sources(site["id"], [{"是否问题站点": "是"}])
        self.assertEqual(self.store.get_site(site["id"])["problem_status"], "unknown")

    def test_csv_chinese_flags_preserves_notes_all_node_columns_and_formula_safety(self):
        expected = {}
        for status, label in (("problem", "问题站点"), ("normal", "正常"), ("unknown", "待核对")):
            site = self.store.create_site(
                {"name": f"=bad-{status}", "notes": "\t=notes\n多行", "problem_status": status})
            self.store.update_site(site["id"], {"nodes": {node_id: {
                "status": "in_progress", "date": "2026-01-02", "due_date": "2026-02-03",
                "note": " +unsafe"} for node_id in NODE_IDS}})
            expected[site["id"]] = label
        default = self.store.create_site({"name": "未标记"})
        expected[default["id"]] = "待核对"
        text = self.store.export_csv()
        self.assertTrue(text.startswith("\ufeff"))
        reader = csv.DictReader(io.StringIO(text.lstrip("\ufeff")))
        rows = list(reader)
        self.assertEqual(len(rows), len(expected))
        self.assertEqual(reader.fieldnames.count("问题站点"), 1)
        self.assertEqual(len(reader.fieldnames), 19 + 4 * len(NODES))
        self.assertEqual({r["站点ID"]: r["问题站点"] for r in rows}, expected)
        for row in rows[:-1]:
            self.assertTrue(row["工程名称"].startswith("'=bad-"))
            self.assertEqual(row["备注"], "'\t=notes\n多行")
            for node in NODES:
                self.assertEqual(row[node["label"] + "状态"], "in_progress")
                self.assertEqual(row[node["label"] + "日期"], "2026-01-02")
                self.assertEqual(row[node["label"] + "计划日期"], "2026-02-03")
                self.assertEqual(row[node["label"] + "备注"], "' +unsafe")


class ProblemStatusMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="problem-migration-", dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db_path = self.root / "flow.sqlite3"

    def old_database(self, version=2):
        # The original sites table is deliberately independent of new _schema DDL.
        with closing(sqlite3.connect(self.db_path)) as db, db:
            db.execute(OLD_SITES_DDL)
            Store._schema(db)
            if version == 2:
                materials.create_schema(db)
            db.executemany("INSERT INTO meta VALUES(?,?)", [
                ("schema_version", str(version)), ("seed_imported", "true"),
                ("seed_info", '{"original":"keep exactly"}'), ("updated_at", '"old-meta-time"')])
            db.execute("INSERT INTO projects VALUES('old-project',' P 01 ','旧项目','',0)")
            for index, flag in enumerate((" 是 ", "否", None)):
                site_id = f"old-site-{index}"
                db.execute("INSERT INTO sites VALUES(?,?,?,?,?,?,?,?,?,?)", (
                    site_id, f"旧站{index}", f"raw code {index}", "old-project", "原类型",
                    "2025-01-02", "旧备注\n=不改写", '["仅数据质量问题"]', '["旧来源"]', "old-site-time"))
                for node_id in NODE_IDS:
                    db.execute("INSERT INTO nodes VALUES(?,?,?,?,?,?)", (
                        site_id, node_id, "done", "2025-02-03", "2025-03-04", f"旧节点{node_id}"))
                record = {"是否问题站点": flag, "备注": "来源原备注"} if flag is not None else {"备注": "问题很多"}
                db.execute("INSERT INTO source_records VALUES(?,?,?,?,?)", (
                    f"old-source-{index}", site_id, "progress", index + 2, json.dumps(record, ensure_ascii=False)))
            db.execute("INSERT INTO source_records VALUES('orphan',NULL,'archive',2,'{\"raw\":\"orphan\"}')")
            db.execute("INSERT INTO attachments VALUES('old-attachment','old-site-0','safety','旧附件.txt',3,'then',?)",
                       ("a" * 32 + ".blob",))
            if version == 2:
                for identifier in ("doc-a", "doc-b"):
                    db.execute("INSERT INTO material_documents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
                        identifier, "旧单号-" + identifier, "paper", "physical", "needs_review", "2025-01-02", "",
                        "经办人", "old-project", 0, "原物资备注", 4, "created", "updated", "来源标签",
                        '[{"sheet":"旧表","row":1}]', '["待核对"]', ''))
                db.execute("INSERT INTO material_lines VALUES('line-a','doc-a',0,'光缆','24芯','KM','3.200','1.200')")
                db.execute("INSERT INTO material_allocations"
                           "(id,line_id,position,site_id,quantity) "
                           "VALUES('allocation-a','line-a',0,'old-site-0','0.200')")
                db.execute("INSERT INTO material_owned_ids VALUES('line-a','line','doc-a')")
                db.execute("INSERT INTO material_owned_ids VALUES('allocation-a','allocation','doc-a')")
                db.execute("INSERT INTO material_links VALUES('doc-a','doc-b')")
                db.execute("INSERT INTO material_raw_records VALUES('raw-a','旧表',1,'[\"原值\",null,3]','[\"doc-a\"]')")
        (self.root / "attachments").mkdir()
        (self.root / "attachments" / ("a" * 32 + ".blob")).write_bytes(b"old")

    def test_schema2_migration_preserves_all_original_columns_tables_and_blobs_repeatedly(self):
        self.old_database()
        columns, before = snapshot(self.db_path)
        expected = dict(before)
        expected["meta"] = [(key, "5" if key == "schema_version" else value)
                            for key, value in before["meta"]]
        for _ in range(3):
            # A nonexistent seed proves no replay/backfill occurs on migrated data.
            store = Store(self.root, self.root / "missing-seed-must-not-be-read")
            self.assertEqual(snapshot(self.db_path, columns)[1], expected)
            state = store.bootstrap()
            self.assertEqual(state["meta"]["schema_version"], 5)
            self.assertEqual([s["id"] for s in state["sites"]], [f"old-site-{i}" for i in range(3)])
            self.assertEqual([s["problem_status"] for s in state["sites"]], ["problem", "normal", "unknown"])
            self.assertEqual(store.get_attachment("old-attachment")["path"].read_bytes(), b"old")
            with closing(sqlite3.connect(self.db_path)) as db:
                self.assertEqual(db.execute("SELECT problem_status FROM sites").fetchall(), [(None,)] * 3)
                self.assertEqual(db.execute("SELECT resource_entry_name FROM sites").fetchall(), [(None,)] * 3)
                self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
                self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_schema1_keeps_materials_migration_and_adds_nullable_status_atomically(self):
        self.old_database(version=1)
        columns, before = snapshot(self.db_path)
        store = Store(self.root)
        after = snapshot(self.db_path, columns)[1]
        for table in before.keys() - {"meta"}:
            self.assertEqual(after[table], before[table])
        self.assertEqual(store.bootstrap()["meta"]["schema_version"], 5)
        self.assertEqual(store.materials_bootstrap()["documents"], [])
        self.assertEqual(Store(self.root).get_site("old-site-0")["problem_status"], "problem")

    def test_schema2_failure_after_alter_rolls_back_column_data_metadata_and_retries(self):
        self.old_database()
        before = snapshot(self.db_path)
        original = Store._set_meta
        def fail_version(db, key, value):
            if key == "schema_version":
                self.assertIn("problem_status", [r[1] for r in db.execute("PRAGMA table_info(sites)")])
                original(db, key, value)
                raise RuntimeError("interrupted after ALTER and metadata write")
            return original(db, key, value)
        with mock.patch.object(Store, "_set_meta", side_effect=fail_version):
            with self.assertRaises(RuntimeError):
                Store(self.root)
        self.assertEqual(snapshot(self.db_path), before)
        self.assertEqual(Store(self.root).bootstrap()["meta"]["schema_version"], 5)

    def test_schema3_missing_column_rejected_before_ddl_without_changes(self):
        self.old_database()
        with closing(sqlite3.connect(self.db_path)) as db, db:
            db.execute("UPDATE meta SET value='3' WHERE key='schema_version'")
        before = snapshot(self.db_path)
        with mock.patch.object(Store, "_schema", side_effect=AssertionError("DDL must not run")) as schema:
            with self.assertRaises(ValidationError):
                Store(self.root)
            schema.assert_not_called()
        self.assertEqual(snapshot(self.db_path), before)

    def test_corrupt_or_future_version_rejected_before_ddl(self):
        for raw in ("999", '"3"', "3.0", "true", "null", "broken-json", "{}", "[]"):
            with self.subTest(raw=raw):
                directory = self.root / ("version-" + str(len(list(self.root.iterdir()))))
                directory.mkdir()
                path = directory / "flow.sqlite3"
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
                    db.execute("INSERT INTO meta VALUES('schema_version',?)", (raw,))
                before = snapshot(path)
                with mock.patch.object(Store, "_schema", side_effect=AssertionError("DDL must not run")) as schema:
                    with self.assertRaises(ValidationError):
                        Store(directory)
                    schema.assert_not_called()
                self.assertEqual(snapshot(path), before)


if __name__ == "__main__":
    unittest.main()
