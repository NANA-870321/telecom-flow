"""Batch site import: server-generated Excel template and row-wise import API.

Run with: python -m unittest discover -s tests -p test_import_sites.py -v

Every server/store instance below uses a test-owned temporary directory under
test-artifacts/import-sites; the live 8766/8767 databases are never touched.
"""
from __future__ import annotations

import io
import json
import sqlite3
import sys
import tempfile
import threading
import unittest
from contextlib import closing
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import unquote
from urllib.request import Request, urlopen

from openpyxl import Workbook, load_workbook

ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT / "test-artifacts" / "import-sites"
sys.path.insert(0, str(ROOT))

from app import LocalServer  # noqa: E402
from storage import NODE_IDS, ConflictError, Store  # noqa: E402

HEADERS = ["站点工程名称*", "来源编码", "项目归属（项目名称）", "工程类型", "档案备注"]
NEW_HEADERS = ["站点工程名称*", "来源编码", "项目归属（项目名称）", "工程类型",
               "派单日期", "立项日期", "现场实际完工日期", "档案备注"]
XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
MAX_IMPORT_BYTES = 5 * 1024 * 1024
DUPLICATE_REASON = "站点工程名称已存在，请核对后重试"
UNREADABLE = "无法读取 Excel 文件"
NO_ROWS = "没有可导入的数据行"
TOO_MANY = "单次最多导入 500 行"


def workbook_bytes(rows, headers=HEADERS, sheet_title="Sheet1"):
    """Build a minimal .xlsx with the template header plus the given data rows."""
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = sheet_title
    if headers is not None:
        sheet.append(list(headers))
    for row in rows:
        sheet.append(list(row))
    stream = io.BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


