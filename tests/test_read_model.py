"""Read-model contract: shell + cursor-paginated ledger query.

The legacy bootstrap path stays untouched; these tests compare only the new
additive reads. All fixtures live under tests/ and are removed on teardown.
"""
import json
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from storage import Store, ValidationError
from app import LocalServer


class ReadModelTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="read-model-", dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / "data")
        self.project = self.store.create_project({"name": "读模型测试项目", "code": "RM-1"})

    def create(self, name, **fields):
        fields.setdefault("code", name.replace(" ", "-"))
        fields.setdefault("type", "基站")
        site = self.store.create_site({"name": name, **fields})
        return site

    def set_nodes(self, site_id, **nodes):
        self.store.update_site(site_id, {"nodes": nodes})
        return self.store.get_site(site_id)

    def ids(self, payload):
        result = self.store.query_sites(payload)
        return [row["id"] for row in result["rows"]], result

    def test_shell_is_small_and_counts_global_gaps(self):
        a = self.create("甲站", project_id=self.project["id"], dispatch_date="2026-01-02",
                        actual_completed_at="2026-02-03", code="A-1")
        b = self.create("乙站", code="B-1")
        shell = self.store.shell()
        self.assertNotIn("sites", shell)
        self.assertEqual(len(shell["nodes"]), 10)
        self.assertEqual(shell["counts"]["sites"], 2)
        self.assertEqual(shell["counts"]["unassigned"], 1)
        self.assertEqual(shell["counts"]["completion"]["dispatch"], 1)
        self.assertEqual(shell["counts"]["completion"]["actual"], 1)
        self.assertEqual(shell["counts"]["completion"]["project"], 1)
        self.assertFalse(shell["counts"]["completion"]["code"])
        self.assertLess(len(json.dumps(shell, ensure_ascii=False).encode()), 20000)

    def test_query_rows_are_compact_and_paginate_without_gaps(self):
        created = [self.create(f"分页站{i}", code=f"P-{i}") for i in range(7)]
        seen = []
        cursor = ""
        pages = 0
        while True:
            payload = {"limit": 2}
            if cursor:
                payload["cursor"] = cursor
            result = self.store.query_sites(payload)
            self.assertLessEqual(len(result["rows"]), 2)
            self.assertEqual(result["total"], 7)
            for row in result["rows"]:
                self.assertNotIn("source_records", row)
                self.assertNotIn("attachments", row)
                self.assertNotIn("material_usages", row)
                self.assertEqual(set(row["nodes"]), set(self.store.bootstrap()["nodes"][i]["id"] for i in range(10)))
            seen.extend(row["id"] for row in result["rows"])
            cursor = result["next_cursor"]
            pages += 1
            if not cursor:
                break
        self.assertEqual(len(seen), 7)
        self.assertEqual(len(set(seen)), 7)
        self.assertEqual(seen, [site["id"] for site in created])
        self.assertGreater(pages, 1)

    def test_query_filters_match_ledger_semantics(self):
        a = self.create("滨州甲站", project_id=self.project["id"], type="迁改",
                        dispatch_date="2026-01-01", actual_completed_at="2026-02-01",
                        problem_status="problem", construction_company="华光浩阳")
        b = self.create("滨州乙站", type="基站", problem_status="normal")
        c = self.create("其他丙站", project_id=self.project["id"], type="")
        self.set_nodes(a["id"], safety={"status": "done"})
        self.set_nodes(b["id"], safety={"status": "not_started"})

        ids, result = self.ids({"keyword": "滨州"})
        self.assertEqual(set(ids), {a["id"], b["id"]})
        self.assertEqual(result["total"], 2)
        ids, _ = self.ids({"types": ["迁改"]})
        self.assertEqual(ids, [a["id"]])
        ids, _ = self.ids({"types": [""]})
        self.assertEqual(ids, [c["id"]])
        ids, _ = self.ids({"project_ids": ["unassigned"]})
        self.assertEqual(ids, [b["id"]])
        ids, _ = self.ids({"problem_status": "problem"})
        self.assertEqual(ids, [a["id"]])
        ids, _ = self.ids({"completion": "dispatch"})
        self.assertEqual(set(ids), {b["id"], c["id"]})
        ids, _ = self.ids({"completion": "project"})
        self.assertEqual(ids, [b["id"]])
        ids, _ = self.ids({"actual_mode": "empty"})
        self.assertEqual(set(ids), {b["id"], c["id"]})
        ids, _ = self.ids({"actual_mode": "on", "actual_date": "2026-02-01"})
        self.assertEqual(ids, [a["id"]])
        ids, _ = self.ids({"node_id": "safety", "status": "done"})
        self.assertEqual(ids, [a["id"]])
        ids, _ = self.ids({"node_id": "safety", "status": "pending"})
        self.assertEqual(set(ids), {b["id"], c["id"]})
        ids, _ = self.ids({"companies": ["华光浩阳"]})
        self.assertEqual(ids, [a["id"]])
        ids, _ = self.ids({"companies": [""]})
        self.assertEqual(set(ids), {b["id"], c["id"]})

    def test_query_node_date_range_and_counts(self):
        a = self.create("节点日期甲", project_id=self.project["id"])
        b = self.create("节点日期乙")
        c = self.create("节点日期丙")
        self.set_nodes(a["id"],
                       safety={"status": "done", "date": "2026-05-02"},
                       start={"status": "not_started", "date": "2026-06-01"})
        self.set_nodes(b["id"],
                       safety={"status": "not_started", "date": "2026-05-20"},
                       start={"status": "done", "date": "2026-05-30"})
        self.set_nodes(c["id"], safety={"status": "done", "date": "2026-04-01"})

        ids, result = self.ids({"node_date_from": "2026-05-01", "node_date_to": "2026-05-31"})
        self.assertEqual(set(ids), {a["id"], b["id"]})
        self.assertEqual(result["total"], 2)
        self.assertEqual(result["node_date_counts"]["safety"], 2)
        self.assertEqual(result["node_date_counts"]["start"], 1)
        self.assertEqual(result["node_date_counts"]["completion"], 0)

        ids, result = self.ids({"node_id": "safety", "node_date_from": "2026-05-01", "node_date_to": "2026-05-31"})
        self.assertEqual(set(ids), {a["id"], b["id"]})
        self.assertEqual(result["node_status_counts"]["all"], 2)
        self.assertEqual(result["node_status_counts"]["done"], 1)
        self.assertEqual(result["node_status_counts"]["pending"], 1)

        ids, _ = self.ids({"node_id": "safety", "status": "pending",
                           "node_date_from": "2026-05-01", "node_date_to": "2026-05-31"})
        self.assertEqual(ids, [b["id"]])
        ids, _ = self.ids({"status": "pending", "node_date_from": "2026-05-01", "node_date_to": "2026-05-31"})
        self.assertEqual(ids, [b["id"]])

        _, result = self.ids({"node_id": "safety"})
        self.assertEqual(result["node_status_counts"]["all"], 3)
        self.assertEqual(result["node_status_counts"]["done"], 2)
        self.assertEqual(result["node_status_counts"]["pending"], 1)

        with self.assertRaises(ValidationError):
            self.store.query_sites({"node_date_from": "not-a-date"})
        with self.assertRaises(ValidationError):
            self.store.query_sites({"node_date_to": 123})

    def test_query_sort_and_cursor_validation(self):
        a = self.create("B 站", code="B")
        b = self.create("A 站", code="A")
        c = self.create("C 站", code="C")
        ids, _ = self.ids({"sort": "name", "dir": "asc"})
        self.assertEqual(ids, [b["id"], a["id"], c["id"]])
        ids, _ = self.ids({"sort": "name", "dir": "desc"})
        self.assertEqual(ids, [c["id"], a["id"], b["id"]])
        first = self.store.query_sites({"sort": "name", "limit": 1})
        with self.assertRaises(ValidationError):
            self.store.query_sites({"sort": "updated", "cursor": first["next_cursor"]})
        with self.assertRaises(ValidationError):
            self.store.query_sites({"limit": 0})
        with self.assertRaises(ValidationError):
            self.store.query_sites({"sort": "nodedate"})
        first_page = self.store.query_sites({"limit": 2, "offset": 0})
        second_page = self.store.query_sites({"limit": 2, "offset": 2})
        self.assertEqual(len(first_page["rows"]), 2)
        self.assertEqual(len(second_page["rows"]), 1)
        self.assertFalse({row["id"] for row in first_page["rows"]} & {row["id"] for row in second_page["rows"]})
        self.assertEqual(second_page["total"], 3)
        with self.assertRaises(ValidationError):
            self.store.query_sites({"limit": 2, "cursor": first_page["next_cursor"], "offset": 2})
        with self.assertRaises(ValidationError):
            self.store.query_sites({"offset": -1})
        with self.assertRaises(ValidationError):
            self.store.query_sites({"node_id": "bogus"})

    def test_query_supports_default_and_updated_cursors(self):
        for i in range(5):
            self.create(f"游标站{i}", code=f"C-{i}")
        for sort in ("default", "updated"):
            ids = []
            cursor = ""
            while True:
                payload = {"sort": sort, "dir": "desc" if sort == "updated" else "asc", "limit": 2}
                if cursor:
                    payload["cursor"] = cursor
                result = self.store.query_sites(payload)
                ids.extend(row["id"] for row in result["rows"])
                cursor = result["next_cursor"]
                if not cursor:
                    break
            self.assertEqual(len(ids), 5)
            self.assertEqual(len(set(ids)), 5)


class ReadModelApiTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="read-api-", dir=ROOT / "tests")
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

    def call(self, path, method="GET", payload=None, token=None):
        headers = {}
        data = None
        if token is not None:
            headers["X-Local-Token"] = token
        if method != "GET":
            headers.update({"Content-Type": "application/json", "Origin": self.url,
                            "X-Local-Token": token or self.token})
            data = json.dumps(payload or {}).encode()
        request = Request(self.url + path, data=data, headers=headers, method=method)
        try:
            with urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read())
        except HTTPError as response:
            return response.code, json.loads(response.read())

    def test_shell_and_query_require_valid_token(self):
        status, shell = self.call("/api/shell")
        self.assertEqual(status, 200)
        self.assertEqual(shell["token"], self.token)
        self.assertNotIn("sites", shell)
        status, value = self.call("/api/sites/query", "POST", {"limit": 20})
        self.assertEqual(status, 200)
        self.assertIn("rows", value)
        status, value = self.call("/api/sites/query", "POST", {"limit": 20}, token="bad")
        self.assertEqual(status, 403)
        self.assertIn("error", value)

    def test_site_query_get_supports_node_date_filters_and_counts(self):
        site = self.store.create_site({"name": "接口节点日期站", "code": "API-ND-1"})
        self.store.update_site(site["id"], {"nodes": {
            "safety": {"status": "done", "date": "2026-05-03"},
            "start": {"status": "not_started", "date": "2026-05-10"},
        }})
        status, value = self.call(
            "/api/sites/query?node_date_from=2026-05-01&node_date_to=2026-05-31&limit=20",
            token=self.token)
        self.assertEqual(status, 200)
        self.assertEqual(value["total"], 1)
        self.assertEqual(value["node_date_counts"]["safety"], 1)
        self.assertEqual(value["node_date_counts"]["start"], 1)
        status, value = self.call("/api/sites/query", "POST", {
            "node_id": "safety",
            "node_date_from": "2026-05-01",
            "node_date_to": "2026-05-31",
        })
        self.assertEqual(status, 200)
        self.assertEqual(value["total"], 1)
        self.assertEqual(value["node_status_counts"]["all"], 1)
        self.assertEqual(value["node_status_counts"]["done"], 1)


if __name__ == "__main__":
    unittest.main()
