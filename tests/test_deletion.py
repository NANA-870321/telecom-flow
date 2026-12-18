"""Site and material-document deletion: storage rules, cascades and HTTP API.

Every writable database lives in a temporary directory owned by these tests.
No production store is opened; the API fixtures listen on ephemeral localhost
ports only.
"""
import base64
import json
import sqlite3
import sys
import tempfile
import unittest
import uuid
from contextlib import closing
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import test_api
from storage import ConflictError, Store, ValidationError


def uid():
    return str(uuid.uuid4())


def line(quantity="10", allocations=(), name="光缆", spec="24芯", unit="KM"):
    return {"id": uid(), "material_name": name, "spec": spec, "unit": unit,
            "quantity": quantity,
            "allocations": [{"id": uid(), "site_id": site, "quantity": amount}
                            for site, amount in allocations]}


def counts(store):
    tables = ("sites", "nodes", "source_records", "attachments", "projects",
              "material_documents", "material_lines", "material_allocations",
              "material_links", "material_raw_records", "material_owned_ids",
              "material_specs")
    with closing(sqlite3.connect(store.db_path)) as db:
        return {table: db.execute("SELECT COUNT(*) FROM " + table).fetchone()[0]
                for table in tables}


def attachment_path(store, attachment_id):
    return store.data_dir / "attachments" / (uuid.UUID(attachment_id).hex + ".blob")


