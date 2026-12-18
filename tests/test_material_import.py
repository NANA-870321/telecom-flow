"""Batch material-document import: generated Excel template and xlsx import API.

Run with: python -m unittest discover -s tests -p test_material_import.py -v

Every server/store instance below uses a test-owned temporary directory under
test-artifacts/material-import; the live 8766/8767 databases are never touched.
"""
from __future__ import annotations

import io
import json
import sys
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from openpyxl import Workbook, load_workbook

ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT / "test-artifacts" / "material-import"
sys.path.insert(0, str(ROOT))

from app import LocalServer  # noqa: E402
from storage import Store  # noqa: E402

HEADERS = [
    "申领单号*",
    "领料人",
    "渠道（纸质/PMS，留空=纸质）",
    "记账方式（实际领用/冲销，留空=实际领用）",
    "单据日期（YYYY-MM-DD，可空）",
    "项目名称（可空；PMS 必填）",
    "物料名称*",
    "规格",
    "单位",
    "数量",
    "实领数量（可空）",
    "分配站点名称或编码（可空；台账内站点，按编码精确匹配优先，其次按名称；重名/找不到报该行错误）",
    "台账外施工站点名称（可空；与12互斥，同一行只能二选一）",
    "施工队/接收人（台账外时可用）",
    "台账外项目名称",
    "台账外站点编码",
    "分配数量（可空；填12或13时必填正数）",
    "备注（行级备注，合并到单据 notes 换行保留）",
    "领回实物日期（YYYY-MM-DD，可空）",
    "单据状态（可空=待核对；草稿/已申领/已领用/已作废/待核对/调拨）",
    "调拨来源（可空；调拨单可填）",
]
XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
UNREADABLE = "无法读取 Excel 文件"
NO_ROWS = "没有可导入的数据行"


def make_row(number="", person="", channel="", mode="", doc_date="", project="",
             name="", spec="", unit="", quantity="", actual="", site="",
             external_name="", team="", external_project="", external_code="",
             allocation="", note=""):
    """One 18-column template data row, positionally ordered."""
    return (number, person, channel, mode, doc_date, project, name, spec, unit,
            quantity, actual, site, external_name, team, external_project,
            external_code, allocation, note)


def workbook_bytes(rows, headers=HEADERS):
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Sheet1"
    if headers is not None:
        sheet.append(list(headers))
    for row in rows:
        sheet.append(list(row))
    stream = io.BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


