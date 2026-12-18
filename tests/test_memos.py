"""Memo record storage tests. Run with unittest discover from repo root."""
import base64
import sys
import tempfile
import unittest
from pathlib import Path

APP_DIR = Path(__file__).resolve().parents[1]
TEST_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(APP_DIR))
from storage import Store, ValidationError

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
)


class MemoTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="memo-test-", dir=TEST_DIR)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")
        self.project = self.store.create_project({"name": "测试项目", "code": "P-001"})
        self.site = self.store.create_site({"name": "测试站点", "project_id": self.project["id"]})

    def tearDown(self):
        self.temp.cleanup()

    def create_memo(self, **overrides):
        payload = {
            "title": "第一条备忘",
            "memo_date": "2026-11-24",
            "site_id": self.site["id"],
            "review_date": "2026-11-27",
            "tags": "重点，现场",
            "blocks": [
                {"type": "text", "text": "现场需要复核光缆。"},
                {"type": "table", "columns": ["名称", "数量"], "rows": [["光缆", "20"], ["接头盒", "2"]]},
            ],
        }
        payload.update(overrides)
        return self.store.create_memo(payload)

    def test_create_update_versions_search_and_link(self):
        memo = self.create_memo()
        self.assertEqual(memo["status"], "pending")
        self.assertEqual(memo["project_id"], self.project["id"])
        self.assertEqual(memo["site_id"], self.site["id"])
        self.assertTrue(memo["preview"].startswith("现场需要"))
        self.assertEqual(self.store.list_memos("all", "接头盒")[0]["id"], memo["id"])
        self.assertEqual(self.store.list_memos("all", "重点")[0]["id"], memo["id"])

        updated = self.store.update_memo(memo["id"], {
            "title": "第一条备忘（修订）",
            "status": "done",
            "blocks": memo["blocks"],
            "tags": "重点",
        })
        self.assertEqual(updated["version"], 2)
        self.assertEqual(len(updated["versions"]), 1)
        self.assertEqual(updated["status"], "done")
        restored = self.store.restore_memo_version(memo["id"], updated["versions"][-1]["id"])
        self.assertEqual(restored["title"], "第一条备忘")
        self.assertEqual(len(restored["blocks"]), 2)

    def test_image_asset_backup_and_restore(self):
        memo = self.create_memo()
        asset = self.store.add_memo_asset(memo["id"], "现场.png", PNG)
        updated = self.store.update_memo(memo["id"], {
            "blocks": memo["blocks"] + [{"type": "image", "asset_id": asset["id"], "caption": "现场照片"}],
        })
        self.assertEqual(updated["assets"][0]["id"], asset["id"])
        meta = self.store.get_memo_asset(asset["id"])
        self.assertEqual(meta["mime"], "image/png")
        self.assertEqual(self.store.list_memos("all", "现场照片")[0]["id"], memo["id"])

        backup = self.store.backup()
        backup_dir = Path(backup["path"])
        self.assertTrue((backup_dir / "memo-assets" / Path(meta["path"]).name).is_file())
        self.assertEqual(self.store.list_backups(5)[0]["memo_asset_count"], 1)
        restored = self.store.restore_backup(backup_dir.name)
        self.assertEqual(restored["memo_assets"], 1)
        restored_memo = self.store.get_memo(memo["id"])
        self.assertEqual(restored_memo["assets"][0]["id"], asset["id"])

    def test_recycle_bin_and_permanent_delete(self):
        memo = self.create_memo()
        self.store.delete_memo(memo["id"])
        self.assertEqual(len(self.store.list_memos("all", trash=True)), 1)
        self.assertEqual(self.store.list_memos("all"), [])
        self.store.restore_memo(memo["id"])
        self.assertEqual(len(self.store.list_memos("all")), 1)
        self.store.delete_memo(memo["id"], permanent=True)
        self.assertEqual(self.store.list_memos("all", trash=True), [])

    def test_invalid_memo_fields_and_links_are_rejected(self):
        normalized = self.store.create_memo({
            "title": "表格规整",
            "blocks": [{"type": "table", "columns": ["A"], "rows": [["x", "y"]]}],
        })
        self.assertEqual(normalized["blocks"][0]["rows"][0], ["x"])
        untitled = self.store.create_memo({"title": "", "blocks": []})
        self.assertEqual(untitled["title"], "未命名备忘")
        with self.assertRaises(ValidationError):
            self.store.create_memo({"title": "异地关联", "project_id": self.project["id"], "site_id": "missing"})
