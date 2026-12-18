"""Installation backfill dry-run/apply regression."""
import importlib.util
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from storage import Store

SPEC = importlib.util.spec_from_file_location(
    "backfill_installation_dates", ROOT / "tools" / "backfill_installation_dates.py")
BACKFILL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BACKFILL)


class InstallationBackfillTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="installation-backfill-", dir=ROOT / "tests", ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.data = Path(self.temp.name) / "data"
        self.store = Store(self.data)

    def site(self, name, *, start="", completion="not_started", actual="", installation=""):
        site = self.store.create_site({"name": name})
        nodes = {
            "start": {"status": "done" if start else "not_started", "date": start},
            "completion": {"status": completion},
            "installation": {"status": "done" if installation else "not_started", "date": installation},
        }
        payload = {"nodes": nodes}
        if actual:
            payload["actual_completed_at"] = actual
        return self.store.update_site(site["id"], payload)

    def collect(self):
        with sqlite3.connect(self.store.db_path) as connection:
            connection.row_factory = sqlite3.Row
            return BACKFILL.collect(connection)

    def test_collect_uses_completion_or_actual_and_skips_existing_and_missing_start(self):
        completion = self.site("完工节点", start="2026-01-01", completion="done")
        actual = self.site("现场完工", start="2026-02-02", actual="2026-02-03")
        not_done = self.site("未完工", start="2026-03-03")
        missing_start = self.site("缺开工", completion="done")
        already = self.site("已有安装", start="2026-04-04", completion="done", installation="2026-04-05")
        rows = {row[0]: row for row in self.collect()}
        self.assertEqual(rows[completion["id"]][3], "2026-01-02")
        self.assertEqual(rows[actual["id"]][3], "2026-02-03")
        self.assertNotIn(not_done["id"], rows)
        self.assertNotIn(missing_start["id"], rows)
        self.assertNotIn(already["id"], rows)

    def test_apply_writes_done_date_and_backs_up(self):
        target = self.site("待回填", start="2026-05-05", completion="done")
        untouched = self.site("未完工", start="2026-06-06")
        argv = sys.argv
        try:
            sys.argv = ["backfill_installation_dates.py", "--data-dir", str(self.data), "--apply"]
            BACKFILL.main()
        finally:
            sys.argv = argv
        saved = self.store.get_site(target["id"])["nodes"]["installation"]
        self.assertEqual(saved["status"], "done")
        self.assertEqual(saved["date"], "2026-05-06")
        self.assertEqual(saved["due_date"], "")
        self.assertNotEqual(self.store.get_site(untouched["id"])["nodes"]["installation"]["status"], "done")
        backups = list((self.data / "backups").glob("*/flow.sqlite3"))
        self.assertEqual(len(backups), 1)


if __name__ == "__main__":
    unittest.main()
