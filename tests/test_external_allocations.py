"""External construction-site allocations on material documents.

An external site is deliberately NOT a row in the site ledger: it only lives on
the allocation row. Every writable database is a test-owned temporary datadir
under tests/; the production Store and the live ports are never touched.
"""
import csv
import io
import sqlite3
import sys
import tempfile
import unittest
import uuid
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import materials
from storage import Store, ValidationError

EXTERNAL_KEYS = ("external_site_name", "external_site_code", "external_site_team",
                 "external_site_project", "external_site_note")
EXTERNAL_HEADERS = ("外部站点名称", "外部站点编码", "外部站点施工队/接收人",
                    "外部站点项目名称", "外部站点备注")

# The material_* DDL shipped before external-site support. Building this shape
# independently proves the startup migration really upgrades an existing table.
OLD_MATERIAL_DDL = (
    """CREATE TABLE material_documents (
        id TEXT PRIMARY KEY, number TEXT NOT NULL, channel TEXT NOT NULL,
        mode TEXT NOT NULL, status TEXT NOT NULL, date TEXT NOT NULL,
        person TEXT NOT NULL, project_id TEXT REFERENCES projects(id),
        formal_confirmed INTEGER NOT NULL, notes TEXT NOT NULL,
        version INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        source_label TEXT NOT NULL, source_rows TEXT NOT NULL, issues TEXT NOT NULL)""",
    """CREATE UNIQUE INDEX material_number_unique ON material_documents(channel,number)
        WHERE channel<>'unknown' AND number<>'' AND status<>'voided'""",
    """CREATE TABLE material_lines (
        id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES material_documents(id),
        position INTEGER NOT NULL, material_name TEXT NOT NULL, spec TEXT NOT NULL,
        unit TEXT NOT NULL, quantity TEXT, actual_quantity TEXT)""",
    """CREATE TABLE material_allocations (
        id TEXT PRIMARY KEY, line_id TEXT NOT NULL REFERENCES material_lines(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, site_id TEXT REFERENCES sites(id), quantity TEXT)""",
    """CREATE TABLE material_owned_ids (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, owner_id TEXT NOT NULL)""",
    """CREATE TABLE material_links (
        document_id TEXT NOT NULL REFERENCES material_documents(id),
        related_id TEXT NOT NULL REFERENCES material_documents(id),
        PRIMARY KEY(document_id,related_id), CHECK(document_id<related_id))""",
    """CREATE TABLE material_raw_records (
        id TEXT PRIMARY KEY, sheet TEXT NOT NULL, row_number INTEGER NOT NULL,
        cells TEXT NOT NULL, document_ids TEXT NOT NULL)""",
    "CREATE INDEX material_lines_doc_idx ON material_lines(document_id,position)",
    "CREATE INDEX material_allocations_site_idx ON material_allocations(site_id)",
)


def uid():
    return str(uuid.uuid4())


def external(name="外部施工队A", quantity="2", **overrides):
    allocation = {"id": uid(), "site_id": None, "quantity": quantity,
                  **{key: "" for key in EXTERNAL_KEYS}}
    allocation["external_site_name"] = name
    allocation.update(overrides)
    return allocation


def line(quantity="10", allocations=(), name="光缆", spec="24芯", unit="KM"):
    return {"id": uid(), "material_name": name, "spec": spec, "unit": unit,
            "quantity": quantity, "allocations": list(allocations)}


def patch_lines(doc):
    """A PATCH body built from the aggregate response, derived fields removed."""
    lines = []
    for ln in doc["lines"]:
        clean = {key: ln[key] for key in ("id", "material_name", "spec", "unit",
                                          "quantity", "actual_quantity")}
        clean["allocations"] = [{key: allocation[key] for key in
                                 ("id", "site_id", "quantity", *EXTERNAL_KEYS)}
                                for allocation in ln["allocations"]]
        lines.append(clean)
    return lines


class ExternalAllocationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="external-allocations-",
                                                dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")
        self.site = self.store.create_site({"name": "台账站点A"})

    def create(self, **fields):
        return self.store.create_material_document({"id": uid(), **fields})

    def received(self, **fields):
        return self.create(channel="paper", mode="physical", status="received", **fields)

    def assert_allocation(self, allocation, name):
        self.assertIsNone(allocation["site_id"])
        self.assertEqual(allocation["external_site_name"], name)
        self.assertEqual([allocation[key] for key in EXTERNAL_KEYS[1:]], ["", "", "", ""])

    def test_external_round_trip_survives_read_and_patch(self):
        allocation = external(external_site_code="EXT-01",
                              external_site_team="施工二队/张三",
                              external_site_project="挪移工程",
                              external_site_note="整站转交，物料已领用", quantity="4")
        doc = self.received(number="EXT-1", person="经办人",
                            lines=[line("10", [allocation])])
        saved = doc["lines"][0]["allocations"][0]
        self.assertEqual(saved, allocation)
        self.assertIsNone(saved["site_id"])
        self.assertEqual(doc["lines"][0]["unallocated_quantity"], "6")

        # A fresh Store reads the same five fields from SQLite.
        reopened = Store(self.store.data_dir).get_material_document(doc["id"])
        self.assertEqual(reopened, doc)

        # PATCH that only touches the header still rebuilds and preserves rows.
        header_patch = Store(self.store.data_dir).update_material_document(
            doc["id"], {"version": doc["version"], "notes": "头部更新"})
        self.assertEqual(header_patch["lines"][0]["allocations"], [allocation])

        # PATCH of the full line set keeps every external value.
        changed = Store(self.store.data_dir).update_material_document(
            doc["id"], {"version": header_patch["version"],
                        "lines": patch_lines(header_patch)})
        self.assertEqual(changed["lines"][0]["allocations"][0], allocation)

        with closing(sqlite3.connect(self.store.db_path)) as db:
            row = db.execute("SELECT site_id,external_site_name,external_site_code,"
                             "external_site_team,external_site_project,external_site_note "
                             "FROM material_allocations WHERE id=?",
                             (allocation["id"],)).fetchone()
            self.assertEqual(row, (None, "外部施工队A", "EXT-01", "施工二队/张三",
                                   "挪移工程", "整站转交，物料已领用"))
            self.assertEqual(db.execute("SELECT value FROM meta WHERE key='schema_version'")
                             .fetchone()[0], "5")

    def test_external_name_is_the_only_required_external_field(self):
        doc = self.received(lines=[line("3", [external(quantity="3")])])
        allocation = doc["lines"][0]["allocations"][0]
        self.assert_allocation(allocation, "外部施工队A")

        # The frontend sends null for blank optional values; they normalize to "".
        nullable = self.received(lines=[line("1", [external(
            quantity="1", external_site_code=None, external_site_team=None,
            external_site_project=None, external_site_note=None)])])
        self.assertEqual([nullable["lines"][0]["allocations"][0][key]
                          for key in EXTERNAL_KEYS[1:]], ["", "", "", ""])

        # An allocation with neither target stays legal while unassigned, so old
        # draft aggregates with such rows remain loadable and saveable.
        draft = self.create(lines=[line("5", [{"id": uid(), "site_id": None,
                                               "quantity": None}])])
        unassigned = draft["lines"][0]["allocations"][0]
        self.assertIsNone(unassigned["site_id"])
        self.assertEqual([unassigned[key] for key in EXTERNAL_KEYS], [""] * 5)
        saved = self.store.update_material_document(
            draft["id"], {"version": draft["version"],
                          "lines": patch_lines(draft)})
        self.assertEqual(saved["lines"][0]["allocations"][0], unassigned)

        # A completed document still requires a real target and a positive qty.
        for allocation in ({"id": uid(), "site_id": None, "quantity": "1"},
                           {"id": uid(), "site_id": None, "quantity": None,
                            "external_site_name": "外部"},
                           {"id": uid(), "site_id": None, "quantity": "0",
                            "external_site_name": "外部"}):
            with self.subTest(allocation=allocation), self.assertRaises(ValidationError):
                self.received(lines=[line("1", [allocation])])

        # External metadata without the mandatory name is not silently dropped.
        with self.assertRaises(ValidationError) as error:
            self.received(lines=[line("1", [external(name="", external_site_code="X",
                                                     quantity="1")])])
        self.assertIn("名称", str(error.exception))

    def test_site_and_external_name_are_mutually_exclusive(self):
        both = {"id": uid(), "site_id": self.site["id"], "quantity": "1",
                "external_site_name": "外部"}
        for status in ("draft", "received"):
            baseline = {"id": uid(), "site_id": self.site["id"], "quantity": "1"}
            doc = self.create(status=status, channel="paper", mode="physical",
                              lines=[line("2", [baseline])])
            with self.subTest(status=status), self.assertRaises(ValidationError) as error:
                self.store.update_material_document(
                    doc["id"], {"version": doc["version"], "lines": [line("2", [both])]})
            self.assertEqual(str(error.exception),
                             "分配行必须选择台账站点或填写台账外站点名称，二选一")
            self.assertEqual(self.store.get_material_document(doc["id"]), doc)

        # A site allocation may not carry the other external fields either.
        site_with_code = {"id": uid(), "site_id": self.site["id"], "quantity": "1",
                          "external_site_name": "", "external_site_code": "EXT"}
        draft = self.create(lines=[line("1", [{"id": uid(), "site_id": self.site["id"],
                                               "quantity": "1"}])])
        with self.assertRaises(ValidationError) as error:
            self.store.update_material_document(
                draft["id"], {"version": draft["version"],
                              "lines": [line("1", [site_with_code])]})
        self.assertIn("台账外站点", str(error.exception))
        self.assertEqual(self.store.get_material_document(draft["id"]), draft)

    def test_external_text_limits_nul_and_non_string_are_rejected(self):
        base = self.create(lines=[line("1", [external(quantity="1")])])
        overlong = {
            "external_site_name": "名" * 201,
            "external_site_code": "码" * 101,
            "external_site_team": "队" * 201,
            "external_site_project": "项" * 201,
            "external_site_note": "备" * 501,
        }
        for field, value in overlong.items():
            with self.subTest(field=field), self.assertRaises(ValidationError):
                self.store.update_material_document(
                    base["id"], {"version": base["version"],
                                 "lines": [line("1", [external(quantity="1",
                                                                **{field: value})])]})
            self.assertEqual(self.store.get_material_document(base["id"]), base)
        invalid = {"external_site_name": "x\x00y", "external_site_code": 5,
                   "external_site_team": [], "external_site_project": True,
                   "external_site_note": 1.5}
        for field, value in invalid.items():
            with self.subTest(field=field), self.assertRaises(ValidationError):
                self.store.update_material_document(
                    base["id"], {"version": base["version"],
                                 "lines": [line("1", [external(quantity="1",
                                                                **{field: value})])]})

        # Boundary values are accepted and trimmed exactly like other text.
        boundary = external(quantity="1", external_site_name="名" * 200,
                            external_site_code="码" * 100,
                            external_site_team=" 队" + "队" * 199,
                            external_site_project="项" * 200,
                            external_site_note="备" * 500)
        saved = self.store.update_material_document(
            base["id"], {"version": base["version"], "lines": [line("1", [boundary])]})
        stored = saved["lines"][0]["allocations"][0]
        self.assertEqual(len(stored["external_site_name"]), 200)
        self.assertEqual(len(stored["external_site_code"]), 100)
        self.assertEqual(stored["external_site_team"], "队" * 200)
        self.assertEqual(len(stored["external_site_project"]), 200)
        self.assertEqual(len(stored["external_site_note"]), 500)

    def test_external_allocations_do_not_create_or_block_sites(self):
        before = self.store.bootstrap()["sites"]
        doc = self.received(number="EXT-SITE", lines=[line("4", [
            external(name="台账外整站", quantity="4")])])
        after = self.store.bootstrap()["sites"]
        self.assertEqual(after, before)
        self.assertFalse(any(site["name"] == "台账外整站" for site in after))
        self.assertEqual(self.store.material_site_summary(self.site["id"])["summaries"], [])
        self.assertEqual(self.store.materials_bootstrap()["summary"]["unallocated_count"], 0)

        # Same name in the ledger is unrelated: the external row has no site_id,
        # so it neither owns nor blocks that site's deletion.
        same_name_site = self.store.create_site({"name": "台账外整站"})
        deleted = self.store.delete_sites([same_name_site["id"]])
        self.assertEqual(deleted["deleted"], [same_name_site["id"]])
        with self.assertRaises(KeyError):
            self.store.get_site(same_name_site["id"])
        self.assertEqual(self.store.get_material_document(doc["id"])["lines"][0]
                         ["allocations"][0]["external_site_name"], "台账外整站")

        # A genuine ledger allocation still blocks its site (unchanged rule).
        ledger = self.received(lines=[line("1", [{"id": uid(),
                                                  "site_id": self.site["id"],
                                                  "quantity": "1"}])])
        with self.assertRaises(ValueError):
            self.store.delete_sites([self.site["id"]])
        self.assertIsNotNone(self.store.get_site(self.site["id"]))
        self.assertEqual(ledger["lines"][0]["allocations"][0]["site_id"],
                         self.site["id"])

    def test_deleting_document_removes_external_allocations(self):
        allocation = external(quantity="2")
        doc = self.received(lines=[line("2", [allocation])])
        with closing(sqlite3.connect(self.store.db_path)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM material_allocations "
                                        "WHERE id=?", (allocation["id"],)).fetchone()[0], 1)
            owned = db.execute("SELECT kind,owner_id FROM material_owned_ids WHERE id=?",
                               (allocation["id"],)).fetchone()
            self.assertEqual(owned, ("allocation", doc["lines"][0]["id"]))
        self.store.delete_documents([doc["id"]])
        with self.assertRaises(KeyError):
            self.store.get_material_document(doc["id"])
        with closing(sqlite3.connect(self.store.db_path)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM material_allocations "
                                        "WHERE id=?", (allocation["id"],)).fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM material_lines "
                                        "WHERE id=?", (doc["lines"][0]["id"],)).fetchone()[0], 0)
            # The tombstone is retained so the ID cannot be reused elsewhere.
            self.assertEqual(db.execute("SELECT kind,owner_id FROM material_owned_ids "
                                        "WHERE id=?", (allocation["id"],)).fetchone(),
                             ("allocation", doc["lines"][0]["id"]))

    def test_csv_header_and_rows_include_external_columns(self):
        site_allocation = {"id": uid(), "site_id": self.site["id"], "quantity": "1"}
        self.received(number="SITE-ROW", lines=[line("1", [site_allocation])])
        self.received(number="EXT-ROW", lines=[line("4", [
            external(external_site_code="EXT-9", external_site_team="接收人李四",
                     external_site_project="台外项目", external_site_note="整站移交",
                     quantity="4")])])
        text = self.store.export_materials_csv()
        self.assertTrue(text.startswith("\ufeff"))
        rows = list(csv.reader(io.StringIO(text.lstrip("\ufeff"))))
        header, body = rows[0], rows[1:]
        self.assertEqual(len(header), 27)
        start = header.index("站点")
        self.assertEqual(header[start:start + 6],
                         ["站点", *EXTERNAL_HEADERS])
        self.assertEqual(header[start + 6], "分配数量")
        self.assertEqual(len(header), len({name for name in header}))

        site_row = next(row for row in body if row[1] == "SITE-ROW")
        external_row = next(row for row in body if row[1] == "EXT-ROW")
        self.assertEqual(site_row[start], self.site["name"])
        self.assertEqual(site_row[start + 1:start + 6], [""] * 5)
        self.assertEqual(external_row[start], "")
        self.assertEqual(external_row[start + 1:start + 6],
                         ["外部施工队A", "EXT-9", "接收人李四", "台外项目", "整站移交"])
        self.assertEqual(external_row[start + 6], "4")
        self.assertEqual(external_row[start + 7], "4")

    def test_draft_csv_without_allocations_keeps_external_columns_empty(self):
        self.create(number="EMPTY", lines=[line("2")])
        rows = list(csv.DictReader(io.StringIO(
            self.store.export_materials_csv().lstrip("\ufeff"))))
        self.assertEqual(len(rows), 1)
        for header in EXTERNAL_HEADERS:
            self.assertEqual(rows[0][header], "")