class ImportApiTests(unittest.TestCase):
    def setUp(self):
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=ARTIFACTS, prefix="import-sites-")
        self.addCleanup(self.temp.cleanup)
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

    def call(self, path, method="GET", data=None, headers=None, token=True,
             content_type=XLSX_TYPE):
        request_headers = dict(headers or {})
        if method != "GET":
            request_headers.setdefault("Origin", self.url)
            if token:
                request_headers.setdefault("X-Local-Token", self.token)
            request_headers.setdefault("Content-Type", content_type)
        request = Request(self.url + path, data=data, headers=request_headers,
                          method=method)
        try:
            with urlopen(request, timeout=30) as response:
                return response.status, response.headers, response.read()
        except HTTPError as response:
            return response.code, response.headers, response.read()

    def import_workbook(self, rows, headers=None, **kwargs):
        body = workbook_bytes(rows, headers=headers) if headers is not None else workbook_bytes(rows)
        status, _, raw = self.call("/api/sites/import", "POST",
                                   body, **kwargs)
        return status, json.loads(raw) if raw else {}

    def get_template(self):
        status, headers, raw = self.call("/api/sites/import-template")
        self.assertEqual(status, 200, raw)
        return headers, raw

    def table_rows(self, table):
        with closing(sqlite3.connect(self.store.db_path)) as connection:
            return connection.execute(f"SELECT * FROM {table} ORDER BY rowid").fetchall()

    def test_template_download_needs_no_token_and_is_openpyxl_valid(self):
        headers, raw = self.get_template()
        self.assertEqual(headers["Content-Type"], XLSX_TYPE)
        self.assertEqual(headers["Cache-Control"], "no-store")
        disposition = headers["Content-Disposition"]
        self.assertTrue(disposition.startswith("attachment; filename*=UTF-8''"))
        encoded = disposition.split("filename*=UTF-8''", 1)[1].split(";", 1)[0]
        self.assertEqual(unquote(encoded), "站点导入模板.xlsx")
        self.assertTrue(raw.startswith(b"PK"))

        workbook = load_workbook(io.BytesIO(raw))
        self.assertEqual(workbook.sheetnames[0], "Sheet1")
        self.assertIn("填写说明", workbook.sheetnames)
        sheet = workbook["Sheet1"]
        self.assertEqual([sheet.cell(1, column).value for column in range(1, 9)],
                         NEW_HEADERS)
        self.assertTrue(sheet.cell(1, 1).font.bold)
        self.assertEqual(sheet.freeze_panes, "A2")
        self.assertGreaterEqual(sheet.column_dimensions["A"].width, 20)
        self.assertTrue(str(sheet.cell(2, 1).value).startswith("示例-"))
        self.assertTrue(any("删除" in str(sheet.cell(2, column).value)
                            for column in range(1, 9)))
        for column in (4, 5, 6, 7):
            self.assertIn(sheet.cell(2, column).value, ("", None))

        guide = workbook["填写说明"]
        text = "".join(str(cell.value or "") for row in guide.iter_rows()
                       for cell in row)
        for phrase in ("必填", "完全一致", "重复", "跳过", "500"):
            self.assertIn(phrase, text)
        for phrase in ("不再默认", "派单日期", "立项日期", "现场实际完工日期",
                       "站点工程名称", "站点编码"):
            self.assertIn(phrase, text)
        workbook.close()

    def test_new_date_columns_blank_type_and_initiation_fallback(self):
        project = self.store.create_project({"name": "新模板项目", "code": "NEW-P"})
        unassigned = self.store.create_project({"name": "未立项", "code": "NONE"})
        rows = [
            ("站点甲", "NEW-1", "新模板项目", "", "2026-11-03", "", "2026-12-01", "备注"),
            ("站点乙", "NEW-2", "未立项", "", "2026-11-04", "", "", ""),
            ("站点丙", "NEW-3", "", "", "2026-11-05", "2026-11-06", "", ""),
        ]
        status, value = self.import_workbook(rows, headers=NEW_HEADERS)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["created_count"], 3)
        by_name = {item["name"]: self.store.get_site(item["id"]) for item in value["created"]}
        first = by_name["站点甲"]
        self.assertEqual(first["type"], "")
        self.assertEqual(first["project_id"], project["id"])
        self.assertEqual(first["dispatch_date"], "2026-11-03")
        self.assertEqual(first["initiation_date"], "2026-11-03")
        self.assertEqual(first["actual_completed_at"], "2026-12-01")
        self.assertEqual(first["notes"], "备注")
        second = by_name["站点乙"]
        self.assertEqual(second["project_id"], unassigned["id"])
        self.assertEqual(second["initiation_date"], "")
        third = by_name["站点丙"]
        self.assertEqual(third["type"], "")
        self.assertEqual(third["dispatch_date"], "2026-11-05")
        self.assertEqual(third["initiation_date"], "2026-11-06")

    def test_duplicate_code_within_project_is_skipped_and_create_site_rejects_it(self):
        project = self.store.create_project({"name": "编码校验项目", "code": "CODE-P"})
        first = self.store.create_site({"name": "编码站点甲", "code": "SAME-CODE",
                                        "project_id": project["id"]})
        with self.assertRaises(ConflictError) as captured:
            self.store.create_site({"name": "编码站点乙", "code": "same-code",
                                    "project_id": project["id"]})
        self.assertEqual(str(captured.exception), "该项目下站点编码已存在，请核对后重试")
        status, value = self.import_workbook([
            ("编码站点丙", "same-code", "编码校验项目", "", "", "", "", ""),
            ("编码站点丁", "SAME-CODE", "", "", "", "", "", ""),
        ], headers=NEW_HEADERS)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["created_count"], 1)
        self.assertEqual(value["skipped_count"], 1)
        self.assertEqual(value["skipped"][0]["reason"], "该项目下站点编码已存在，请核对后重试")
        self.assertEqual(self.store.get_site(first["id"])["name"], "编码站点甲")

    def test_untouched_or_header_only_template_has_no_data_rows(self):
        _, template = self.get_template()
        status, _, raw = self.call("/api/sites/import", "POST", template)
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(raw)["error"], NO_ROWS)
        status, _, raw = self.call("/api/sites/import", "POST",
                                   workbook_bytes([]))
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(raw)["error"], NO_ROWS)
        self.assertEqual(self.store.bootstrap()["sites"], [])

    def test_three_valid_rows_create_sites_with_projects_and_ten_nodes(self):
        project_a = self.store.create_project({"name": "接入网工程 A", "code": "P-A"})
        project_b = self.store.create_project({"name": "传输工程 B", "code": "P-B"})
        rows = [
            ("站点甲", "J-001", "接入网工程 A", "基站", "备注甲"),
            (" 站点乙 ", "J-002", " 接入网工程  a ", "室分", "备注乙"),
            ("站点丙", "", "", "线路", ""),
        ]
        status, value = self.import_workbook(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["created_count"], 3)
        self.assertEqual(value["skipped_count"], 0)
        self.assertEqual(value["skipped"], [])
        self.assertEqual(value["total"], 3)
        self.assertEqual(len(value["created"]), 3)
        for entry in value["created"]:
            self.assertEqual(set(entry), {"id", "name"})
        self.assertEqual([entry["name"] for entry in value["created"]],
                         ["站点甲", "站点乙", "站点丙"])

        expected = {"站点甲": (project_a["id"], "J-001", "基站", "备注甲"),
                    "站点乙": (project_a["id"], "J-002", "室分", "备注乙"),
                    "站点丙": (None, "", "线路", "")}
        for entry in value["created"]:
            site = self.store.get_site(entry["id"])
            self.assertEqual(site["name"], entry["name"])
            self.assertEqual(set(site["nodes"]), set(NODE_IDS))
            self.assertEqual(len(site["nodes"]), 10)
            for node in site["nodes"].values():
                self.assertEqual(node, {"status": "not_started", "date": "",
                                        "due_date": "", "note": ""})
            project_id, code, site_type, notes = expected[site["name"]]
            self.assertEqual(site["project_id"], project_id)
            self.assertEqual(site["code"], code)
            self.assertEqual(site["type"], site_type)
            self.assertEqual(site["notes"], notes)
            self.assertEqual(site["source_labels"], ["手工新增"])
            self.assertEqual(site["issues"], [])
            self.assertEqual(site["actual_completed_at"], "")
        self.assertNotEqual(project_a["id"], project_b["id"])

    def test_existing_name_is_skipped_regardless_of_code(self):
        original = self.store.create_site({"name": "重复站点", "code": "DUP-01"})
        rows = [
            ("重复站点", "DUP-01", "", "基站", ""),
            ("重复站点", "dup-01", "", "基站", ""),
            ("重复站点", "DUP-02", "", "基站", ""),
        ]
        status, value = self.import_workbook(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["created_count"], 0)
        self.assertEqual(value["skipped_count"], 3)
        self.assertEqual(value["total"], 3)
        self.assertEqual([item["row"] for item in value["skipped"]], [2, 3, 4])
        for item in value["skipped"]:
            self.assertEqual(item["reason"], DUPLICATE_REASON)
            self.assertEqual(item["name"], "重复站点")
        self.assertEqual(len(self.store.bootstrap()["sites"]), 1)
        self.assertEqual(self.store.get_site(original["id"]), original)

    def test_duplicate_rows_inside_one_batch_are_skipped(self):
        rows = [("批内重复", "B-1", "", "", ""),
                (" 批内重复 ", "b-1", "", "", "")]
        status, value = self.import_workbook(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["created_count"], 1)
        self.assertEqual(value["skipped_count"], 1)
        self.assertEqual(value["total"], 2)
        self.assertEqual(value["skipped"][0]["row"], 3)
        self.assertEqual(value["skipped"][0]["reason"], DUPLICATE_REASON)

    def test_unknown_project_fails_only_that_row(self):
        project = self.store.create_project({"name": "有效项目", "code": "P-1"})
        rows = [
            ("第一站", "F-1", "有效项目", "", ""),
            ("第二站", "F-2", "不存在的项目", "", ""),
            ("第三站", "F-3", " 有效项目 ", "", ""),
        ]
        status, value = self.import_workbook(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["created_count"], 2)
        self.assertEqual(value["skipped_count"], 1)
        self.assertEqual(value["total"], 3)
        skipped = value["skipped"][0]
        self.assertEqual(skipped["row"], 3)
        self.assertEqual(skipped["name"], "第二站")
        self.assertIn("项目名称不存在", skipped["reason"])
        names = [entry["name"] for entry in value["created"]]
        self.assertEqual(names, ["第一站", "第三站"])
        for entry in value["created"]:
            self.assertEqual(self.store.get_site(entry["id"])["project_id"],
                             project["id"])

    def test_blank_rows_are_ignored(self):
        rows = [
            (None, None, None, None, None),
            ("   ", "", "", "", ""),
            ("空行之后", "E-1", "", "", ""),
            ("", "", "", "", ""),
        ]
        status, value = self.import_workbook(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["created_count"], 1)
        self.assertEqual(value["skipped_count"], 0)
        self.assertEqual(value["total"], 1)
        self.assertEqual(value["created"][0]["name"], "空行之后")

    def test_field_limits_reject_rows_individually(self):
        rows = [
            ("", "", "", "", "有备注所以不算空行"),
            ("名" * 501, "", "", "", ""),
            ("编码超长", "C" * 201, "", "", ""),
            ("类型超长", "", "", "T" * 101, ""),
            ("备注超长", "", "", "", "N" * 2001),
            ("合法站点", "L-1", "", "", ""),
        ]
        status, value = self.import_workbook(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["created_count"], 1)
        self.assertEqual(value["skipped_count"], 5)
        self.assertEqual(value["total"], 6)
        self.assertEqual([item["row"] for item in value["skipped"]],
                         [2, 3, 4, 5, 6])
        reasons = [item["reason"] for item in value["skipped"]]
        self.assertIn("必填", reasons[0])
        self.assertIn("500", reasons[1])
        self.assertIn("200", reasons[2])
        self.assertIn("100", reasons[3])
        self.assertIn("2000", reasons[4])

    def test_more_than_500_rows_is_rejected_before_writing(self):
        rows = [(f"超量站点-{index:03d}", f"OVER-{index:03d}", "", "", "")
                for index in range(501)]
        status, value = self.import_workbook(rows)
        self.assertEqual(status, 400, value)
        self.assertEqual(value["error"], TOO_MANY)
        self.assertEqual(self.store.bootstrap()["sites"], [])

        rows = [(f"边界站点-{index:03d}", f"MAX-{index:03d}", "", "", "")
                for index in range(500)]
        status, value = self.import_workbook(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["created_count"], 500)
        self.assertEqual(value["total"], 500)
        self.assertEqual(len(self.store.bootstrap()["sites"]), 500)

    def test_bad_file_and_empty_body_return_400(self):
        for body in (b"this is not an xlsx workbook", b""):
            status, _, raw = self.call("/api/sites/import", "POST", body)
            self.assertEqual(status, 400, raw)
            self.assertEqual(json.loads(raw)["error"], UNREADABLE)
        self.assertEqual(self.store.bootstrap()["sites"], [])

    def test_octet_stream_content_type_is_accepted(self):
        status, _, raw = self.call(
            "/api/sites/import", "POST",
            workbook_bytes([("八位流站点", "O-1", "", "", "")]),
            content_type="application/octet-stream; charset=binary")
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw)["created_count"], 1)

    def test_other_content_type_is_rejected(self):
        status, _, raw = self.call("/api/sites/import", "POST",
                                   workbook_bytes([]), content_type="text/plain")
        self.assertEqual(status, 415, raw)
        self.assertIn("Excel", json.loads(raw)["error"])

    def test_missing_token_is_401_and_wrong_token_is_403(self):
        body = workbook_bytes([("未授权站点", "T-1", "", "", "")])
        status, _, raw = self.call("/api/sites/import", "POST", body, token=False)
        self.assertEqual(status, 401, raw)
        self.assertIn("未授权", json.loads(raw)["error"])
        status, _, raw = self.call("/api/sites/import", "POST", body, token=False,
                                   headers={"X-Local-Token": "wrong"})
        self.assertEqual(status, 403, raw)
        self.assertIn("本地页面连接已更新", json.loads(raw)["error"])
        status, _, raw = self.call("/api/sites/import", "POST", body,
                                   headers={"Origin": "https://example.invalid"})
        self.assertEqual(status, 403, raw)
        self.assertEqual(self.store.bootstrap()["sites"], [])

    def test_oversized_upload_returns_413(self):
        status, _, raw = self.call("/api/sites/import", "POST",
                                   b"0" * (MAX_IMPORT_BYTES + 1))
        self.assertEqual(status, 413, raw)
        self.assertEqual(json.loads(raw)["error"], "导入文件不能超过 5MB。")
        self.assertEqual(self.store.bootstrap()["sites"], [])

    def test_import_changes_only_sites_and_nodes_tables(self):
        self.store.create_project({"name": "存量项目", "code": "OLD"})
        existing = self.store.create_site({"name": "存量站点", "code": "OLD-1"})
        self.store.add_attachment(existing["id"], "acceptance", "存量资料.txt", b"old")
        before_meta = {row[0]: row[1] for row in self.table_rows("meta")
                       if row[0] != "updated_at"}
        before = {table: self.table_rows(table)
                  for table in ("projects", "source_records", "attachments",
                                "material_specs")}
        before_state = self.store.bootstrap()

        rows = [(f"新增站点-{index}", f"NEW-{index}", "存量项目", "基站", "")
                for index in range(3)]
        status, value = self.import_workbook(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["created_count"], 3)

        after_state = self.store.bootstrap()
        self.assertEqual(len(after_state["sites"]), len(before_state["sites"]) + 3)
        for table, rows_before in before.items():
            self.assertEqual(self.table_rows(table), rows_before, table)
        after_meta = {row[0]: row[1] for row in self.table_rows("meta")
                      if row[0] != "updated_at"}
        self.assertEqual(after_meta, before_meta)
        with closing(sqlite3.connect(self.store.db_path)) as connection:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM nodes").fetchone()[0],
                             (len(before_state["sites"]) + 3) * len(NODE_IDS))