class MaterialImportApiTests(unittest.TestCase):
    def setUp(self):
        ARTIFACTS.mkdir(parents=True, exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=ARTIFACTS,
                                                 prefix="material-import-")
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
            with urlopen(request, timeout=60) as response:
                return response.status, response.headers, response.read()
        except HTTPError as response:
            return response.code, response.headers, response.read()

    def import_body(self, body, **kwargs):
        status, _, raw = self.call("/api/materials/import", "POST", body, **kwargs)
        return status, json.loads(raw) if raw else {}

    def import_rows(self, rows, **kwargs):
        return self.import_body(workbook_bytes(rows), **kwargs)

    def get_template(self):
        status, headers, raw = self.call("/api/materials/import-template")
        self.assertEqual(status, 200, raw)
        return headers, raw

    def documents(self):
        return self.store.materials_bootstrap()["documents"]

    def test_template_headers_example_and_guide_sheet(self):
        headers, raw = self.get_template()
        self.assertEqual(headers["Content-Type"], XLSX_TYPE)
        self.assertEqual(headers["Cache-Control"], "no-store")
        disposition = headers["Content-Disposition"]
        self.assertTrue(disposition.startswith("attachment;"))
        self.assertIn("material-import-template.xlsx", disposition)
        self.assertTrue(raw.startswith(b"PK"))

        workbook = load_workbook(io.BytesIO(raw))
        self.assertEqual(workbook.sheetnames[0], "Sheet1")
        self.assertIn("填写说明", workbook.sheetnames)
        sheet = workbook["Sheet1"]
        self.assertEqual(len(HEADERS), 21)
        self.assertEqual([sheet.cell(1, column).value
                          for column in range(1, 22)], HEADERS)
        self.assertTrue(sheet.cell(1, 1).font.bold)
        self.assertTrue(str(sheet.cell(1, 1).fill.fgColor.rgb).endswith("DDEBF7"))
        self.assertEqual(sheet.freeze_panes, "A2")
        self.assertGreaterEqual(sheet.column_dimensions["A"].width, 18)
        self.assertTrue(str(sheet.cell(2, 1).value).startswith("示例-"))
        self.assertEqual(sheet.cell(2, 7).value, "光缆")
        self.assertEqual(sheet.cell(2, 10).value, 1)

        guide = workbook["填写说明"]
        text = "".join(str(cell.value or "") for row in guide.iter_rows()
                       for cell in row)
        for phrase in ("按单号合并", "一行一个物料", "二选一", "互斥", "YYYY-MM-DD",
                       "待核对", "500 行/200 单", "重复单号", "单据状态", "调拨来源"):
            self.assertIn(phrase, text)
        workbook.close()

    def test_unedited_template_imports_nothing(self):
        _, template = self.get_template()
        status, value = self.import_body(template)
        self.assertEqual(status, 400, value)
        self.assertEqual(value["error"], NO_ROWS)
        self.assertEqual(self.documents(), [])

    def test_three_rows_two_numbers_create_needs_review_documents(self):
        project = self.store.create_project({"name": "接入网工程 A", "code": "P-A"})
        site = self.store.create_site({"name": "站点甲", "code": "S-001"})
        self.store.create_site({"name": "站点乙", "code": "S-002"})
        rows = [
            make_row(number="MD-001", person="李四", channel="纸质", mode="实际领用",
                     doc_date="2026-11-01", project="接入网工程 A",
                     name="光缆", spec="G.652D|GYTS|24芯", unit="公里",
                     quantity="10", actual="9.5", site="S-001", allocation="4",
                     note="甲备注"),
            make_row(number="MD-001", name="光缆接头盒", spec="96 芯", unit="个",
                     quantity="2.5", external_name="台账外站点甲",
                     team="施工一队/王五", external_project="外部项目",
                     external_code="EXT-01", allocation="2", note="乙备注"),
            make_row(number="MD-002", person="赵六", channel="PMS", mode="冲销",
                     doc_date="2026-11-02", project=" 接入网工程  a ",
                     name="跳纤", unit="根", quantity="3", note="丙备注"),
        ]
        status, value = self.import_rows(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["failed"], [])
        self.assertEqual(value["imported_rows"], 3)
        self.assertEqual([entry["number"] for entry in value["created"]],
                         ["MD-001", "MD-002"])
        self.assertEqual([entry["lines"] for entry in value["created"]], [2, 1])
        for entry in value["created"]:
            self.assertEqual(set(entry), {"number", "id", "lines"})

        first = self.store.get_material_document(value["created"][0]["id"])
        self.assertEqual(first["number"], "MD-001")
        self.assertEqual(first["status"], "needs_review")
        self.assertEqual(first["channel"], "paper")
        self.assertEqual(first["mode"], "physical")
        self.assertEqual(first["date"], "2026-11-01")
        self.assertEqual(first["person"], "李四")
        self.assertEqual(first["project_id"], project["id"])
        self.assertEqual(first["notes"], "甲备注\n乙备注")
        self.assertEqual([line["material_name"] for line in first["lines"]],
                         ["光缆", "光缆接头盒"])
        line = first["lines"][0]
        self.assertEqual((line["spec"], line["unit"], line["quantity"],
                          line["actual_quantity"]),
                         ("G.652D|GYTS|24芯", "公里", "10", "9.5"))
        allocation = line["allocations"][0]
        self.assertEqual(allocation["site_id"], site["id"])
        self.assertEqual(allocation["quantity"], "4")
        self.assertEqual(line["allocated_quantity"], "4")
        self.assertEqual(line["unallocated_quantity"], "6")
        external_line = first["lines"][1]
        self.assertEqual(external_line["quantity"], "2.5")
        self.assertIsNone(external_line["actual_quantity"])
        external = external_line["allocations"][0]
        self.assertIsNone(external["site_id"])
        self.assertEqual(external["external_site_name"], "台账外站点甲")
        self.assertEqual(external["external_site_code"], "EXT-01")
        self.assertEqual(external["external_site_team"], "施工一队/王五")
        self.assertEqual(external["external_site_project"], "外部项目")
        self.assertEqual(external["quantity"], "2")

        second = self.store.get_material_document(value["created"][1]["id"])
        self.assertEqual(second["status"], "needs_review")
        self.assertEqual(second["channel"], "pms")
        self.assertEqual(second["mode"], "writeoff")
        self.assertEqual(second["project_id"], project["id"])
        self.assertEqual(second["person"], "赵六")
        self.assertEqual(second["notes"], "丙备注")
        self.assertEqual(second["lines"][0]["material_name"], "跳纤")
        self.assertEqual(second["lines"][0]["allocations"], [])

        sites = self.store.bootstrap()["sites"]
        self.assertEqual(len(sites), 2)
        self.assertEqual(len(self.documents()), 2)
        summary = self.store.materials_bootstrap()["summary"]
        self.assertEqual(summary["needs_review_count"], 2)

    def test_blank_channel_mode_defaults_and_notes_deduplicate(self):
        rows = [
            make_row(number="DEF-1", name="光缆", quantity="1", note="重复备注"),
            make_row(number="DEF-1", name="接头盒", quantity="2", note="重复备注"),
            make_row(number="DEF-1", name="跳纤", quantity="3", note="另一备注"),
        ]
        status, value = self.import_rows(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["imported_rows"], 3)
        document = self.store.get_material_document(value["created"][0]["id"])
        self.assertEqual(document["channel"], "paper")
        self.assertEqual(document["mode"], "physical")
        self.assertEqual(document["status"], "needs_review")
        self.assertEqual(document["notes"], "重复备注\n另一备注")
        self.assertEqual(len(document["lines"]), 3)

    def test_pms_header_values_apply_to_blank_continuation_rows(self):
        project = self.store.create_project({"name": "PMS项目", "code": "P-PMS"})
        rows = [
            make_row(number="PMS-MULTI", person="钱七", channel="PMS", mode="冲销",
                     project="PMS项目", name="光缆", unit="公里", quantity="5"),
            make_row(number="PMS-MULTI", name="接头盒", unit="个", quantity="2"),
        ]
        status, value = self.import_rows(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual(value["failed"], [])
        document = self.store.get_material_document(value["created"][0]["id"])
        self.assertEqual((document["channel"], document["mode"]),
                         ("pms", "writeoff"))
        self.assertEqual(document["project_id"], project["id"])
        self.assertEqual(len(document["lines"]), 2)

    def test_project_name_matching_and_pms_requires_project(self):
        project = self.store.create_project({"name": "项目甲", "code": "P-1"})
        rows = [
            make_row(number="P-OK", project=" 项目甲 ", name="物料一", unit="个",
                     quantity="1"),
            make_row(number="P-UNKNOWN", project="不存在项目", name="物料二",
                     unit="个", quantity="1"),
            make_row(number="P-PMS-NO", channel="PMS", name="物料三", unit="个",
                     quantity="1"),
            make_row(number="P-PMS-BAD", channel="PMS", project="不存在项目",
                     name="物料四", unit="个", quantity="1"),
        ]
        status, value = self.import_rows(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual([entry["number"] for entry in value["created"]],
                         ["P-OK", "P-UNKNOWN"])
        self.assertEqual([item["row"] for item in value["failed"]], [4, 5])
        self.assertEqual([item["number"] for item in value["failed"]],
                         ["P-PMS-NO", "P-PMS-BAD"])
        self.assertIn("PMS", value["failed"][0]["reason"])
        self.assertIn("项目", value["failed"][0]["reason"])
        self.assertIn("项目", value["failed"][1]["reason"])
        documents = {doc["number"]: doc for doc in self.documents()}
        self.assertEqual(documents["P-OK"]["project_id"], project["id"])
        self.assertIsNone(documents["P-UNKNOWN"]["project_id"])
        self.assertEqual(len(documents), 2)

    def test_site_code_priority_and_missing_site(self):
        site_a = self.store.create_site({"name": "站点甲", "code": "C-1"})
        self.store.create_site({"name": "C-1", "code": "OTHER"})
        self.store.create_site({"name": "重名站点", "code": "D-1"})
        rows = [
            make_row(number="S-CODE", name="物料", unit="个", quantity="2",
                     site="C-1", allocation="2"),
            make_row(number="S-NAME", name="物料", unit="个", quantity="2",
                     site="站点甲", allocation="2"),
            make_row(number="S-MISS", name="物料", unit="个", quantity="2",
                     site="不存在站点", allocation="2"),
        ]
        status, value = self.import_rows(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual([entry["number"] for entry in value["created"]],
                         ["S-CODE", "S-NAME"])
        self.assertEqual([item["row"] for item in value["failed"]], [4])
        self.assertIn("找不到站点", value["failed"][0]["reason"])
        for entry in value["created"]:
            document = self.store.get_material_document(entry["id"])
            self.assertEqual(document["lines"][0]["allocations"][0]["site_id"],
                             site_a["id"])

    def test_site_columns_mutually_exclusive_and_allocation_quantity_rules(self):
        self.store.create_site({"name": "站点甲", "code": "R-1"})
        rows = [
            make_row(number="R-BOTH", name="物料", unit="个", quantity="1",
                     site="R-1", external_name="外部站点", allocation="1"),
            make_row(number="R-NOQTY", name="物料", unit="个", quantity="1",
                     site="R-1"),
            make_row(number="R-ZERO", name="物料", unit="个", quantity="1",
                     external_name="外部站点", allocation="0"),
            make_row(number="R-NEG", name="物料", unit="个", quantity="1",
                     external_name="外部站点", allocation="-1"),
            make_row(number="R-TEAM", name="物料", unit="个", quantity="1",
                     team="施工队"),
            make_row(number="R-OK", name="物料", unit="个", quantity="1",
                     site="R-1", allocation="1"),
        ]
        status, value = self.import_rows(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual([entry["number"] for entry in value["created"]], ["R-OK"])
        self.assertEqual([item["row"] for item in value["failed"]],
                         [2, 3, 4, 5, 6])
        reasons = [item["reason"] for item in value["failed"]]
        self.assertIn("二选一", reasons[0])
        self.assertIn("分配数量", reasons[1])
        self.assertIn("正数", reasons[2])
        self.assertIn("正数", reasons[3])
        self.assertIn("台账外施工站点名称", reasons[4])
        self.assertEqual(len(self.documents()), 1)

    def test_duplicate_number_fails_but_other_document_succeeds(self):
        existing = self.store.create_material_document({
            "id": str(uuid.uuid4()), "number": "DUP-001", "channel": "paper",
            "status": "draft"})
        rows = [
            make_row(number="DUP-001", name="物料一", unit="个", quantity="1"),
            make_row(number="NEW-002", name="物料二", unit="个", quantity="2"),
        ]
        status, value = self.import_rows(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual([entry["number"] for entry in value["created"]],
                         ["NEW-002"])
        self.assertEqual(len(value["failed"]), 1)
        self.assertEqual(value["failed"][0]["number"], "DUP-001")
        self.assertEqual(value["failed"][0]["row"], 2)
        self.assertIn("同渠道外部单号已存在", value["failed"][0]["reason"])
        self.assertEqual(value["imported_rows"], 1)
        documents = {doc["number"]: doc for doc in self.documents()}
        self.assertEqual(len(documents), 2)
        self.assertEqual(documents["DUP-001"]["id"], existing["id"])
        self.assertEqual(documents["DUP-001"]["status"], "draft")

    def test_status_received_date_and_transfer_source_columns_are_imported(self):
        row = make_row(number="T-001", person="王五", channel="纸质",
                       mode="", doc_date="2026-11-07", name="光缆", spec="24芯",
                       unit="KM", quantity="2", note="调拨备注") + (
                       "2026-11-08", "调拨", "老站甲")
        status, value = self.import_rows([row])
        self.assertEqual(status, 200, value)
        self.assertEqual(value["failed"], [])
        self.assertEqual([entry["number"] for entry in value["created"]], ["T-001"])
        document = self.store.get_material_document(value["created"][0]["id"])
        self.assertEqual(document["status"], "transfer")
        self.assertEqual(document["received_date"], "2026-11-08")
        self.assertEqual(document["transfer_source"], "老站甲")
        self.assertEqual(document["date"], "2026-11-07")

    def test_blank_number_and_blank_material_name_are_row_errors(self):
        rows = [
            make_row(number="", name="物料零", unit="个", quantity="1"),
            make_row(number="G-1", name="有效物料", unit="个", quantity="1",
                     note="备注"),
            make_row(number="G-1", name="", unit="个", quantity="2"),
            make_row(number="G-2", name="另一物料", unit="个", quantity="1"),
        ]
        status, value = self.import_rows(rows)
        self.assertEqual(status, 200, value)
        self.assertEqual([entry["number"] for entry in value["created"]], ["G-2"])
        self.assertEqual([item["row"] for item in value["failed"]], [2, 4])
        self.assertEqual(value["failed"][0]["number"], "")
        self.assertIn("申领单号必填", value["failed"][0]["reason"])
        self.assertEqual(value["failed"][1]["number"], "G-1")
        self.assertIn("物料名称必填", value["failed"][1]["reason"])
        self.assertEqual([doc["number"] for doc in self.documents()], ["G-2"])
        self.assertEqual(value["imported_rows"], 1)

    def test_empty_bad_file_no_data_and_limits(self):
        for body in (b"", b"this is not an xlsx workbook"):
            status, value = self.import_body(body)
            self.assertEqual(status, 400, value)
            self.assertEqual(value["error"], UNREADABLE)
        status, value = self.import_rows([])
        self.assertEqual(status, 400, value)
        self.assertEqual(value["error"], NO_ROWS)
        status, value = self.import_rows([make_row()])
        self.assertEqual(status, 400, value)
        self.assertEqual(value["error"], NO_ROWS)
        self.assertEqual(self.documents(), [])

        status, value = self.import_rows(
            [make_row(number="OVER-500", name=f"物料{index}", unit="个",
                      quantity="1") for index in range(501)])
        self.assertEqual(status, 400, value)
        self.assertIn("500", value["error"])
        self.assertEqual(self.documents(), [])

        status, value = self.import_rows(
            [make_row(number=f"BULK-{index:03d}", name="物料", unit="个",
                      quantity="1") for index in range(201)])
        self.assertEqual(status, 400, value)
        self.assertIn("200", value["error"])
        self.assertEqual(self.documents(), [])

        status, _, raw = self.call("/api/materials/import", "POST",
                                   workbook_bytes([make_row(number="CT-1", name="物料")]),
                                   content_type="text/plain")
        self.assertEqual(status, 415, raw)
        self.assertEqual(self.documents(), [])

    def test_import_requires_token_but_template_is_public(self):
        body = workbook_bytes([make_row(number="SEC-1", name="物料", unit="个",
                                       quantity="1")])
        status, value = self.import_body(body, token=False)
        self.assertEqual(status, 403, value)
        status, value = self.import_body(body, token=False,
                                         headers={"X-Local-Token": "wrong"})
        self.assertEqual(status, 403, value)
        status, value = self.import_body(body,
                                         headers={"Origin": "https://example.invalid"})
        self.assertEqual(status, 403, value)
        self.assertEqual(self.documents(), [])

        headers, raw = self.get_template()
        self.assertEqual(headers["Content-Type"], XLSX_TYPE)
        self.assertTrue(raw.startswith(b"PK"))


if __name__ == "__main__":
    unittest.main()