class OldSchemaUpgradeTests(unittest.TestCase):
    """A pre-external schema5 database must upgrade in place, idempotently."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="external-upgrade-",
                                                dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def old_database(self):
        with closing(sqlite3.connect(self.root / "flow.sqlite3")) as db, db:
            Store._schema(db)
            db.executemany("INSERT INTO meta VALUES(?,?)", [
                ("schema_version", "5"), ("seed_imported", "true")])
            db.execute("INSERT INTO projects VALUES('old-project','P1','旧项目','',0)")
            db.execute("INSERT INTO sites"
                       " (id,name,code,project_id,type,actual_completed_at,notes,issues,"
                       " source_labels,updated_at,problem_status,resource_entry_name)"
                       " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", (
                "old-site", "旧站点", "OLD", "old-project", "原类型", "2024-01-02",
                "旧备注", "[]", '["旧来源"]', "old-time", None, None))
            for node_id in ("safety", "start", "supervision", "completion",
                            "acceptance", "settlement", "materials", "installation",
                            "resources", "archive"):
                db.execute("INSERT INTO nodes VALUES('old-site',?,'unknown','','','')",
                           (node_id,))
            for statement in OLD_MATERIAL_DDL:
                db.execute(statement)
            db.execute(materials.MATERIAL_SPECS_DDL)
            db.execute("INSERT INTO material_documents VALUES"
                       "('old-doc','OLD-1','paper','physical','received','2024-01-02',"
                       "'旧经办人','old-project',0,'旧物资备注',3,'created','updated',"
                       "'旧来源标签','[]','[]')")
            db.execute("INSERT INTO material_lines VALUES"
                       "('old-line','old-doc',0,'光缆','24芯','KM','3','2')")
            db.execute("INSERT INTO material_allocations VALUES"
                       "('old-allocation','old-line',0,'old-site','2')")
            db.execute("INSERT INTO material_owned_ids VALUES"
                       "('old-line','line','old-doc')")
            db.execute("INSERT INTO material_owned_ids VALUES"
                       "('old-allocation','allocation','old-line')")

    def columns(self):
        with closing(sqlite3.connect(self.root / "flow.sqlite3")) as db:
            return [row[1] for row in db.execute(
                "PRAGMA table_info(material_allocations)")]

    def test_old_ddl_is_upgraded_once_old_rows_read_and_schema_stays_5(self):
        self.old_database()
        self.assertEqual(self.columns(), ["id", "line_id", "position", "site_id",
                                          "quantity"])

        for _attempt in range(3):
            store = Store(self.root)  # no seed dir: never replays CSV imports
            self.assertEqual(self.columns(), ["id", "line_id", "position", "site_id",
                                              "quantity", *EXTERNAL_KEYS])
            self.assertEqual(store.bootstrap()["meta"]["schema_version"], 5)
            document = store.get_material_document("old-doc")
            allocation = document["lines"][0]["allocations"][0]
            self.assertEqual(allocation["id"], "old-allocation")
            self.assertEqual(allocation["site_id"], "old-site")
            self.assertEqual(allocation["quantity"], "2")
            self.assertEqual([allocation[key] for key in EXTERNAL_KEYS], [""] * 5)
            self.assertEqual(document["number"], "OLD-1")
            self.assertEqual(document["notes"], "旧物资备注")
            self.assertEqual(store.material_site_summary("old-site")["summaries"][0]
                             ["physical_quantity"], "2")
            with closing(sqlite3.connect(store.db_path)) as db:
                self.assertEqual(db.execute("SELECT COUNT(*) FROM sites").fetchone()[0], 1)
                self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
                self.assertEqual(db.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND "
                    "name LIKE '%external%'").fetchall(), [])

        # After the upgrade external rows work; the schema version stays 5.
        upgraded = Store(self.root)
        document = upgraded.create_material_document({
            "id": str(uuid.uuid4()), "channel": "paper", "mode": "physical",
            "status": "received", "number": "NEW-1",
            "lines": [line("2", [external(quantity="2")])]})
        self.assertEqual(document["lines"][0]["allocations"][0]["external_site_name"],
                         "外部施工队A")
        self.assertEqual(upgraded.bootstrap()["meta"]["schema_version"], 5)
        self.assertEqual(len(self.columns()), 10)
        # The migration helper itself is a no-op on the current table.
        with closing(sqlite3.connect(upgraded.db_path)) as db:
            materials._ensure_external_allocation_columns(db)
            materials._ensure_external_allocation_columns(db)
            db.commit()
        self.assertEqual(len(self.columns()), 10)


if __name__ == "__main__":
    unittest.main()