class ImportStorageTests(unittest.TestCase):
    def setUp(self):
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=ARTIFACTS, prefix="import-store-")
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / "data")

    def test_resolve_project_by_name_normalizes_and_reports_duplicates(self):
        project = self.store.create_project({"name": "Project  Alpha", "code": "P-A"})
        self.assertEqual(self.store.resolve_project_by_name("  project alpha "),
                         project)
        self.assertIsNone(self.store.resolve_project_by_name("不存在项目"))
        self.assertIsNone(self.store.resolve_project_by_name("   "))
        self.store.create_project({"name": "project alpha", "code": "P-B"})
        with self.assertRaises(ConflictError) as captured:
            self.store.resolve_project_by_name("Project Alpha")
        self.assertEqual(str(captured.exception), "项目名称重复，无法唯一确定")

    def test_import_sites_returns_created_skipped_and_total(self):
        project = self.store.create_project({"name": "项目甲", "code": "P-1"})
        self.store.create_site({"name": "已存在站点", "code": "OLD-1"})
        rows = [
            {"name": "站点一", "code": "S-1", "project_name": " 项目甲 ",
             "type": "基站", "notes": "备注"},
            {"name": "站点二", "code": "S-2", "project_name": "", "type": "",
             "notes": ""},
            {"name": "   ", "code": "S-3", "project_name": "", "type": "", "notes": ""},
            {"name": "站点一", "code": "s-1", "project_name": "", "type": "",
             "notes": ""},
            {"name": "已存在站点", "code": "old-1", "project_name": "", "type": "",
             "notes": ""},
        ]
        result = self.store.import_sites(rows)
        self.assertEqual(result["total"], 5)
        self.assertEqual([site["name"] for site in result["created"]],
                         ["站点一", "站点二"])
        self.assertEqual(len(result["created"][0]["nodes"]), 10)
        self.assertEqual(result["created"][0]["project_id"], project["id"])
        self.assertEqual(result["skipped"],
                         [{"row": 3, "name": "", "reason": "站点工程名称必填"},
                          {"row": 4, "name": "站点一", "reason": DUPLICATE_REASON},
                          {"row": 5, "name": "已存在站点", "reason": DUPLICATE_REASON}])
        self.assertEqual(len(self.store.bootstrap()["sites"]), 3)


if __name__ == "__main__":
    unittest.main()