class DeletionStoreTests(unittest.TestCase):
    def setUp(self):
        artifacts = ROOT / "test-artifacts"
        artifacts.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=artifacts, prefix="deletion-store-")
        self.addCleanup(self.temp.cleanup)
        self.store = Store(Path(self.temp.name) / "data")
        self.a = self.store.create_site({"name": "站点A"})
        self.b = self.store.create_site({"name": "站点B"})
        self.c = self.store.create_site({"name": "站点C"})
        self.project = self.store.create_project({"name": "项目P", "code": "P-1"})
        self.store.update_site(self.c["id"], {"project_id": self.project["id"]})

    def create(self, **fields):
        return self.store.create_material_document({"id": uid(), **fields})

    def received(self, **fields):
        return self.create(channel="paper", mode="physical", status="received", **fields)

    def add_source(self, site_id, row=2, source="tasks"):
        record = {"工程名称": "来源名称", "站点编码": "S-" + str(row)}
        with self.store._write() as db:
            Store._save_source(db, {"id": uid(), "source": source, "row_number": row,
                                    "record": record}, site_id)
        return record

    def add_attachment(self, site_id, name="资料.txt", content=b"attachment-body"):
        return self.store.add_attachment(site_id, "acceptance", name, content)

    def add_raw(self, refs, row=2):
        identifier = uid()
        with closing(sqlite3.connect(self.store.db_path)) as db, db:
            db.execute("INSERT INTO material_raw_records VALUES(?,?,?,?,?)",
                       (identifier, "表1", row, json.dumps(["原始"], ensure_ascii=False),
                        json.dumps(refs)))
        return identifier

    def raw_document_ids(self, identifier):
        with closing(sqlite3.connect(self.store.db_path)) as db:
            value = db.execute("SELECT document_ids FROM material_raw_records WHERE id=?",
                               (identifier,)).fetchone()[0]
        return json.loads(value)

    def backup_names(self):
        root = self.store.data_dir / "backups"
        return sorted(path.name for path in root.iterdir()) if root.is_dir() else []

    # --- site deletion -------------------------------------------------
    def test_single_site_delete_cascades_rows_files_and_keeps_other_data(self):
        attachment = self.add_attachment(self.a["id"])
        self.add_source(self.a["id"])
        keep_attachment = self.add_attachment(self.c["id"], name="保留.txt")
        self.add_source(self.c["id"], row=3)
        other_site = self.store.get_site(self.c["id"])
        specs_before = self.store.list_material_specs()
        projects_before = self.store.bootstrap()["projects"]
        a_file, c_file = attachment_path(self.store, attachment["id"]), attachment_path(
            self.store, keep_attachment["id"])
        self.assertTrue(a_file.is_file() and c_file.is_file())

        result = self.store.delete_sites([self.a["id"]])

        self.assertEqual(result, {"deleted": [self.a["id"]], "attachments_removed": 1})
        self.assertFalse(a_file.exists())
        self.assertTrue(c_file.is_file())
        self.assertEqual([site["id"] for site in self.store.bootstrap()["sites"]],
                         [self.b["id"], self.c["id"]])
        with closing(sqlite3.connect(self.store.db_path)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM sites WHERE id=?",
                                        (self.a["id"],)).fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM nodes WHERE site_id=?",
                                        (self.a["id"],)).fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM source_records WHERE site_id=?",
                                        (self.a["id"],)).fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM attachments WHERE site_id=?",
                                        (self.a["id"],)).fetchone()[0], 0)
        self.assertEqual(self.store.bootstrap()["projects"], projects_before)
        self.assertEqual(self.store.list_material_specs(), specs_before)
        self.assertEqual(self.store.get_site(self.c["id"]), other_site)

    def test_batch_site_delete_deduplicates_and_preserves_unrelated_rows(self):
        attachment = self.add_attachment(self.b["id"])
        self.add_source(self.b["id"])
        self.add_source(self.c["id"], row=4)
        c_before = self.store.get_site(self.c["id"])
        deleted = [self.a["id"], self.b["id"]]

        result = self.store.delete_sites(deleted + [self.a["id"]])

        self.assertEqual(result, {"deleted": deleted, "attachments_removed": 1})
        self.assertFalse(attachment_path(self.store, attachment["id"]).exists())
        self.assertEqual([site["id"] for site in self.store.bootstrap()["sites"]],
                         [self.c["id"]])
        self.assertEqual(self.store.get_site(self.c["id"]), c_before)
        with closing(sqlite3.connect(self.store.db_path)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM nodes WHERE site_id IN (?,?)",
                                        tuple(deleted)).fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM source_records "
                                        "WHERE site_id=?", (self.c["id"],)).fetchone()[0], 1)

    def test_site_with_material_allocation_is_conflict_and_deletes_nothing(self):
        attachment = self.add_attachment(self.b["id"])
        self.add_source(self.b["id"])
        doc = self.received(lines=[line("5", [(self.b["id"], "2")])])
        before = counts(self.store)
        site_before = self.store.get_site(self.b["id"])

        with self.assertRaises(ConflictError) as raised:
            self.store.check_delete_sites([self.b["id"]])
        self.assertEqual(str(raised.exception),
                         "站点已关联物资分配，请先在物资单据中移除分配后再删除")
        with self.assertRaises(ConflictError):
            self.store.delete_sites([self.b["id"]])
        # A batch containing one blocked site must not delete the other one.
        with self.assertRaises(ConflictError):
            self.store.delete_sites([self.a["id"], self.b["id"]])

        self.assertEqual(counts(self.store), before)
        self.assertEqual(self.store.get_site(self.b["id"]), site_before)
        self.assertEqual(self.store.get_material_document(doc["id"]), doc)
        self.assertTrue(attachment_path(self.store, attachment["id"]).is_file())
        self.assertEqual(self.store.get_site(self.a["id"])["id"], self.a["id"])

    def test_site_delete_validation_empty_unknown_and_non_lowercase_uuid(self):
        for value in ([], None, "site-id", [None], [123], [self.a["id"], []]):
            with self.subTest(value=repr(value)), self.assertRaises(ValidationError):
                self.store.check_delete_sites(value)
            with self.subTest(value=repr(value)), self.assertRaises(ValidationError):
                self.store.delete_sites(value)
        for value in ([uid()], [self.a["id"].upper()], ["not-a-site"]):
            with self.subTest(value=value), self.assertRaises(ValidationError) as raised:
                self.store.check_delete_sites(value)
            self.assertEqual(str(raised.exception), "站点不存在")
        with self.assertRaises(ValidationError) as raised:
            self.store.delete_sites([self.a["id"], uid()])
        self.assertEqual(str(raised.exception), "站点不存在")
        self.assertEqual(self.store.get_site(self.a["id"])["id"], self.a["id"])
        self.assertEqual(len(self.store.bootstrap()["sites"]), 3)

    def test_site_delete_mid_transaction_failure_rolls_back_rows_and_file(self):
        attachment = self.add_attachment(self.a["id"])
        self.add_source(self.a["id"])
        before = counts(self.store)
        site_before = self.store.get_site(self.a["id"])

        with mock.patch.object(self.store, "_touch", side_effect=RuntimeError("boom")):
            with self.assertRaises(RuntimeError):
                self.store.delete_sites([self.a["id"]])

        self.assertEqual(counts(self.store), before)
        self.assertEqual(self.store.get_site(self.a["id"]), site_before)
        # The file is unlinked only after commit, so a rollback keeps it.
        self.assertTrue(attachment_path(self.store, attachment["id"]).is_file())

    # --- material document deletion ------------------------------------
    def test_document_delete_cascades_links_allocations_raw_and_keeps_tombstones(self):
        doc1_line = line("6", [(self.a["id"], "2")])
        doc2_line = line("4", [(self.b["id"], "3")])
        doc1 = self.received(lines=[doc1_line])
        doc2 = self.received(lines=[doc2_line])
        self.store.link_material_documents(doc1["id"], doc2["id"])
        raw_both = self.add_raw([doc1["id"], doc2["id"]], row=2)
        raw_one = self.add_raw([doc1["id"]], row=3)
        raw_none = self.add_raw([], row=4)
        with closing(sqlite3.connect(self.store.db_path)) as db:
            owned_before = db.execute("SELECT id,kind,owner_id FROM material_owned_ids "
                                      "ORDER BY id").fetchall()
        line_id, allocation_id = doc1_line["id"], doc1_line["allocations"][0]["id"]

        result = self.store.delete_documents([doc1["id"]])

        self.assertEqual(result, {"deleted": [doc1["id"]]})
        with self.assertRaises(KeyError):
            self.store.get_material_document(doc1["id"])
        remaining = self.store.get_material_document(doc2["id"])
        self.assertEqual(remaining["related_documents"], [])
        self.assertEqual(remaining["lines"][0]["id"], doc2_line["id"])
        self.assertEqual(remaining["lines"][0]["allocations"][0]["id"],
                         doc2_line["allocations"][0]["id"])
        summary = self.store.material_site_summary(self.a["id"])
        self.assertEqual(summary["summaries"], [])
        self.assertEqual(summary["documents"], [])
        self.assertEqual(self.store.material_site_summary(self.b["id"])["summaries"][0]
                         ["physical_quantity"], "3")
        with closing(sqlite3.connect(self.store.db_path)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM material_links").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM material_lines "
                                        "WHERE document_id=?", (doc1["id"],)).fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM material_allocations "
                                        "WHERE line_id=?", (line_id,)).fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM material_raw_records").fetchone()[0], 3)
            self.assertEqual(db.execute("SELECT id,kind,owner_id FROM material_owned_ids "
                                        "ORDER BY id").fetchall(), owned_before)
        self.assertEqual(self.raw_document_ids(raw_both), [doc2["id"]])
        self.assertEqual(self.raw_document_ids(raw_one), [])
        self.assertEqual(self.raw_document_ids(raw_none), [])

        # Retained tombstones prevent a removed line/allocation ID being reused.
        with self.assertRaises(ValidationError):
            self.store.create_material_document(
                {"id": uid(), "channel": "paper", "mode": "physical", "status": "received",
                 "lines": [{"id": line_id, "material_name": "光缆", "spec": "24芯",
                            "unit": "KM", "quantity": "1", "allocations": []}]})
        reused = line("1", [(self.b["id"], "1")])
        reused["allocations"][0]["id"] = allocation_id
        with self.assertRaises(ValidationError):
            self.store.create_material_document(
                {"id": uid(), "channel": "paper", "mode": "physical", "status": "received",
                 "lines": [reused]})

    def test_document_batch_delete_and_empty_document_ids(self):
        doc1 = self.create(lines=[line("1")])
        doc2 = self.create(lines=[line("2")])
        doc3 = self.create(lines=[line("3")])
        self.store.link_material_documents(doc1["id"], doc3["id"])
        raw = self.add_raw([doc1["id"], doc2["id"], doc3["id"]])
        specs_before = self.store.list_material_specs()

        result = self.store.delete_documents([doc1["id"], doc2["id"], doc1["id"]])

        self.assertEqual(result, {"deleted": [doc1["id"], doc2["id"]]})
        self.assertEqual(self.raw_document_ids(raw), [doc3["id"]])
        self.assertEqual(len(self.store.materials_bootstrap()["documents"]), 1)
        self.assertEqual(self.store.get_material_document(doc3["id"])["related_documents"], [])
        self.assertEqual(self.store.list_material_specs(), specs_before)
        for value in ([], None, "doc", [None], [42]):
            with self.subTest(value=repr(value)), self.assertRaises(ValidationError):
                self.store.check_delete_documents(value)
            with self.subTest(value=repr(value)), self.assertRaises(ValidationError):
                self.store.delete_documents(value)

    def test_document_delete_unknown_id_and_mixed_batch(self):
        doc = self.create(lines=[line("1")])
        for value in ([uid()], ["not-a-document"]):
            with self.subTest(value=value), self.assertRaises(ValidationError) as raised:
                self.store.check_delete_documents(value)
            self.assertEqual(str(raised.exception), "物资单据不存在")
        with self.assertRaises(ValidationError) as raised:
            self.store.delete_documents([doc["id"], uid()])
        self.assertEqual(str(raised.exception), "物资单据不存在")
        self.assertEqual(self.store.get_material_document(doc["id"]), doc)

    def test_document_delete_mid_transaction_failure_rolls_back_everything(self):
        doc1 = self.received(lines=[line("2", [(self.a["id"], "2")])])
        doc2 = self.received(lines=[line("3", [(self.b["id"], "3")])])
        self.store.link_material_documents(doc1["id"], doc2["id"])
        raw = self.add_raw([doc1["id"], doc2["id"]])
        before = counts(self.store)
        doc1_before, doc2_before = (self.store.get_material_document(doc["id"])
                                    for doc in (doc1, doc2))

        with mock.patch.object(self.store, "_touch", side_effect=RuntimeError("boom")):
            with self.assertRaises(RuntimeError):
                self.store.delete_documents([doc1["id"]])

        self.assertEqual(counts(self.store), before)
        self.assertEqual(self.store.get_material_document(doc1["id"]), doc1_before)
        self.assertEqual(self.store.get_material_document(doc2["id"]), doc2_before)
        self.assertEqual(self.raw_document_ids(raw), [doc1["id"], doc2["id"]])


