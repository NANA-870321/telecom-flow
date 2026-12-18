"""Schema5/name regressions. Every writable database is a temporary test fixture."""
import csv
import io
import json
import sqlite3
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from storage import NODE_IDS, NODES, Store, ValidationError
import materials


# Independent schema3 sites DDL: adding a column to current Store._schema cannot
# accidentally make a migration test start with the new column already present.
SCHEMA3_SITES = """CREATE TABLE sites (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id), type TEXT NOT NULL,
    actual_completed_at TEXT NOT NULL, notes TEXT NOT NULL,
    issues TEXT NOT NULL, source_labels TEXT NOT NULL, updated_at TEXT NOT NULL,
    problem_status TEXT CHECK(problem_status IN ('problem','normal','unknown')))"""


def snapshot(path, columns=None):
    """Read all original columns exactly, including raw JSON and metadata strings."""
    with closing(sqlite3.connect(path)) as db:
        if columns is None:
            tables = [r[0] for r in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
            columns = {table: [r[1] for r in db.execute(f'PRAGMA table_info("{table}")')]
                       for table in tables}
        rows = {}
        for table, fields in columns.items():
            projection = ','.join('"' + field + '"' for field in fields)
            rows[table] = db.execute(
                f'SELECT {projection} FROM "{table}" ORDER BY rowid').fetchall()
        return columns, rows


class ResourceEntryNameTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="resource-name-", dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")

    def raw_name(self, site_id):
        with closing(sqlite3.connect(self.store.db_path)) as db:
            return db.execute("SELECT resource_entry_name FROM sites WHERE id=?",
                              (site_id,)).fetchone()[0]

    def test_missing_create_is_null_and_default_follows_renamed_site_after_reopen(self):
        site = self.store.create_site({"name": "来源工程名称"})
        self.assertEqual(site["resource_entry_name"], "来源工程名称")
        self.assertIs(site["resource_entry_name_is_default"], True)
        self.assertIsNone(self.raw_name(site["id"]))
        changed = self.store.update_site(site["id"], {"name": "工程新名称"})
        self.assertEqual(changed["resource_entry_name"], "工程新名称")
        self.assertIs(changed["resource_entry_name_is_default"], True)
        self.assertIsNone(self.raw_name(site["id"]))
        self.assertEqual(Store(self.store.data_dir).get_site(site["id"]), changed)

    def test_manual_name_is_independent_even_when_equal_to_site_name(self):
        for manual in ("独立资管名称", "原工程名"):
            with self.subTest(manual=manual):
                site = self.store.create_site({"name": "原工程名", "resource_entry_name": manual})
                self.assertEqual(site["resource_entry_name"], manual)
                self.assertIs(site["resource_entry_name_is_default"], False)
                changed = self.store.update_site(site["id"], {"name": "站点改名"})
                self.assertEqual(changed["resource_entry_name"], manual)
                self.assertIs(changed["resource_entry_name_is_default"], False)
                changed = self.store.update_site(site["id"], {"resource_entry_name": "仅资管改名"})
                self.assertEqual(changed["name"], "站点改名")
                self.assertEqual(Store(self.store.data_dir).get_site(site["id"]), changed)

    def test_explicit_empty_create_patch_and_reopen_stays_manual_empty(self):
        for at_create in (False, True):
            with self.subTest(at_create=at_create):
                payload = {"name": "不应被回填"}
                if at_create:
                    payload["resource_entry_name"] = ""
                site = self.store.create_site(payload)
                if not at_create:
                    site = self.store.update_site(site["id"], {"resource_entry_name": ""})
                site = self.store.update_site(site["id"], {"name": "新站名", "notes": "独立保存"})
                self.assertEqual(site["resource_entry_name"], "")
                self.assertIs(site["resource_entry_name_is_default"], False)
                self.assertEqual(self.raw_name(site["id"]), "")
                self.assertEqual(Store(self.store.data_dir).get_site(site["id"]), site)

    def test_null_create_and_patch_reset_have_explicit_default_semantics(self):
        site = self.store.create_site({"name": "默认", "resource_entry_name": None})
        self.assertIsNone(self.raw_name(site["id"]))
        self.assertIs(site["resource_entry_name_is_default"], True)
        self.store.update_site(site["id"], {"resource_entry_name": "手动"})
        reset = self.store.update_site(site["id"], {"resource_entry_name": None, "name": "新默认"})
        self.assertEqual(reset["resource_entry_name"], "新默认")
        self.assertIs(reset["resource_entry_name_is_default"], True)
        self.assertIsNone(self.raw_name(site["id"]))

    def test_unicode_whitespace_and_thousand_character_boundary_are_exact(self):
        for index, text in enumerate((" \t\n ", "独立\n资管,名称\"😀", "名" * 1000)):
            with self.subTest(length=len(text)):
                site = self.store.create_site(
                    {"name": f"工程{index}", "resource_entry_name": text})
                self.assertEqual(self.raw_name(site["id"]), text)
                self.assertEqual(site["resource_entry_name"], text)
                self.assertIs(site["resource_entry_name_is_default"], False)
                changed = self.store.update_site(site["id"], {"resource_entry_name": text})
                self.assertEqual(Store(self.store.data_dir).get_site(site["id"]), changed)

    def test_invalid_types_nul_and_over_limit_reject_create_patch_without_partial_writes(self):
        site = self.store.create_site({"name": "原工程", "resource_entry_name": "原资管"})
        before = snapshot(self.store.db_path)
        invalid = [True, False, 0, 1, 1.2, [], {}, ["name"], "a\x00b", "名" * 1001]
        for value in invalid:
            with self.subTest(value=repr(value)[:60]):
                with self.assertRaises(ValidationError):
                    self.store.create_site({"name": "不得新建", "resource_entry_name": value})
                with self.assertRaises(ValidationError):
                    self.store.update_site(site["id"], {"name": "不得改名", "resource_entry_name": value,
                        "nodes": {"resources": {"status": "done", "date": "2025-01-01"}}})
                self.assertEqual(snapshot(self.store.db_path), before)
                self.assertEqual(self.store.get_site(site["id"]), site)

    def test_default_flag_and_unknown_fields_are_read_only_and_atomic(self):
        site = self.store.create_site({"name": "原工程"})
        before = snapshot(self.store.db_path)
        for key in ("resource_entry_name_is_default", "resource_entry_name_source"):
            for value in (True, False, None, "manual"):
                with self.subTest(key=key, value=value):
                    with self.assertRaises(ValidationError):
                        self.store.create_site({"name": "禁止", key: value})
                    with self.assertRaises(ValidationError):
                        self.store.update_site(site["id"], {"resource_entry_name": "禁止", key: value})
                    self.assertEqual(snapshot(self.store.db_path), before)

    def test_name_edit_never_changes_any_node_date_status_or_source_metadata(self):
        site = self.store.create_site({"name": "原名", "actual_completed_at": "2025-01-02"})
        self.store.update_site(site["id"], {"nodes": {node_id: {
            "status": ("unknown", "not_started", "in_progress", "done")[index % 4],
            "date": "2024-02-03", "due_date": "2025-04-05", "note": "历史" + node_id}
            for index, node_id in enumerate(NODE_IDS)}})
        with closing(sqlite3.connect(self.store.db_path)) as db, db:
            db.execute("INSERT INTO source_records VALUES(?,?,?,?,?)", (
                "original", site["id"], "progress", 2,
                '{"资管是否录入":"是", "资管录入名称":"不能当作来源名称", "备注":"原样"}'))
            db.execute("UPDATE sites SET issues=?,source_labels=? WHERE id=?", (
                '["历史问题"]', '["原来源"]', site["id"]))
        before = self.store.get_site(site["id"])
        for value in ("修改资管", "", None):
            changed = self.store.update_site(site["id"], {"resource_entry_name": value})
            for key in before.keys() - {"resource_entry_name", "resource_entry_name_is_default", "updated_at"}:
                self.assertEqual(changed[key], before[key], key)
        # Default and source text are not a completion inference.
        self.assertEqual(changed["resource_entry_name"], "原名")
        self.assertEqual(changed["nodes"]["resources"]["status"], "unknown")

    def test_patch_updates_only_requested_name_fields_not_unrelated_autosave(self):
        site = self.store.create_site({"name": "工程", "resource_entry_name": "手动资管"})
        with closing(sqlite3.connect(self.store.db_path)) as db, db:
            db.execute("CREATE TRIGGER forbid_name_write BEFORE UPDATE OF resource_entry_name ON sites "
                       "BEGIN SELECT RAISE(ABORT,'unrequested column write'); END")
        changed = self.store.update_site(site["id"], {"notes": "单独备注", "nodes": {
            "archive": {"note": "单独节点备注"}}})
        self.assertEqual(changed["resource_entry_name"], "手动资管")
        self.assertIs(changed["resource_entry_name_is_default"], False)
        self.assertEqual(changed["nodes"]["archive"]["status"], "not_started")
        self.assertEqual(changed["nodes"]["archive"]["date"], "")

    def test_invalid_node_patch_and_real_sql_failure_rollback_name_and_timestamps(self):
        site = self.store.create_site({"name": "工程", "resource_entry_name": "原资管"})
        before = snapshot(self.store.db_path)
        with self.assertRaises(ValidationError):
            self.store.update_site(site["id"], {"resource_entry_name": "不能部分保存", "nodes": {
                "archive": {"date": "2025-02-30"}}})
        self.assertEqual(snapshot(self.store.db_path), before)
        with closing(sqlite3.connect(self.store.db_path)) as db, db:
            db.execute("CREATE TRIGGER reject_node BEFORE UPDATE ON nodes "
                       "BEGIN SELECT RAISE(ABORT,'simulated disk failure'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.update_site(site["id"], {"resource_entry_name": "先写仍回滚", "nodes": {
                "resources": {"note": "失败"}}})
        self.assertEqual(snapshot(self.store.db_path), before)
        self.assertEqual(Store(self.store.data_dir).get_site(site["id"]), site)

    def test_create_sql_failure_rolls_back_site_nodes_and_metadata(self):
        before = snapshot(self.store.db_path)
        with closing(sqlite3.connect(self.store.db_path)) as db, db:
            db.execute("CREATE TRIGGER reject_nodes BEFORE INSERT ON nodes "
                       "BEGIN SELECT RAISE(ABORT,'simulated insert failure'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.create_site({"name": "不能部分新建", "resource_entry_name": "新资管名"})
        self.assertEqual(snapshot(self.store.db_path), before)

    def test_get_bootstrap_json_exports_and_reopening_never_materialize_default(self):
        created = [self.store.create_site({"name": "默认名"}),
                   self.store.create_site({"name": "手动站名", "resource_entry_name": "手动名"}),
                   self.store.create_site({"name": "清空站名", "resource_entry_name": ""})]
        before = snapshot(self.store.db_path)
        state = json.loads(json.dumps(self.store.bootstrap(), ensure_ascii=False))
        self.assertEqual(state["meta"]["schema_version"], 5)
        self.assertEqual(state["sites"], created)
        for site in created:
            self.assertIsInstance(site["resource_entry_name"], str)
            self.assertIs(type(site["resource_entry_name_is_default"]), bool)
            self.assertEqual(json.loads(json.dumps(self.store.get_site(site["id"]))), site)
        self.store.export_csv()
        self.assertEqual(Store(self.store.data_dir).bootstrap()["sites"], created)
        self.assertEqual(snapshot(self.store.db_path), before)

    def test_csv_adds_name_and_origin_without_dropping_any_historical_node_columns(self):
        expected = {}
        for name, payload, origin in (
                ("默认工程", {}, "默认站点工程名称"),
                ("手动工程", {"resource_entry_name": "独立\n资管,名称\""}, "手动设置"),
                ("清空工程", {"resource_entry_name": ""}, "手动设置"),
                ("公式工程", {"resource_entry_name": " \t=HYPERLINK(1)"}, "手动设置")):
            site = self.store.create_site({"name": name, **payload})
            changed = self.store.update_site(site["id"], {"nodes": {node_id: {
                "status": ("unknown", "not_started", "in_progress", "done")[index % 4],
                "date": "2024-02-03", "due_date": "2025-04-05", "note": "历史\n" + node_id}
                for index, node_id in enumerate(NODE_IDS)}})
            expected[site["id"]] = (changed, origin)
        text = self.store.export_csv()
        self.assertTrue(text.startswith("\ufeff"))
        reader = csv.DictReader(io.StringIO(text.lstrip("\ufeff")))
        rows = list(reader)
        self.assertEqual(len(reader.fieldnames), 19 + 4 * len(NODES))
        self.assertEqual(reader.fieldnames.count("资管录入名称"), 1)
        self.assertEqual(reader.fieldnames.count("资管录入名称来源"), 1)
        for row in rows:
            site, origin = expected[row["站点ID"]]
            name = site["resource_entry_name"]
            self.assertEqual(row["资管录入名称"], "'" + name if name.lstrip().startswith("=") else name)
            self.assertEqual(row["资管录入名称来源"], origin)
            self.assertEqual(row["工程名称"], site["name"])
            for node in NODES:
                for key, suffix in (("status", "状态"), ("date", "日期"),
                                    ("due_date", "计划日期"), ("note", "备注")):
                    self.assertEqual(row[node["label"] + suffix], site["nodes"][node["id"]][key])

    def test_native_backup_preserves_null_manual_empty_and_all_old_rows(self):
        sites = [self.store.create_site({"name": "默认工程"}),
                 self.store.create_site({"name": "工程", "resource_entry_name": "独立资管"}),
                 self.store.create_site({"name": "工程空", "resource_entry_name": ""})]
        before = snapshot(self.store.db_path)
        backup_path = Path(self.store.backup()["path"])
        self.assertEqual(snapshot(backup_path / "flow.sqlite3"), before)
        with closing(sqlite3.connect(backup_path / "flow.sqlite3")) as db:
            self.assertEqual(db.execute("SELECT resource_entry_name FROM sites ORDER BY rowid").fetchall(),
                             [(None,), ("独立资管",), ("",)])
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        self.store.update_site(sites[1]["id"], {"resource_entry_name": "备份后修改"})
        restored = Store(backup_path)
        self.assertEqual(restored.bootstrap()["sites"], sites)
        self.assertEqual(snapshot(restored.db_path), before)


class ResourceEntryNameMigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="resource-migration-", dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path = self.root / "flow.sqlite3"

    def schema3_fixture(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(SCHEMA3_SITES)
            Store._schema(db)
            materials.create_schema(db)
            db.executemany("INSERT INTO meta VALUES(?,?)", [
                ("schema_version", "3"), ("seed_imported", "true"),
                ("seed_info", '{"original": "preserve raw metadata", "count":392}'),
                ("updated_at", '"historic meta timestamp"'),
                ("materials_legacy_imported", '{"sha256":"original","count":2}')])
            db.executemany("INSERT INTO projects VALUES(?,?,?,?,?)", [
                (f"project-{i}", f" P {i} ", f"2024/25项目{i}", "", 0) for i in range(21)])
            for i in range(392):
                site_id = f"site-{i}"
                db.execute("INSERT INTO sites VALUES(?,?,?,?,?,?,?,?,?,?,?)", (
                    site_id, f"原始工程名{i}", f" raw code {i} ", f"project-{i % 21}", "原类型",
                    "2024-01-02", "原备注\n保留", '["原问题"]', '["原来源"]', "旧站点时间",
                    (None, "problem", "normal", "unknown")[i % 4]))
                for index, node_id in enumerate(NODE_IDS):
                    status = ("done" if (node_id == "materials" and i < 307) or
                              (index < 6 and i < 241) else
                              ("unknown", "not_started", "in_progress")[i % 3])
                    db.execute("INSERT INTO nodes VALUES(?,?,?,?,?,?)", (
                        site_id, node_id, status, "2024-02-03", "2025-03-04", f"历史节点{node_id}:{i}"))
                db.execute("INSERT INTO source_records VALUES(?,?,?,?,?)", (
                    f"source-{i}", site_id, "progress", i + 2,
                    '{"资管是否录入": "是", "站点名称":"来源保留", "raw":null}'))
            db.execute("INSERT INTO source_records VALUES('orphan',NULL,'archive',2,'{\"raw\":true}')")
            db.execute("INSERT INTO attachments VALUES('attachment','site-0','resources','旧附件.txt',3,'old',?)",
                       ("a" * 32 + ".blob",))
            for identifier in ("doc-a", "doc-b"):
                db.execute("INSERT INTO material_documents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
                    identifier, identifier, "paper", "physical", "needs_review", "2025-01-02", "",
                    "原经办人", "project-0", 0, "原备注", 7, "created", "updated", "原来源",
                    '[{"sheet":"旧表","row":1}]', '["历史待核对"]', ''))
            db.execute("INSERT INTO material_lines VALUES('line-a','doc-a',0,'光缆','24芯','KM','3.200','1.200')")
            db.execute("INSERT INTO material_allocations"
                       "(id,line_id,position,site_id,quantity) "
                       "VALUES('allocation-a','line-a',0,'site-0','0.200')")
            db.execute("INSERT INTO material_owned_ids VALUES('line-a','line','doc-a')")
            db.execute("INSERT INTO material_owned_ids VALUES('allocation-a','allocation','doc-a')")
            db.execute("INSERT INTO material_links VALUES('doc-a','doc-b')")
            db.execute("INSERT INTO material_raw_records VALUES('raw-a','原表',1,'[\"原值\",null,3]','[\"doc-a\"]')")
        (self.root / "attachments").mkdir()
        (self.root / "attachments" / ("a" * 32 + ".blob")).write_bytes(b"old")

    def test_schema3_to5_nullable_lossless_392_sites_21_projects_and_idempotent_reopen(self):
        self.schema3_fixture()
        columns, before = snapshot(self.path)
        expected = dict(before)
        expected["meta"] = [(key, "5" if key == "schema_version" else value)
                            for key, value in before["meta"]]
        for _ in range(3):
            store = Store(self.root, self.root / "must-not-read-seed")
            self.assertEqual(snapshot(self.path, columns)[1], expected)
            state = store.bootstrap()
            self.assertEqual(state["meta"]["schema_version"], 5)
            self.assertEqual((len(state["sites"]), len(state["projects"])), (392, 21))
            self.assertTrue(all(s["resource_entry_name"] == s["name"] and
                                s["resource_entry_name_is_default"] is True for s in state["sites"]))
            self.assertEqual(sum(s["nodes"]["materials"]["status"] == "done" for s in state["sites"]), 307)
            for node_id in NODE_IDS[:6]:
                self.assertEqual(sum(s["nodes"][node_id]["status"] == "done" for s in state["sites"]), 241)
            self.assertEqual(store.get_attachment("attachment")["path"].read_bytes(), b"old")
            with closing(sqlite3.connect(self.path)) as db:
                column = [r for r in db.execute("PRAGMA table_info(sites)") if r[1] == "resource_entry_name"]
                self.assertEqual(len(column), 1)
                self.assertEqual(column[0][2:5], ("TEXT", 0, None))
                self.assertEqual(db.execute("SELECT resource_entry_name FROM sites").fetchall(), [(None,)] * 392)
                self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
                self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_schema3_with_preexisting_name_column_does_not_overwrite_or_duplicate_it(self):
        self.schema3_fixture()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("ALTER TABLE sites ADD COLUMN resource_entry_name TEXT")
            db.execute("UPDATE sites SET resource_entry_name='手工已设' WHERE id='site-0'")
            db.execute("UPDATE sites SET resource_entry_name='' WHERE id='site-1'")
        store = Store(self.root)
        self.assertEqual(store.get_site("site-0")["resource_entry_name"], "手工已设")
        self.assertEqual(store.get_site("site-1")["resource_entry_name"], "")
        self.assertIs(store.get_site("site-1")["resource_entry_name_is_default"], False)
        before = snapshot(self.path)
        Store(self.root)
        self.assertEqual(snapshot(self.path), before)

    def test_schema3_migration_failure_rolls_back_alter_version_and_all_original_data(self):
        self.schema3_fixture()
        before = snapshot(self.path)
        original = Store._set_meta
        def fail_after_alter(db, key, value):
            if key == "schema_version":
                self.assertIn("resource_entry_name", [r[1] for r in db.execute("PRAGMA table_info(sites)")])
                original(db, key, value)
                raise RuntimeError("interrupted after nullable ALTER and version write")
            return original(db, key, value)
        with mock.patch.object(Store, "_set_meta", side_effect=fail_after_alter):
            with self.assertRaises(RuntimeError):
                Store(self.root)
        self.assertEqual(snapshot(self.path), before)
        self.assertEqual(Store(self.root).bootstrap()["meta"]["schema_version"], 5)

    def test_schema4_missing_required_columns_is_rejected_before_any_ddl(self):
        for missing_problem in (False, True):
            with self.subTest(missing_problem=missing_problem):
                directory = self.root / str(missing_problem)
                directory.mkdir()
                path = directory / "flow.sqlite3"
                with closing(sqlite3.connect(path)) as db, db:
                    ddl = SCHEMA3_SITES
                    if missing_problem:
                        ddl = ddl.replace(",\n    problem_status TEXT CHECK(problem_status IN ('problem','normal','unknown'))", "")
                    db.execute(ddl)
                    db.execute("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
                    db.execute("INSERT INTO meta VALUES('schema_version','4')")
                before = snapshot(path)
                with mock.patch.object(Store, "_schema", side_effect=AssertionError("DDL must not run")) as schema:
                    with self.assertRaises(ValidationError):
                        Store(directory)
                    schema.assert_not_called()
                self.assertEqual(snapshot(path), before)

    def test_concurrent_schema3_migration_adds_nullable_column_once_without_business_changes(self):
        self.schema3_fixture()
        columns, before = snapshot(self.path)
        with ThreadPoolExecutor(max_workers=4) as pool:
            versions = list(pool.map(lambda _: Store(self.root).bootstrap()["meta"]["schema_version"], range(4)))
        self.assertEqual(versions, [5] * 4)
        after = snapshot(self.path, columns)[1]
        for table in before.keys() - {"meta"}:
            self.assertEqual(after[table], before[table], table)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sites WHERE resource_entry_name IS NULL").fetchone()[0], 392)


if __name__ == "__main__":
    unittest.main()
