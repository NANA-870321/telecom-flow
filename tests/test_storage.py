"""Run with: python -m unittest discover -s telecom-flow/tests -p test_storage.py -v.

All temporary databases, fixtures and backups are explicitly under this tests
folder, including on Windows. Original export/seed files are read-only fixtures.
Direct SQLite probes use closing(...) plus the connection transaction context:
SQLite's own context manager commits/rolls back but does NOT close the handle.
"""
import csv
import io
import json
import sqlite3
import sys
import tempfile
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest import mock

APP_DIR = Path(__file__).resolve().parents[1]
TEST_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(APP_DIR))
from storage import BASIS, MAX_ATTACHMENT_BYTES, NODE_IDS, NODES, Store, ValidationError


def load_csv(path):
    with path.open(encoding="utf-8-sig", newline="") as stream:
        return list(csv.DictReader(stream))


def write_csv(path, records, fields):
    with path.open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader()
        writer.writerows(records)


class WalInitializationTests(unittest.TestCase):
    """Exercise cross-process lock retry paths without filesystem side effects."""

    def test_wal_retry_recovers_busy_and_extended_locked(self):
        connection = mock.MagicMock()
        result = mock.MagicMock()
        result.fetchone.return_value = ("wal",)
        busy = sqlite3.OperationalError("database is locked")
        busy.sqlite_errorcode = sqlite3.SQLITE_BUSY
        locked = sqlite3.OperationalError("database table is locked")
        locked.sqlite_errorcode = sqlite3.SQLITE_LOCKED | (1 << 8)
        connection.execute.side_effect = [None, busy, locked, result, None]
        with mock.patch("storage.time.sleep") as sleep:
            Store._enable_wal(connection)
        self.assertEqual(sleep.call_count, 2)
        self.assertEqual(connection.execute.call_args_list[-1], mock.call("PRAGMA busy_timeout=30000"))

    def test_wal_retry_timeout_propagates_original_error_and_restores_timeout(self):
        connection = mock.MagicMock()
        busy = sqlite3.OperationalError("database is locked")
        busy.sqlite_errorcode = sqlite3.SQLITE_BUSY
        connection.execute.side_effect = [None, busy, None]
        with mock.patch("storage.time.monotonic", side_effect=[10, 41]), mock.patch("storage.time.sleep") as sleep:
            with self.assertRaises(sqlite3.OperationalError) as captured:
                Store._enable_wal(connection)
        self.assertIs(captured.exception, busy)
        sleep.assert_not_called()
        self.assertEqual(connection.execute.call_args_list[-1], mock.call("PRAGMA busy_timeout=30000"))

    def test_wal_non_lock_errors_and_unavailable_wal_are_not_hidden(self):
        for failure in (sqlite3.OperationalError("disk I/O error"), None):
            with self.subTest(failure=failure):
                connection = mock.MagicMock()
                result = mock.MagicMock()
                result.fetchone.return_value = ("delete",)
                connection.execute.side_effect = [None, failure or result, None]
                with mock.patch("storage.time.sleep") as sleep:
                    with self.assertRaises(sqlite3.OperationalError):
                        Store._enable_wal(connection)
                sleep.assert_not_called()
                self.assertEqual(connection.execute.call_args_list[-1], mock.call("PRAGMA busy_timeout=30000"))


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="storage-test-", dir=TEST_DIR)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")

    def make_seed(self, tasks=None, progress=None, archive=None):
        directory = self.root / "seed"
        directory.mkdir(exist_ok=True)
        task_fields = ["工程名称", "站点编码", "项目编号", "属性", "交底", "开工", "数字监理",
                       "完工", "单验", "报审", "是否归档", "备注"]
        progress_fields = ["站点名称", "站点编码", "是否数字监理", "数字监理", "是否单站验收",
                           "单验", "是否报审", "报审", "资管是否录入", "是否完工", "现场完工日期",
                           "现场验收是否", "领料是否", "类型", "备注"]
        archive_fields = ["归档名称", "任务编码", "是否归档"]
        for source, records, fields in (("tasks", tasks or [], task_fields),
                                         ("progress", progress or [], progress_fields),
                                         ("archive", archive or [], archive_fields)):
            write_csv(directory / (source + ".csv"), records, fields)
        return directory

    def test_empty_bootstrap_is_json_and_all_paths_are_explicit(self):
        state = self.store.bootstrap()
        self.assertEqual(state["sites"], [])
        self.assertEqual(state["projects"], [])
        self.assertEqual([item["id"] for item in state["nodes"]], list(NODE_IDS))
        self.assertEqual(state["meta"]["schema_version"], 5)
        self.assertEqual(Path(state["meta"]["db_path"]), self.root / "data" / "flow.sqlite3")
        self.assertEqual(self.store.data_dir, self.root / "data")
        self.assertIsInstance(self.store.db_path, Path)
        self.assertNotIn("token", state)
        self.assertIn(BASIS, state["meta"]["seed_info"]["basis"])
        json.dumps(state)

    def test_site_updates_record_activity_history(self):
        site = self.store.create_site({"name": "Audit site"})
        self.assertEqual(self.store.list_activity(), [])
        self.store.update_site(site["id"], {"notes": "changed note", "nodes": {"safety": {"status": "done"}}})
        history = self.store.list_activity(10, site["id"])
        self.assertEqual(len(history), 1)
        item = history[0]
        self.assertEqual((item["action"], item["entity"], item["entity_id"]), ("update", "site", site["id"]))
        self.assertIn("更新站点", item["summary"])
        self.assertIn("备注", item["summary"])
        self.assertEqual(item["details"]["fields"]["notes"]["before"], "")
        self.assertEqual(item["details"]["fields"]["notes"]["after"], "changed note")
        self.assertEqual(item["details"]["nodes"]["safety"]["status"]["after"], "done")

    def test_project_owner_is_optional_and_persists(self):
        project = self.store.create_project({"name": "负责人项目", "code": "P-OWN", "owner": "张工"})
        self.assertEqual(project["owner"], "张工")
        updated = self.store.update_project(project["id"], {"owner": "李工"})
        self.assertEqual(updated["owner"], "李工")
        reopened = Store(self.store.data_dir)
        self.assertEqual(reopened.bootstrap()["projects"][0]["owner"], "李工")
        cleared = reopened.update_project(project["id"], {"owner": ""})
        self.assertEqual(cleared["owner"], "")

    def test_project_and_site_focus_persist_and_clear(self):
        project = self.store.create_project({"name": "重点标记项目", "code": "P-FOCUS", "focus": 1})
        self.assertEqual(project["focus"], 1)
        site = self.store.create_site({"name": "重点标记站点", "project_id": project["id"], "focus": True})
        self.assertEqual(site["focus"], 1)
        self.store.update_project(project["id"], {"focus": 0})
        cleared = self.store.update_site(site["id"], {"focus": 0})
        self.assertEqual(cleared["focus"], 0)
        self.store.update_site(site["id"], {"focus": 1})
        reopened = Store(self.store.data_dir)
        self.assertEqual(reopened.bootstrap()["projects"][0]["focus"], 0)
        self.assertEqual(reopened.get_site(site["id"])["focus"], 1)
        with self.assertRaises(ValidationError):
            self.store.update_project(project["id"], {"focus": 2})
        with self.assertRaises(ValidationError):
            self.store.update_project(project["id"], {})

    def test_create_and_restart_persists_ids_fields_and_ten_nodes(self):
        project = self.store.create_project({"name": "项目A", "code": " B 01 "})
        site = self.store.create_site({"name": "站点A", "code": "371626 BA3 0005",
                                      "project_id": project["id"], "type": "基站",
                                      "actual_completed_at": "2026-01-03", "notes": "独立现场日期"})
        self.assertEqual(len(site["nodes"]), 10)
        self.assertTrue(all(item["status"] == "not_started" for item in site["nodes"].values()))
        self.assertTrue(all(item["date"] == "" for item in site["nodes"].values()))
        self.assertEqual(site["nodes"]["completion"]["status"], "not_started")
        reopened = Store(self.store.data_dir)
        self.assertEqual(reopened.get_site(site["id"]), site)
        self.assertEqual(reopened.bootstrap()["projects"], [project])
        self.assertEqual(site["code"], "371626 BA3 0005")

    def test_partial_patch_reopen_clear_project_and_dates_without_cascades(self):
        project = self.store.create_project({"name": "项目"})
        site = self.store.create_site({"name": "站点", "project_id": project["id"]})
        updated = self.store.update_site(site["id"], {
            "actual_completed_at": "2026-01-01", "nodes": {
                "completion": {"status": "done", "date": "2026-02-02", "note": "资料日期"},
                "materials": {"status": "in_progress", "due_date": "2026-05-01"}}})
        self.assertEqual(updated["actual_completed_at"], "2026-01-01")
        self.assertEqual(updated["nodes"]["completion"]["date"], "2026-02-02")
        self.assertEqual(updated["nodes"]["acceptance"]["status"], "not_started")
        reopened = self.store.update_site(site["id"], {"project_id": None, "nodes": {
            "completion": {"status": "not_started", "date": ""}}})
        self.assertIsNone(reopened["project_id"])
        self.assertEqual(reopened["nodes"]["completion"]["note"], "资料日期")
        self.assertEqual(reopened["nodes"]["materials"]["due_date"], "2026-05-01")
        self.assertEqual(reopened["id"], site["id"])
        self.assertNotEqual(updated["updated_at"], site["updated_at"])

    def test_validation_whitelist_and_atomic_invalid_patch(self):
        site = self.store.create_site({"name": "原值"})
        invalid = [None, [], {"id": "change"}, {"name": ""}, {"name": "  "},
                   {"name": 23}, {"project_id": "missing"}, {"project_id": ""},
                   {"actual_completed_at": None}, {"actual_completed_at": "2026-02-30"},
                   {"actual_completed_at": "2026-1-01"}, {"actual_completed_at": "20260101"},
                   {"nodes": None}, {"nodes": []}, {"nodes": {"acceptance_all": {}}},
                   {"nodes": {"safety": {"status": "complete"}}},
                   {"nodes": {"safety": {"status": []}}},
                   {"nodes": {"safety": {"other": "value"}}},
                   {"nodes": {"safety": {"date": "2025-02-29"}}},
                   {"name": "不能部分保存", "nodes": {"safety": {"note": 12}}}]
        for patch in invalid:
            with self.subTest(patch=patch), self.assertRaises(ValidationError):
                self.store.update_site(site["id"], patch)
            self.assertEqual(self.store.get_site(site["id"]), site)
        for payload in ({}, {"name": None}, {"name": "ok", "nodes": {}}, {"name": "\x00"}):
            with self.subTest(payload=payload), self.assertRaises(ValidationError):
                self.store.create_site(payload)
        for payload in ({}, {"name": ""}, {"name": "P", "id": "x"}, {"name": "P", "code": 1}):
            with self.assertRaises(ValidationError):
                self.store.create_project(payload)
        self.assertEqual(self.store.summary()["total_sites"], 1)

    def test_missing_keys_and_sql_payloads_are_data(self):
        for action in (lambda: self.store.get_site("missing"),
                       lambda: self.store.update_site("missing", {}),
                       lambda: self.store.get_attachment("missing"),
                       lambda: self.store.add_attachment("missing", "safety", "a.txt", b"x")):
            with self.assertRaises(KeyError):
                action()
        malicious = "x'); DROP TABLE sites; --"
        project = self.store.create_project({"name": malicious})
        site = self.store.create_site({"name": malicious, "code": malicious,
                                      "project_id": project["id"]})
        self.assertEqual(self.store.get_site(site["id"])["name"], malicious)
        with self.assertRaises(KeyError):
            self.store.get_site("' OR 1=1 --")
        with self.assertRaises(ValidationError):
            self.store.update_site(site["id"], {"name=?, id": "x"})
        self.assertEqual(self.store.summary()["total_sites"], 1)

    def test_pending_unknown_and_overdue_have_separate_denominators(self):
        seed = self.make_seed(tasks=[{"工程名称": "导入", "站点编码": "A",
                                      "项目编号": "P", "属性": "项目"}])
        store = Store(self.root / "imported", seed)
        self.assertEqual(store.summary()["pending"], 0)
        self.assertEqual(store.summary()["unknown"], 10)
        manual = store.create_site({"name": "手工"})
        store.update_site(manual["id"], {"actual_completed_at": "2026-01-01", "nodes": {
            "safety": {"status": "done", "due_date": "2000-01-01"},
            "start": {"status": "in_progress", "due_date": "2000-01-01"},
            "completion": {"status": "unknown", "due_date": "2000-01-01"}}})
        summary = store.summary()
        self.assertEqual(summary["total_sites"], 2)
        self.assertEqual(summary["total_projects"], 1)
        self.assertEqual(summary["actual_completed"], 1)
        self.assertEqual(summary["pending"], 8)
        self.assertEqual(summary["unknown"], 11)
        self.assertEqual(summary["overdue"], 1)
        self.assertEqual(summary["nodes"]["start"]["pending"], 1)
        for node in summary["nodes"].values():
            self.assertEqual(sum(node[key] for key in ("unknown", "not_started", "in_progress", "done")), 2)
            self.assertEqual(node["pending"], node["not_started"] + node["in_progress"])

    def test_attachment_bytes_safe_generated_names_restart_and_10mib_limit(self):
        site = self.store.create_site({"name": "站点"})
        content = b"\x00\xff<html>not executed</html>"
        attachment = self.store.add_attachment(site["id"], "safety", "记录.html", content)
        loaded = Store(self.store.data_dir).get_attachment(attachment["id"])
        self.assertEqual(loaded["path"].read_bytes(), content)
        self.assertEqual(loaded["path"].parent, self.store.data_dir / "attachments")
        self.assertNotEqual(loaded["path"].name, attachment["filename"])
        self.assertEqual(loaded["filename"], "记录.html")
        self.assertEqual(self.store.get_site(site["id"])["attachments"], [attachment])
        boundary = self.store.add_attachment(site["id"], "installation", "大文件.bin", b"x" * MAX_ATTACHMENT_BYTES)
        self.assertEqual(boundary["size"], MAX_ATTACHMENT_BYTES)
        empty = self.store.add_attachment(site["id"], "resources", "empty.txt", b"")
        self.assertEqual(empty["size"], 0)
        for name in ("../evil.txt", "..\\evil.txt", "C:\\evil.txt", "a:b", "", "..",
                     "bad\r\n.txt", "a\x00b", "x" * 256):
            with self.subTest(name=name), self.assertRaises(ValidationError):
                self.store.add_attachment(site["id"], "safety", name, b"x")
        for node, content in (("all_acceptance", b"x"), ("safety", "text"),
                              ("safety", b"x" * (MAX_ATTACHMENT_BYTES + 1))):
            with self.assertRaises(ValidationError):
                self.store.add_attachment(site["id"], node, "ok.bin", content)
        with self.assertRaises(KeyError):
            self.store.get_attachment("../../flow.sqlite3")

    def test_attachment_insert_failure_rolls_back_and_removes_new_blob(self):
        site = self.store.create_site({"name": "站点"})
        # A real SQLite failure, not merely a validation error before a write.
        with closing(sqlite3.connect(self.store.db_path)) as connection, connection:
            connection.execute("CREATE TRIGGER reject_attachment BEFORE INSERT ON attachments "
                               "BEGIN SELECT RAISE(ABORT, 'disk failure simulation'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.add_attachment(site["id"], "safety", "a.bin", b"payload")
        self.assertEqual(self.store.get_site(site["id"]), site)
        self.assertEqual(list((self.store.data_dir / "attachments").iterdir()), [])

    def test_corrupt_attachment_path_metadata_is_rejected(self):
        site = self.store.create_site({"name": "站点"})
        attachment = self.store.add_attachment(site["id"], "safety", "a.txt", b"data")
        with closing(sqlite3.connect(self.store.db_path)) as connection, connection:
            connection.execute("UPDATE attachments SET storage_name=? WHERE id=?",
                               ("../../flow.sqlite3", attachment["id"]))
        with self.assertRaises(ValidationError):
            self.store.get_attachment(attachment["id"])
        with self.assertRaises(ValidationError):
            self.store.backup()
        self.assertEqual(list((self.store.data_dir / "backups").iterdir()), [])

    def test_backup_is_consistent_database_plus_attachments_and_not_recursive(self):
        project = self.store.create_project({"name": "备份项目"})
        site = self.store.create_site({"name": "备份前", "project_id": project["id"]})
        attachment = self.store.add_attachment(site["id"], "archive", "archive.txt", b"backup me")
        first = self.store.backup()
        second = self.store.backup()
        self.assertNotEqual(first["path"], second["path"])
        self.assertTrue(first["created_at"])
        backup_dir = Path(first["path"])
        self.assertTrue(backup_dir.is_relative_to(self.store.data_dir / "backups"))
        self.assertFalse((backup_dir / "backups").exists())
        self.store.update_site(site["id"], {"name": "备份后"})
        restored = Store(backup_dir)
        self.assertEqual(restored.get_site(site["id"])["name"], "备份前")
        self.assertEqual(restored.get_attachment(attachment["id"])["path"].read_bytes(), b"backup me")
        with closing(sqlite3.connect(backup_dir / "flow.sqlite3")) as connection, connection:
            self.assertEqual(connection.execute("PRAGMA integrity_check").fetchone()[0], "ok")

    def test_restore_backup_roundtrip_creates_safety_copy(self):
        project = self.store.create_project({"name": "恢复项目"})
        site = self.store.create_site({"name": "恢复前", "project_id": project["id"]})
        attachment = self.store.add_attachment(site["id"], "archive", "keep.txt", b"keep")
        snapshot = self.store.backup()
        name = Path(snapshot["path"]).name
        self.store.update_site(site["id"], {"name": "恢复后"})
        later = self.store.add_attachment(site["id"], "archive", "later.txt", b"later")

        listed = self.store.list_backups()
        self.assertEqual(listed[0]["name"], name)
        self.assertEqual(listed[0]["attachment_count"], 1)

        result = self.store.restore_backup(name)
        self.assertEqual(result["restored"], name)
        self.assertEqual(result["attachments"], 1)
        self.assertTrue((Path(result["safety"]) / "flow.sqlite3").is_file())
        self.assertEqual(self.store.get_site(site["id"])["name"], "恢复前")
        self.assertEqual(self.store.get_attachment(attachment["id"])["path"].read_bytes(), b"keep")
        with self.assertRaises(KeyError):
            self.store.get_attachment(later["id"])
        safety_site = Store(Path(result["safety"])).get_site(site["id"])
        self.assertEqual(safety_site["name"], "恢复后")

    def test_restore_backup_rejects_unknown_or_traversal_names(self):
        for name in ("", "../flow.sqlite3", "20260101-000000-" + "a" * 32):
            with self.assertRaises(ValidationError):
                self.store.restore_backup(name)

    def test_import_backup_zip_roundtrip_and_safety_copy(self):
        project = self.store.create_project({"name": "ZIP 导入项目"})
        site = self.store.create_site({"name": "ZIP 导入前", "project_id": project["id"]})
        attachment = self.store.add_attachment(site["id"], "archive", "zip.txt", b"zip payload")
        snapshot = self.store.backup()
        source = Path(snapshot["path"])
        archive = self.root / "telecom-backup.zip"
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
            bundle.write(source / "flow.sqlite3", "20260101-test/flow.sqlite3")
            for item in (source / "attachments").iterdir():
                bundle.write(item, "20260101-test/attachments/" + item.name)
        self.store.update_site(site["id"], {"name": "ZIP 导入后"})

        result = self.store.import_backup_zip(archive, "telecom-backup.zip")
        self.assertEqual(result["source_filename"], "telecom-backup.zip")
        self.assertRegex(result["backup"], r"^\d{8}-\d{6}-[0-9a-f]{32}$")
        self.assertEqual(result["backup"], result["restore"]["restored"])
        self.assertEqual(self.store.get_site(site["id"])["name"], "ZIP 导入前")
        self.assertEqual(self.store.get_attachment(attachment["id"])["path"].read_bytes(), b"zip payload")
        self.assertTrue((Path(result["restore"]["safety"]) / "flow.sqlite3").is_file())

    def test_import_backup_zip_rejects_traversal_and_unknown_paths(self):
        snapshot = self.store.backup()
        source = Path(snapshot["path"])
        archive = self.root / "unsafe.zip"
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
            bundle.write(source / "flow.sqlite3", "20260101-test/flow.sqlite3")
            bundle.writestr("../outside.txt", "must not escape")
        with self.assertRaises(ValidationError):
            self.store.import_backup_zip(archive)
        self.assertFalse((self.root / "outside.txt").exists())

    def test_empty_backup_and_copy_failure_never_report_success(self):
        self.assertTrue((Path(self.store.backup()["path"]) / "flow.sqlite3").is_file())
        site = self.store.create_site({"name": "站点"})
        self.store.add_attachment(site["id"], "safety", "a.txt", b"x")
        existing = set((self.store.data_dir / "backups").iterdir())
        with mock.patch("storage.shutil.copy2", side_effect=OSError("copy failure")):
            with self.assertRaises(OSError):
                self.store.backup()
        self.assertEqual(set((self.store.data_dir / "backups").iterdir()), existing)

    def test_export_is_bom_current_rows_not_sources_and_formula_safe(self):
        project = self.store.create_project({"name": "=HYPERLINK(\"bad\")", "code": "+evil"})
        site = self.store.create_site({"name": "=1+1", "code": "@SUM(1)",
                                      "project_id": project["id"], "notes": "\t=bad"})
        self.store.update_site(site["id"], {"name": "  -cmd", "nodes": {
            "safety": {"note": "+SUM(2)", "date": "2026-01-01", "status": "done"}}})
        exported = self.store.export_csv()
        self.assertTrue(exported.startswith("\ufeff"))
        rows = list(csv.reader(io.StringIO(exported.lstrip("\ufeff"))))
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[1][1], "'  -cmd")
        self.assertEqual(rows[1][2], "'@SUM(1)")
        self.assertEqual(rows[1][3], "'=HYPERLINK(\"bad\")")
        self.assertEqual(rows[1][4], "'+evil")
        # 派单日期/立项日期 were inserted before 类型, so 备注 moved right.
        self.assertEqual(rows[1][9], "'\t=bad")
        self.assertIn("'+SUM(2)", rows[1])
        self.assertEqual(self.store.get_site(site["id"])["name"], "  -cmd")

    def test_each_operation_uses_independent_thread_safe_connections(self):
        site = self.store.create_site({"name": "共享站点"})

        def worker(index):
            store = self.store if index % 2 else Store(self.store.data_dir)
            created = store.create_site({"name": f"线程{index}"})
            node = NODE_IDS[index]
            store.update_site(site["id"], {"nodes": {node: {"note": str(index)}}})
            attachment = store.add_attachment(created["id"], "safety", f"{index}.txt", str(index).encode())
            store.bootstrap()
            store.summary()
            return store.get_attachment(attachment["id"])["path"].read_bytes()

        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(worker, range(10)))
        self.assertEqual(results, [str(index).encode() for index in range(10)])
        self.assertEqual(self.store.summary()["total_sites"], 11)
        shared = self.store.get_site(site["id"])
        self.assertEqual([shared["nodes"][key]["note"] for key in NODE_IDS], [str(index) for index in range(10)])

    def test_actual_and_reporting_separate_acceptance_only_single_and_materials_unknown(self):
        seed = self.make_seed(tasks=[{"工程名称": "站点A", "站点编码": "A", "项目编号": "P",
                                      "属性": "项目", "完工": "2026年2月1日", "是否归档": "否"}],
                              progress=[{"站点名称": "子记录", "站点编码": "A", "是否完工": "是",
                                         "现场完工日期": "2026年1月5日", "是否单站验收": "否",
                                         "现场验收是否": "是", "领料是否": "是", "是否数字监理": "否",
                                         "资管是否录入": "是"}])
        store = Store(self.root / "imported", seed)
        site = store.bootstrap()["sites"][0]
        self.assertEqual(site["actual_completed_at"], "2026-01-05")
        self.assertEqual(site["nodes"]["completion"]["date"], "2026-02-01")
        self.assertEqual(site["nodes"]["acceptance"]["status"], "not_started")
        self.assertEqual(site["nodes"]["supervision"]["status"], "not_started")
        self.assertEqual(site["nodes"]["resources"]["status"], "done")
        self.assertEqual(site["nodes"]["materials"]["status"], "unknown")
        self.assertEqual(site["nodes"]["installation"]["status"], "unknown")
        self.assertEqual(site["nodes"]["archive"]["status"], "not_started")
        self.assertEqual(site["nodes"]["safety"]["status"], "unknown")
        store.update_site(site["id"], {"nodes": {"materials": {"status": "done"},
                                               "installation": {"status": "in_progress"}}})
        self.assertEqual(store.get_site(site["id"])["nodes"]["materials"]["status"], "done")

    def test_physical_yes_does_not_complete_reporting_and_empty_status_is_unknown(self):
        seed = self.make_seed(tasks=[{"工程名称": "站点", "站点编码": "A"}],
                              progress=[{"站点名称": "站点", "站点编码": "A", "是否完工": "是",
                                         "现场完工日期": "2026年1月2日", "现场验收是否": "是",
                                         "单验": "2026年1月3日"}])
        site = Store(self.root / "imported", seed).bootstrap()["sites"][0]
        self.assertEqual(site["actual_completed_at"], "2026-01-02")
        self.assertEqual(site["nodes"]["completion"]["status"], "unknown")
        self.assertEqual(site["nodes"]["completion"]["date"], "")
        self.assertEqual(site["nodes"]["acceptance"]["status"], "unknown")
        self.assertEqual(site["nodes"]["acceptance"]["date"], "2026-01-03")

    def test_multichild_conflicts_and_cancellation_preserve_all_facts(self):
        tasks = [{"工程名称": "任务", "站点编码": "A", "交底": "2026年2月30日", "备注": "取消"}]
        progress = [{"站点名称": "子1", "站点编码": "A", "现场完工日期": "2026年1月1日",
                     "是否数字监理": "是", "数字监理": "2026年2月1日"},
                    {"站点名称": "子2", "站点编码": "A", "现场完工日期": "2026年1月2日",
                     "是否数字监理": "否", "数字监理": "2026年2月2日"}]
        archive = [{"归档名称": "归档1", "任务编码": "A"}, {"归档名称": "归档2", "任务编码": "A"},
                   {"归档名称": "孤立", "任务编码": ""}]
        seed = self.make_seed(tasks, progress, archive)
        store = Store(self.root / "imported", seed)
        data = store.bootstrap()
        self.assertEqual(len(data["sites"]), 1)
        site = data["sites"][0]
        self.assertEqual(site["actual_completed_at"], "")
        self.assertEqual(site["nodes"]["supervision"]["status"], "unknown")
        self.assertEqual(site["nodes"]["supervision"]["date"], "")
        self.assertEqual(site["nodes"]["safety"]["status"], "unknown")
        self.assertEqual(len(site["source_records"]), 5)
        for phrase in ("2条", "日期冲突", "状态冲突", "取消", "无效"):
            self.assertTrue(any(phrase in issue for issue in site["issues"]), phrase)
        self.assertEqual(data["meta"]["seed_info"]["orphan_archive_count"], 1)
        self.assertEqual(data["meta"]["seed_info"]["orphan_archive_records"][0]["record"],
                         {"归档名称": "孤立", "任务编码": "", "是否归档": ""})

    def test_blank_children_do_not_discard_unique_actual_date(self):
        seed = self.make_seed(tasks=[{"工程名称": "任务", "站点编码": "A"}],
                              progress=[{"站点名称": "子1", "站点编码": "A", "现场完工日期": "2026年1月1日"},
                                         {"站点名称": "子2", "站点编码": "A"}])
        site = Store(self.root / "imported", seed).bootstrap()["sites"][0]
        self.assertEqual(site["actual_completed_at"], "2026-01-01")
        self.assertEqual(len(site["source_records"]), 3)

    def test_import_once_preserves_manual_updates_and_fresh_seed_ids_are_stable(self):
        seed = self.make_seed(tasks=[{"工程名称": "任务", "站点编码": "A B", "项目编号": "P", "属性": "项目"},
                                     {"工程名称": "另任务", "站点编码": "A_B", "项目编号": "P", "属性": "项目"}])
        first = Store(self.root / "first", seed)
        original = first.bootstrap()
        site = original["sites"][0]
        first.update_site(site["id"], {"name": "用户修改", "nodes": {"archive": {"status": "done"}}})
        # Seed is deliberately changed; opening an imported database must not read
        # or replay it, nor overwrite the user's status/name.
        (seed / "tasks.csv").write_text("invalid changed seed", encoding="utf-8")
        reopened = Store(first.data_dir, seed)
        self.assertEqual(len(reopened.bootstrap()["sites"]), 2)
        self.assertEqual(reopened.get_site(site["id"])["name"], "用户修改")
        self.assertEqual(reopened.get_site(site["id"])["nodes"]["archive"]["status"], "done")
        self.make_seed(tasks=[{"工程名称": "任务", "站点编码": "A B", "项目编号": "P", "属性": "项目"},
                              {"工程名称": "另任务", "站点编码": "A_B", "项目编号": "P", "属性": "项目"}])
        second = Store(self.root / "second", seed).bootstrap()
        self.assertEqual([item["id"] for item in original["sites"]], [item["id"] for item in second["sites"]])
        self.assertEqual(original["projects"], second["projects"])
        self.assertEqual([item["code"] for item in second["sites"]], ["A B", "A_B"])

    def test_failed_seed_import_rolls_back_and_can_retry(self):
        seed = self.make_seed(tasks=[{"工程名称": "任务", "站点编码": "A"}])
        directory = self.root / "retry"
        with mock.patch.object(Store, "_save_source", side_effect=sqlite3.OperationalError("write failed")):
            with self.assertRaises(sqlite3.OperationalError):
                Store(directory, seed)
        with closing(sqlite3.connect(directory / "flow.sqlite3")) as connection, connection:
            tables = connection.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            self.assertEqual(tables, [])
        store = Store(directory, seed)
        self.assertEqual(store.summary()["total_sites"], 1)
        with self.assertRaises(ValidationError):
            Store(self.root / "missing", self.root / "no-such-seed")

    def test_concurrent_initialization_imports_only_once(self):
        seed = self.make_seed(tasks=[{"工程名称": "任务", "站点编码": "A"}],
                              archive=[{"归档名称": "归档", "任务编码": "A"}])
        # Repeat fresh first-creation races, rather than only exercising an
        # already-WAL database. Every iteration is still test-owned temporary data.
        for iteration in range(8):
            directory = self.root / f"concurrent-{iteration}"
            with ThreadPoolExecutor(max_workers=8) as pool:
                states = list(pool.map(lambda _: Store(directory, seed).bootstrap(), range(8)))
            self.assertTrue(all(len(state["sites"]) == 1 for state in states))
            self.assertTrue(all(len(state["sites"][0]["source_records"]) == 2 for state in states))

    def test_durability_pragma_and_real_sql_failure_are_not_hidden(self):
        with self.store._connect() as connection:
            self.assertEqual(connection.execute("PRAGMA synchronous").fetchone()[0], 2)
            self.assertEqual(connection.execute("PRAGMA foreign_keys").fetchone()[0], 1)
            self.assertEqual(connection.execute("PRAGMA journal_mode").fetchone()[0], "wal")
        site = self.store.create_site({"name": "旧值"})
        with closing(sqlite3.connect(self.store.db_path)) as connection, connection:
            connection.execute("CREATE TRIGGER reject_node BEFORE UPDATE ON nodes "
                               "BEGIN SELECT RAISE(ABORT, 'write failure'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.update_site(site["id"], {"name": "不能保留", "nodes": {"safety": {"status": "done"}}})
        self.assertEqual(self.store.get_site(site["id"]), site)


    def test_ai_client_token_audit_and_read_scope(self):
        project = self.store.create_project({'name': 'AI 项目', 'code': 'AI-P1'})
        site = self.store.create_site({'name': 'AI 测试站点', 'project_id': project['id']})
        created = self.store.create_ai_client({'name': '测试 AI', 'permissions': 'read,write'})
        self.assertTrue(created['token'].startswith('ai_'))
        self.assertEqual(created['client']['permissions'], ['read', 'write'])
        self.assertEqual(len(self.store.list_ai_clients()), 1)
        client = self.store.authenticate_ai_token(created['token'])
        self.assertEqual(client['id'], created['client']['id'])
        self.assertTrue(self.store.list_ai_clients()[0]['last_used_at'])
        self.assertIsNone(self.store.authenticate_ai_token('ai_wrong'))
        listing = self.store.ai_list_sites(q='AI 测试', limit=10)
        self.assertEqual(listing['total'], 1)
        self.assertEqual(listing['sites'][0]['id'], site['id'])
        self.assertEqual(self.store.ai_get_site(site['id'])['project_name'], 'AI 项目')
        overview = self.store.ai_overview()
        self.assertEqual(overview['total_sites'], 1)
        self.assertIn('start', overview['projects'][0]['gaps'])
        self.store.log_ai_call(client, 'PATCH', '/api/ai/v1/sites/' + site['id'], 'write', 200,
                               'site', site['id'], {'notes': 'before'}, {'notes': 'after'})
        audit = self.store.list_ai_audit(10)
        self.assertEqual(audit[0]['action'], 'write')
        self.assertEqual(audit[0]['before'], {'notes': 'before'})
        self.store.revoke_ai_client(client['id'])
        self.assertIsNone(self.store.authenticate_ai_token(created['token']))

class RealExportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix="storage-real-", dir=TEST_DIR)
        cls.addClassCleanup(cls.temp.cleanup)
        cls.root = Path(cls.temp.name)
        seed = APP_DIR / "seed"
        if not all((seed / name).is_file() for name in ("tasks.csv", "progress.csv", "archive.csv")):
            sources = {"tasks": APP_DIR.parent / "notion_review/export_3/files/000006.csv",
                       "progress": APP_DIR.parent / "notion_review/export_2/files/000004.csv",
                       "archive": APP_DIR.parent / "notion_review/export_1/files/000002.csv"}
            if not all(path.is_file() for path in sources.values()):
                raise unittest.SkipTest("原始 CSV 与 seed 尚未就绪")
            seed = cls.root / "seed"
            seed.mkdir()
            for name, path in sources.items():
                # Copy into a test-owned temporary directory, never mutate source.
                (seed / (name + ".csv")).write_bytes(path.read_bytes())
        cls.tasks = load_csv(seed / "tasks.csv")
        cls.progress = load_csv(seed / "progress.csv")
        cls.archive = load_csv(seed / "archive.csv")
        cls.store = Store(cls.root / "data", seed)
        cls.state = cls.store.bootstrap()

    def test_exact_real_counts_and_every_node_present(self):
        self.assertEqual((len(self.tasks), len(self.progress), len(self.archive)), (307, 237, 318))
        self.assertEqual(len(self.state["sites"]), 392)
        self.assertEqual(len(self.state["projects"]), 21)
        info = self.state["meta"]["seed_info"]
        self.assertEqual((info["task_records"], info["unassigned_records"], info["candidate_sites"]), (307, 85, 392))
        self.assertEqual(info["orphan_archive_count"], 4)
        self.assertEqual(len(info["orphan_archive_records"]), 4)
        self.assertIn("物理站点", info["basis"])
        for site in self.state["sites"]:
            self.assertEqual(list(site["nodes"]), list(NODE_IDS))
            self.assertEqual(site["nodes"]["materials"]["status"], "unknown")
            self.assertEqual(site["nodes"]["installation"]["status"], "unknown")
        json.dumps(self.state)

    def test_full_sources_preserved_exactly_including_orphan_rows(self):
        saved = [source for site in self.state["sites"] for source in site["source_records"]]
        saved.extend(self.state["meta"]["seed_info"]["orphan_archive_records"])
        self.assertEqual(len(saved), 307 + 237 + 318)
        for source_name, expected in (("tasks", self.tasks), ("progress", self.progress), ("archive", self.archive)):
            actual = [item["record"] for item in sorted(saved, key=lambda item: item["row_number"])
                      if item["source"] == source_name]
            self.assertEqual(actual, expected)
        with closing(sqlite3.connect(self.store.db_path)) as connection, connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM source_records WHERE site_id IS NULL").fetchone()[0], 4)

    def test_exact_raw_codes_and_unassigned_are_not_invented_sites(self):
        by_code = {site["code"]: site for site in self.state["sites"] if site["code"]}
        self.assertEqual(set(by_code), {row["站点编码"] for row in self.tasks})
        for code in ("371626 BA3 0005", "371626 BA3 0006", "371626 BA3 0036"):
            self.assertIn(code, by_code)
        unassigned = [site for site in self.state["sites"] if "未归属工程进展" in site["source_labels"]]
        self.assertEqual(len(unassigned), 85)
        self.assertTrue(all(site["project_id"] is None and site["code"] == "" for site in unassigned))
        self.assertTrue(all(len(site["source_records"]) == 1 for site in unassigned))
        self.assertTrue(any("取消" in issue for site in self.state["sites"] for issue in site["issues"]))

    def test_one_task_two_progress_children_retained_and_flagged(self):
        site = next(site for site in self.state["sites"] if site["code"] == "371626_BA5_02BT")
        children = [item for item in site["source_records"] if item["source"] == "progress"]
        self.assertEqual(len(children), 2)
        self.assertEqual(len({item["record"]["站点名称"] for item in children}), 2)
        self.assertTrue(any("2条" in issue for issue in site["issues"]))
        self.assertEqual(site["actual_completed_at"], "2026-09-01")
        self.assertEqual(site["nodes"]["completion"]["date"], "2026-10-20")
        self.assertEqual(site["nodes"]["completion"]["status"], "done")
        self.assertEqual(site["nodes"]["acceptance"]["status"], "not_started")

    def test_real_archive_one_to_many_and_summary_count_basis(self):
        multi = [site for site in self.state["sites"]
                 if sum(item["source"] == "archive" for item in site["source_records"]) > 1]
        self.assertTrue(multi)
        self.assertEqual(sum(item["source"] == "archive" for site in self.state["sites"]
                             for item in site["source_records"]), 314)
        summary = self.store.summary()
        self.assertEqual(summary["total_sites"], 392)
        self.assertEqual(summary["total_projects"], 21)
        self.assertEqual(summary["nodes"]["materials"]["unknown"], 392)
        self.assertEqual(summary["nodes"]["materials"]["pending"], 0)
        for node in summary["nodes"].values():
            self.assertEqual(node["unknown"] + node["not_started"] + node["in_progress"] + node["done"], 392)

    def test_real_reporting_task_date_is_not_physical_and_no_extra_acceptance(self):
        site = next(site for site in self.state["sites"] if site["code"] == "371626_AA5_019J")
        progress = next(item["record"] for item in site["source_records"] if item["source"] == "progress")
        self.assertEqual(progress["是否完工"], "是")
        self.assertEqual(site["actual_completed_at"], "2025-09-23")
        self.assertEqual(site["nodes"]["acceptance"]["status"], "not_started")
        self.assertNotIn("现场验收", [item["label"] for item in NODES])
        self.assertEqual(len(list(csv.reader(io.StringIO(self.store.export_csv().lstrip("\ufeff"))))), 393)


if __name__ == "__main__":
    unittest.main()