class DeletionApiTests(unittest.TestCase):
    setUp = test_api.LocalApiTests.setUp
    tearDown = test_api.LocalApiTests.tearDown
    call = test_api.LocalApiTests.call
    create_site = test_api.LocalApiTests.create_site

    def create_document(self, **fields):
        status, _, raw = self.call("/api/materials/documents", "POST",
                                   {"id": uid(), **fields})
        self.assertEqual(status, 201, raw)
        return json.loads(raw)["document"]

    def backups(self):
        root = self.store.data_dir / "backups"
        return sorted(path.name for path in root.iterdir()) if root.is_dir() else []

    def add_raw(self, refs, row=2):
        identifier = uid()
        with closing(sqlite3.connect(self.store.db_path)) as db, db:
            db.execute("INSERT INTO material_raw_records VALUES(?,?,?,?,?)",
                       (identifier, "表1", row, json.dumps(["原始"], ensure_ascii=False),
                        json.dumps(refs)))
        return identifier

    def test_delete_single_site_backs_up_restorable_copy_with_attachment(self):
        site = self.create_site("单删站点")
        other = self.create_site("保留站点")
        content = b"delete-me"
        status, _, raw = self.call("/api/sites/" + site["id"] + "/attachments", "POST",
                                   {"node_id": "acceptance", "filename": "资料.txt",
                                    "content_base64": base64.b64encode(content).decode()})
        self.assertEqual(status, 201, raw)
        attachment = json.loads(raw)["attachment"]
        file_path = attachment_path(self.store, attachment["id"])
        self.assertTrue(file_path.is_file())

        status, _, raw = self.call("/api/sites/" + site["id"], "DELETE")

        self.assertEqual(status, 200, raw)
        body = json.loads(raw)
        self.assertEqual(set(body), {"backup", "deleted", "attachments_removed"})
        self.assertEqual(body["deleted"], [site["id"]])
        self.assertEqual(body["attachments_removed"], 1)
        backup = Path(body["backup"])
        self.assertTrue(backup.is_dir())
        self.assertTrue((backup / "flow.sqlite3").is_file())
        self.assertTrue((backup / "attachments" / file_path.name).is_file())
        restored = Store(backup)
        self.assertEqual(restored.get_site(site["id"])["id"], site["id"])
        self.assertEqual(restored.get_attachment(attachment["id"])["size"], len(content))
        self.assertFalse(file_path.exists())
        self.assertEqual([item["id"] for item in self.store.bootstrap()["sites"]],
                         [other["id"]])

    def test_delete_sites_batch_returns_one_backup_and_keeps_other_site(self):
        first = self.create_site("批删一")
        second = self.create_site("批删二")
        keep = self.create_site("批删保留")

        status, _, raw = self.call("/api/sites/delete-batch", "POST",
                                   {"ids": [first["id"], second["id"], first["id"]]})

        self.assertEqual(status, 200, raw)
        body = json.loads(raw)
        self.assertEqual(body["deleted"], [first["id"], second["id"]])
        self.assertEqual(body["attachments_removed"], 0)
        self.assertTrue((Path(body["backup"]) / "flow.sqlite3").is_file())
        self.assertEqual([item["id"] for item in self.store.bootstrap()["sites"]],
                         [keep["id"]])

        status, _, raw = self.call("/api/sites/delete-batch", "POST",
                                   {"ids": [keep["id"]]})
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw)["deleted"], [keep["id"]])
        self.assertEqual(self.store.bootstrap()["sites"], [])

    def test_site_delete_conflict_returns_409_without_backup_then_succeeds(self):
        site = self.create_site("被分配站点")
        doc = self.create_document(channel="paper", mode="physical", status="received",
                                   lines=[line("5", [(site["id"], "2")])])
        before_backups = self.backups()

        status, _, raw = self.call("/api/sites/" + site["id"], "DELETE")

        self.assertEqual(status, 409, raw)
        self.assertEqual(json.loads(raw)["error"],
                         "站点已关联物资分配，请先在物资单据中移除分配后再删除")
        self.assertEqual(self.backups(), before_backups)
        self.assertEqual(self.store.get_site(site["id"])["id"], site["id"])
        self.assertEqual(self.store.get_material_document(doc["id"]), doc)

        status, _, raw = self.call("/api/sites/delete-batch", "POST", {"ids": [site["id"]]})
        self.assertEqual(status, 409, raw)
        self.assertEqual(self.backups(), before_backups)

        updated = self.store.update_material_document(
            doc["id"], {"version": doc["version"], "status": "draft", "lines": []})
        status, _, raw = self.call("/api/sites/" + site["id"], "DELETE")
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw)["deleted"], [site["id"]])
        self.assertEqual(updated["lines"], [])

    def test_delete_document_single_and_batch_backup_contract(self):
        doc1 = self.create_document(lines=[line("1")])
        doc2 = self.create_document(lines=[line("2")])
        doc3 = self.create_document(lines=[line("3")])
        self.call("/api/materials/documents/" + doc1["id"] + "/links", "POST",
                  {"related_id": doc3["id"]})
        raw = self.add_raw([doc1["id"], doc2["id"]])

        status, _, raw_response = self.call("/api/materials/documents/" + doc1["id"],
                                            "DELETE")
        self.assertEqual(status, 200, raw_response)
        body = json.loads(raw_response)
        self.assertEqual(body["deleted"], [doc1["id"]])
        self.assertTrue((Path(body["backup"]) / "flow.sqlite3").is_file())
        self.assertEqual(self.store.get_material_document(doc3["id"])["related_documents"], [])

        status, _, raw_response = self.call("/api/materials/documents/delete-batch",
                                            "POST", {"ids": [doc2["id"], doc3["id"]]})
        self.assertEqual(status, 200, raw_response)
        body = json.loads(raw_response)
        self.assertEqual(body["deleted"], [doc2["id"], doc3["id"]])
        self.assertTrue((Path(body["backup"]) / "flow.sqlite3").is_file())
        self.assertEqual(self.store.materials_bootstrap()["documents"], [])
        with closing(sqlite3.connect(self.store.db_path)) as db:
            self.assertEqual(json.loads(db.execute(
                "SELECT document_ids FROM material_raw_records WHERE id=?",
                (raw,)).fetchone()[0]), [])

    def test_deletion_auth_validation_and_failed_checks_create_no_backup(self):
        site = self.create_site("安全校验站点")
        doc = self.create_document(lines=[line("1")])
        before_sites = self.store.bootstrap()["sites"]
        before_doc = self.store.get_material_document(doc["id"])
        before_backups = self.backups()

        for headers in ({"X-Local-Token": "bad"}, {"Origin": "https://bad.invalid"},
                        {"Sec-Fetch-Site": "cross-site"}, {"Host": "bad.invalid"}):
            with self.subTest(headers=headers):
                self.assertEqual(self.call("/api/sites/" + site["id"], "DELETE",
                                           None, headers)[0], 403)
                self.assertEqual(self.call("/api/sites/delete-batch", "POST",
                                           {"ids": [site["id"]]}, headers)[0], 403)
                self.assertEqual(self.call("/api/materials/documents/" + doc["id"],
                                           "DELETE", None, headers)[0], 403)
                self.assertEqual(self.call("/api/materials/documents/delete-batch", "POST",
                                           {"ids": [doc["id"]]}, headers)[0], 403)
        self.assertEqual(self.call("/api/sites/delete-batch", "POST",
                                   {"ids": [site["id"]]},
                                   {"Content-Type": "text/plain"})[0], 415)
        for payload in ({"ids": []}, {}, {"ids": None}, {"ids": [uid()]},
                        {"ids": ["not-a-uuid"]}, {"ids": [site["id"], uid()]},
                        {"ids": [site["id"]], "extra": True}):
            with self.subTest(payload=payload):
                status, _, raw = self.call("/api/sites/delete-batch", "POST", payload)
                self.assertEqual(status, 400, raw)
        for payload in ({"ids": []}, {}, {"ids": [uid()]}):
            with self.subTest(payload=payload):
                status, _, raw = self.call("/api/materials/documents/delete-batch",
                                           "POST", payload)
                self.assertEqual(status, 400, raw)
        self.assertEqual(self.call("/api/sites/" + uid(), "DELETE")[0], 400)
        self.assertEqual(self.call("/api/materials/documents/" + uid(), "DELETE")[0], 400)

        self.assertEqual(self.backups(), before_backups)
        self.assertEqual(self.store.bootstrap()["sites"], before_sites)
        self.assertEqual(self.store.get_material_document(doc["id"]), before_doc)

    def test_failed_backup_aborts_delete_without_partial_removal(self):
        site = self.create_site("备份失败站点")
        before = counts(self.store)
        with mock.patch.object(self.store, "backup", side_effect=OSError("disk full")):
            status, _, raw = self.call("/api/sites/" + site["id"], "DELETE")
        self.assertEqual(status, 500, raw)
        self.assertEqual(counts(self.store), before)
        self.assertEqual(self.store.get_site(site["id"])["id"], site["id"])


if __name__ == "__main__":
    unittest.main()
