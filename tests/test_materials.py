"""Materials aggregate/domain regressions; all databases live in test-owned D paths."""
import copy
import csv
import io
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
from storage import Store, ValidationError


def uid():
    return str(uuid.uuid4())


def line(qty="10", allocations=(), name="光缆", unit="KM", spec="24芯"):
    return {"id": uid(), "material_name": name, "spec": spec, "unit": unit,
            "quantity": qty, "allocations": [{"id": uid(), "site_id": site,
            "quantity": quantity} for site, quantity in allocations]}


class MaterialsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="materials-", dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = Store(self.root / "data")
        self.sites = [self.store.create_site({"name": name}) for name in "ABC"]

    def create(self, **fields):
        return self.store.create_material_document({"id": uid(), **fields})

    def patch(self, doc, **fields):
        return self.store.update_material_document(doc["id"], {"version": doc["version"], **fields})

    def received(self, **fields):
        return self.create(channel="paper", mode="physical", status="received", **fields)

    def test_received_status_does_not_default_receipt_date(self):
        a = self.sites[0]["id"]
        doc = self.create(channel="paper", mode="physical", status="received",
                          date="2026-05-02", lines=[line("1", [(a, "1")])])
        self.assertEqual(doc["received_date"], "")
        manual = self.create(channel="paper", mode="physical", status="received",
                             date="2026-05-02", received_date="2026-05-09",
                             lines=[line("1", [(a, "1")])])
        self.assertEqual(manual["received_date"], "2026-05-09")
        draft = self.create(channel="paper", mode="physical", status="draft", date="2026-06-01")
        patched = self.patch(draft, status="received", lines=[line("1", [(a, "1")])])
        self.assertEqual(patched["received_date"], "")

    def test_transfer_mode_status_and_optional_source(self):
        doc = self.create(channel="paper", mode="transfer", status="transfer",
                          transfer_source="A站调拨", lines=[line("2")])
        self.assertEqual(doc["mode"], "transfer")
        self.assertEqual(doc["status"], "transfer")
        self.assertEqual(doc["transfer_source"], "A站调拨")
        empty = self.create(channel="paper", mode="transfer", status="draft")
        self.assertEqual(empty["transfer_source"], "")
        patched = self.patch(doc, transfer_source="B站调拨")
        self.assertEqual(patched["transfer_source"], "B站调拨")
        with self.assertRaises(ValidationError):
            self.patch(patched, mode="unknown_mode")
        with self.assertRaises(ValidationError):
            self.patch(patched, status="unknown_status")
        with self.assertRaises(ValidationError):
            self.patch(empty, transfer_source="x" * 201)

    def test_received_date_validation_and_export_columns(self):
        doc = self.create(channel="paper", mode="physical", status="draft", date="2026-01-02")
        self.assertEqual(doc["received_date"], "")
        patched = self.patch(doc, received_date="2026-01-10")
        self.assertEqual(patched["received_date"], "2026-01-10")
        with self.assertRaises(ValidationError):
            self.patch(patched, received_date="2026-01-01")
        with self.assertRaises(ValidationError):
            self.patch(patched, received_date="2026-02-30")
        with self.assertRaises(ValidationError):
            self.patch(patched, date="2026-02-30")
        rows = list(csv.reader(io.StringIO(self.store.export_materials_csv().lstrip("\ufeff"))))
        header = rows[0]
        self.assertIn("单据日期", header)
        self.assertIn("领回实物日期", header)
        self.assertEqual(rows[1][header.index("单据日期")], "2026-01-02")
        self.assertEqual(rows[1][header.index("领回实物日期")], "2026-01-10")

    def test_incomplete_draft_client_uuid_retry_and_derived_values(self):
        identifier = uid()
        doc = self.store.create_material_document({"id": identifier})
        self.assertEqual(doc["status"], "draft")
        self.assertEqual(doc["version"], 1)
        self.assertEqual(doc["lines"], [])
        self.assertEqual(self.store.create_material_document({"id": identifier, "notes": "retry"}), doc)
        doc = self.patch(doc, lines=[line(None, [(None, None)], name="", unit="")])
        self.assertIsNone(doc["lines"][0]["unallocated_quantity"])
        self.assertEqual(doc["lines"][0]["allocated_quantity"], "0")
        self.assertEqual(Store(self.store.data_dir).get_material_document(identifier), doc)

    def test_two_lines_three_sites_exact_decimals_and_no_node_autocomplete(self):
        a, b, c = [s["id"] for s in self.sites]
        doc = self.received(lines=[line("1.429", [(a, "0.1"), (b, "0.2"), (c, "1.129")]),
                                   line("5", [(a, "2")], name="接头盒", unit="个", spec="")])
        self.assertEqual(doc["lines"][0]["allocated_quantity"], "1.429")
        self.assertEqual(doc["lines"][0]["unallocated_quantity"], "0")
        self.assertEqual(doc["lines"][1]["unallocated_quantity"], "3")
        summary = self.store.material_site_summary(a)["summaries"]
        self.assertEqual(len(summary), 2)
        self.assertEqual(next(x for x in summary if x["unit"] == "KM")["physical_quantity"], "0.1")
        self.assertEqual(self.store.get_site(a)["nodes"]["materials"]["status"], "not_started")

    def test_summary_writeoff_cross_site_is_quantity_neutral_and_links_optional(self):
        a, b, c = [s["id"] for s in self.sites]
        physical = self.received(lines=[line("10", [(a, "6"), (b, "4")])])
        project = self.store.create_project({"name": "正式"})
        self.store.update_site(c, {"project_id": project["id"]})
        writeoff = self.create(channel="pms", mode="writeoff", status="received", number="P-1",
                              project_id=project["id"], formal_confirmed=True,
                              lines=[line("3", [(c, "3")])])
        before = [self.store.material_site_summary(s)["summaries"] for s in (a, b, c)]
        linked = self.store.link_material_documents(physical["id"], writeoff["id"])
        self.assertEqual(linked["related_documents"][0]["id"], writeoff["id"])
        self.assertEqual({k:v for k,v in linked.items() if k != "related_documents"},
                         {k:v for k,v in physical.items() if k != "related_documents"})
        target = self.store.get_material_document(writeoff["id"])
        self.assertEqual({k:v for k,v in target.items() if k != "related_documents"},
                         {k:v for k,v in writeoff.items() if k != "related_documents"})
        self.store.link_material_documents(physical["id"], writeoff["id"])
        self.assertEqual([self.store.material_site_summary(s)["summaries"] for s in (a,b,c)], before)
        self.assertEqual(before[0][0]["physical_quantity"], "6")
        self.assertEqual(before[1][0]["physical_quantity"], "4")
        self.assertEqual(before[2][0]["physical_quantity"], "0")
        self.assertEqual(before[2][0]["writeoff_quantity"], "3")
        self.assertEqual(self.store.get_material_document(physical["id"])["lines"][0]["quantity"], "10")
        self.store.unlink_material_documents(physical["id"], writeoff["id"])
        self.assertEqual(self.store.get_material_document(physical["id"])["related_documents"], [])
        for target in (physical["id"], uid()):
            with self.assertRaises((ValidationError, KeyError)):
                self.store.link_material_documents(physical["id"], target)

    def test_requested_review_voided_and_draft_summary_rules(self):
        site = self.sites[0]["id"]
        for status in ("draft", "needs_review", "voided", "requested", "received"):
            self.create(channel="paper", mode="physical", status=status, lines=[line("2", [(site,"2")])])
        result = self.store.material_site_summary(site)
        self.assertEqual(result["summaries"][0]["requested_quantity"], "4")
        self.assertEqual(result["summaries"][0]["physical_quantity"], "2")
        self.assertEqual(len(result["documents"]), 5)
        received = next(d for d in result["documents"] if d["status"] == "received")
        self.patch(received, status="voided")
        self.assertEqual(self.store.material_site_summary(site)["summaries"][0]["physical_quantity"], "0")

    def test_pms_requires_formal_fact_number_project_and_target_project_membership(self):
        project = self.store.create_project({"name": "P"})
        doc = self.create(channel="pms", mode="writeoff", lines=[line("3", [(self.sites[0]["id"], "3")])])
        for fields in ({}, {"project_id": project["id"]},
                       {"project_id":project["id"], "formal_confirmed":True},
                       {"project_id":project["id"], "formal_confirmed":True, "number":"P1"}):
            with self.subTest(fields=fields), self.assertRaises(ValidationError):
                self.patch(doc, status="received", **fields)
        site = self.store.update_site(self.sites[0]["id"], {"project_id": project["id"]})
        saved = self.patch(doc, status="received", project_id=project["id"], formal_confirmed=True, number="P1")
        self.assertEqual(saved["lines"][0]["allocations"][0]["site_id"], site["id"])
        self.assertEqual(saved["id"], doc["id"])

    def test_quantity_and_header_validation_roll_back(self):
        doc = self.create(lines=[line("1")])
        bad = [True, float("nan"), "NaN", "Infinity", "-1", "1.0000001", "1000000001", [], "1e9999999"]
        for qty in bad:
            with self.subTest(qty=qty), self.assertRaises(ValidationError):
                self.patch(doc, notes="must roll back", lines=[line(qty)])
            self.assertEqual(self.store.get_material_document(doc["id"]), doc)
        for patch in ({"status":[]}, {"mode":"stock"}, {"channel":True}, {"date":"2026-02-30"},
                      {"formal_confirmed":1}, {"project_id":uid()}, {"version":True}, {"version":1.0},
                      {"lines":None}, {"source_rows":[]}, {"id":uid()}):
            with self.subTest(patch=patch), self.assertRaises(ValidationError):
                self.store.update_material_document(doc["id"], {"version":doc["version"], **patch})
        with self.assertRaises(ValidationError):
            self.store.update_material_document(doc["id"], {"notes":"no version"})
        for ln in (line("0"), line(None), line("1", unit=""), line("1", unit="x"*33), line("1", name="")):
            with self.assertRaises(ValidationError):
                self.received(lines=[ln])
        canonical = self.patch(doc, lines=[line("001.230000")])
        self.assertEqual(canonical["lines"][0]["quantity"], "1.23")

    def test_allocation_total_duplicates_existence_and_id_ownership(self):
        a = self.sites[0]["id"]
        doc = self.create(lines=[line("1", [(a, "0.5")])])
        for ln in (line("0.3", [(a,"0.1"), (self.sites[1]["id"],"0.200001")]),
                   line("1", [(a,"0.1"),(a,"0.2")]), line("1", [(uid(),"1")])):
            with self.assertRaises(ValidationError):
                self.patch(doc, lines=[ln])
        stolen = copy.deepcopy(doc["lines"][0])
        for field in ("allocated_quantity", "allocatable_quantity", "unallocated_quantity"):
            stolen.pop(field)
        other = self.create()
        with self.assertRaises(ValidationError):
            self.patch(other, lines=[stolen])
        fresh = line("1")
        fresh["allocations"] = stolen["allocations"]
        with self.assertRaises(ValidationError):
            self.patch(doc, lines=[fresh])
        for field in ("id",):
            broken = line("1"); broken[field] = "not-a-uuid"
            with self.assertRaises(ValidationError):
                self.patch(doc, lines=[broken])
        self.assertEqual(self.store.get_material_document(doc["id"]), doc)

    def test_number_and_version_conflicts_and_voided_number_reuse(self):
        doc = self.create(channel="paper", number="X")
        with self.assertRaises(ValueError) as conflict:
            self.create(channel="paper", number=" X ")
        self.assertEqual(type(conflict.exception).__name__, "ConflictError")
        changed = self.patch(doc, notes="new")
        with self.assertRaises(ValueError) as conflict:
            self.patch(doc, notes="stale")
        self.assertEqual(conflict.exception.current_version, changed["version"])
        self.patch(changed, status="voided")
        self.assertEqual(self.create(channel="paper", number="X")["number"], "X")

    def test_received_same_document_explicit_zero_line_never_counts_unreceived_material(self):
        a = self.sites[0]["id"]
        received = line("10", [(a,"6")], spec="24芯")
        received["actual_quantity"] = "6"
        not_received = line("5", spec="6芯")
        not_received["actual_quantity"] = "0"
        doc = self.received(lines=[received, not_received])
        self.assertEqual(doc["lines"][0]["allocatable_quantity"], "6")
        self.assertEqual(doc["lines"][1]["allocatable_quantity"], "0")
        self.assertEqual(doc["lines"][1]["unallocated_quantity"], "0")
        summary = self.store.material_site_summary(a)["summaries"]
        self.assertEqual(len(summary),1)
        self.assertEqual(summary[0]["spec"],"24芯")
        self.assertEqual(summary[0]["physical_quantity"],"6")

    def test_partial_actual_quantity_cap_and_nonphysical_states_use_requested_cap(self):
        a = self.sites[0]["id"]
        ln = line("10", [(a,"3")]); ln["actual_quantity"] = "3.5"
        doc = self.received(lines=[ln])
        self.assertEqual(doc["lines"][0]["unallocated_quantity"],"0.5")
        too_much = copy.deepcopy(ln); too_much["allocations"][0]["quantity"] = "3.500001"
        with self.assertRaises(ValidationError):
            self.patch(doc, lines=[too_much])
        for quantity in ("10.1", "-1", True):
            invalid = copy.deepcopy(ln); invalid["actual_quantity"] = quantity
            with self.assertRaises(ValidationError):
                self.patch(doc, lines=[invalid])
        for mode,status in (("writeoff","received"),("physical","requested"),("physical","draft")):
            changed = self.patch(doc, mode=mode, status=status)
            self.assertEqual(changed["lines"][0]["allocatable_quantity"],"10")
            self.assertEqual(changed["lines"][0]["unallocated_quantity"],"7")
            doc = changed

    def test_real_db_failure_rolls_back_aggregate_and_backup_includes_materials(self):
        doc = self.create(lines=[line("1")])
        with closing(sqlite3.connect(self.store.db_path)) as db, db:
            db.execute("CREATE TRIGGER reject_line BEFORE INSERT ON material_lines BEGIN SELECT RAISE(ABORT,'failed'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.patch(doc, notes="not saved", lines=[line("2")])
        self.assertEqual(self.store.get_material_document(doc["id"]), doc)
        restored = Store(Path(self.store.backup()["path"]))
        self.assertEqual(restored.get_material_document(doc["id"]), doc)


class LegacyAndEdgeTests(unittest.TestCase):
    setUp = MaterialsTests.setUp
    create = MaterialsTests.create
    patch = MaterialsTests.patch
    received = MaterialsTests.received

    def manifest(self):
        identifier = uid()
        sources = [{"sheet":"表"+str(i), "row":i+1, "cells":["原始", None, i]} for i in range(5)]
        document = {"id":identifier, "channel":"unknown", "mode":"unknown", "status":"needs_review",
                    "number":"REQ1", "lines":[line("3.2")], "source_label":"推断标签，待核对",
                    "source_rows":[sources[0]], "issues":["仅候选，非核验实领"]}
        document["lines"][0]["actual_quantity"] = "0"
        return {"source":{"name":"电子申领单.xls", "sha256":"a"*64, "original_path":"D:/source/电子申领单.xls", "notes":"五表保留"},
                "documents":[document], "raw_records":[{"id":uid(), **r, "document_ids":[identifier] if i == 0 else []} for i,r in enumerate(sources)]}

    def install_manifest(self, manifest):
        directory = self.root / "seed"
        directory.mkdir(exist_ok=True)
        path = directory / "materials_legacy.json"
        path.write_text(json.dumps(manifest, ensure_ascii=False), encoding="utf-8")
        self.store._materials_seed_path = path
        return path

    def test_fixed_legacy_import_retains_all_five_sheets_and_review_exclusion(self):
        manifest = self.manifest()
        # Even an accidentally confirmed candidate cannot bypass legacy review.
        manifest["documents"][0]["status"] = "received"
        manifest["documents"][0]["mode"] = "physical"
        path = self.install_manifest(manifest)
        original = path.read_bytes()
        self.assertTrue(self.store.materials_bootstrap()["legacy"]["available"])
        result = self.store.import_materials_legacy({})
        self.assertEqual(result, {"imported":True,"already_imported":False,"document_count":1,"raw_row_count":5})
        doc = self.store.get_material_document(manifest["documents"][0]["id"])
        self.assertEqual(doc["status"],"needs_review")
        self.assertEqual(doc["source_rows"],manifest["documents"][0]["source_rows"])
        self.assertEqual(doc["issues"],manifest["documents"][0]["issues"])
        self.assertEqual(doc["lines"][0]["actual_quantity"],"0")
        self.assertEqual(self.store.materials_history(), {"source":manifest["source"],"rows":manifest["raw_records"]})
        self.assertEqual(path.read_bytes(),original)
        self.assertEqual(len(self.store.materials_bootstrap()["documents"]),1)
        self.assertEqual(self.store.materials_bootstrap()["summary"]["needs_review_count"],1)
        self.assertTrue(self.store.materials_bootstrap()["legacy"]["imported"])
        # Editing and voiding must preserve raw provenance forever.
        changed = self.patch(doc, status="voided", notes="用户核对")
        self.assertEqual(changed["source_rows"],doc["source_rows"])
        self.assertEqual(self.store.materials_history()["rows"],manifest["raw_records"])

    def test_legacy_retry_preserves_user_edits_and_different_hash_conflicts(self):
        manifest = self.manifest()
        self.install_manifest(manifest)
        self.store.import_materials_legacy({})
        doc = self.store.get_material_document(manifest["documents"][0]["id"])
        changed = self.patch(doc, notes="用户改动", channel="paper")
        result = self.store.import_materials_legacy({})
        self.assertTrue(result["already_imported"])
        self.assertFalse(result["imported"])
        self.assertEqual(self.store.get_material_document(doc["id"]),changed)
        manifest["source"]["sha256"] = "b"*64
        self.install_manifest(manifest)
        with self.assertRaises(ValueError) as conflict:
            self.store.import_materials_legacy({})
        self.assertEqual(type(conflict.exception).__name__,"ConflictError")
        self.assertEqual(self.store.get_material_document(doc["id"]),changed)
        with self.assertRaises(ValidationError):
            self.store.import_materials_legacy({"path":"anywhere"})

    @unittest.skipUnless((ROOT / "seed/materials_legacy.json").is_file(), "packaged manifest not prepared")
    def test_packaged_manifest_imports_against_original_seed_ids_review_only(self):
        manifest_path = ROOT / "seed/materials_legacy.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        store = Store(self.root / "packaged", ROOT / "seed")
        before = store.bootstrap()
        imported = store.import_materials_legacy({})
        state = store.materials_bootstrap()
        self.assertEqual(imported["document_count"],len(manifest["documents"]))
        self.assertEqual(imported["raw_row_count"],len(manifest["raw_records"]))
        self.assertEqual(len(state["documents"]),len(manifest["documents"]))
        self.assertTrue(all(doc["status"]=="needs_review" for doc in state["documents"]))
        self.assertEqual(store.materials_history()["rows"],manifest["raw_records"])
        self.assertEqual(len({r["sheet"] for r in manifest["raw_records"]}),5)
        after = store.bootstrap()
        for key in ("sites", "projects", "nodes"):
            self.assertEqual(after[key],before[key])
        allocated_sites = {a["site_id"] for d in state["documents"] for ln in d["lines"] for a in ln["allocations"] if a["site_id"]}
        for site in allocated_sites:
            self.assertEqual(store.material_site_summary(site)["summaries"],[])
        self.assertTrue(store.import_materials_legacy({})["already_imported"])

    def test_legacy_import_failure_rolls_back_documents_raw_rows_and_marker(self):
        manifest = self.manifest()
        manifest["raw_records"][-1]["document_ids"] = [uid()]
        self.install_manifest(manifest)
        with self.assertRaises(ValidationError):
            self.store.import_materials_legacy({})
        self.assertEqual(self.store.materials_bootstrap()["documents"],[])
        self.assertFalse(self.store.materials_bootstrap()["legacy"]["imported"])
        self.assertEqual(self.store.materials_history()["rows"],[])

    def test_formula_safe_bom_export_unallocated_and_repeated_line_total_labels(self):
        a = self.sites[0]["id"]
        self.store.update_site(a, {"name":"@evil"})
        doc = self.received(number=" =cmd", person="+evil", notes="\t=evil",
                            lines=[line("3", [(a,"1")], name="=evil"), line("2", name="未分配")])
        text = self.store.export_materials_csv()
        self.assertTrue(text.startswith("\ufeff"))
        rows = list(csv.DictReader(io.StringIO(text.lstrip("\ufeff"))))
        self.assertEqual(len(rows),2)
        self.assertEqual(rows[0]["单号"],"'=cmd")
        self.assertEqual(rows[0]["经办人"],"'+evil")
        self.assertEqual(rows[0]["站点"],"'@evil")
        self.assertEqual(rows[0]["物料"],"'=evil")
        self.assertEqual(rows[0]["备注"],"'\t=evil")
        self.assertEqual(rows[0]["实际领用分配数量"],"1")
        self.assertEqual(rows[0]["冲销分配数量"],"0")
        self.assertEqual(rows[1]["未分配数量（行级，禁止重复累加）"],"2")
        self.assertEqual(rows[1]["实际领用分配数量"],"0")
        self.assertTrue(any("禁止累加" in h for h in rows[0]))
        self.assertEqual(self.store.get_material_document(doc["id"])["number"],"=cmd")

    def test_grouping_is_exact_trimmed_and_never_mix_units_or_specs(self):
        a = self.sites[0]["id"]
        self.received(lines=[line("1",[(a,"1")],name=" 光缆 "), line("2",[(a,"2")],spec="24芯光缆"),
                             line("3",[(a,"3")],unit="米"), line("4",[(a,"4")],name=" 光缆 ")])
        groups = self.store.material_site_summary(a)["summaries"]
        self.assertEqual(len(groups),3)
        self.assertEqual(next(g for g in groups if g["spec"]=="24芯" and g["unit"]=="KM")["physical_quantity"],"5")
        self.assertEqual(next(g for g in groups if g["unit"]=="米")["physical_quantity"],"3")

    def test_removed_ids_cannot_be_stolen_and_duplicate_ids_rejected(self):
        ln = line("1")
        doc = self.create(lines=[ln])
        self.patch(doc, lines=[])
        other = self.create()
        with self.assertRaises(ValidationError):
            self.patch(other, lines=[ln])
        ln2 = line("1"); ln2["id"] = other["id"]
        with self.assertRaises(ValidationError):
            self.patch(other, lines=[ln2])
        ln3 = line("1")
        with self.assertRaises(ValidationError):
            self.patch(other, lines=[ln3,ln3])

    def test_concurrent_post_idempotency_and_version_serialization(self):
        from concurrent.futures import ThreadPoolExecutor
        identifier = uid()
        # Independent facade locks ensure SQLite, not just one Python RLock,
        # serializes client-id retries and optimistic version checks.
        stores = [Store(self.store.data_dir) for _ in range(5)]
        with ThreadPoolExecutor(max_workers=5) as pool:
            docs = list(pool.map(lambda store: store.create_material_document({"id":identifier}), stores))
        self.assertTrue(all(d == docs[0] for d in docs))
        self.assertEqual(len(self.store.materials_bootstrap()["documents"]),1)
        def update(index):
            try:
                stores[index].update_material_document(identifier,{"version":1,"notes":str(index)})
                return "saved"
            except ValueError as error:
                return type(error).__name__
        with ThreadPoolExecutor(max_workers=5) as pool:
            results = list(pool.map(update,range(5)))
        self.assertEqual(results.count("saved"),1)
        self.assertEqual(results.count("ConflictError"),4)
        self.assertEqual(self.store.get_material_document(identifier)["version"],2)


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="materials-migration-", dir=ROOT / "tests")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)

    def test_schema1_migration_retains_old_rows_ids_sources_attachments(self):
        # Build schema1 independently of the constructor under test.
        self.root.mkdir(exist_ok=True)
        with closing(sqlite3.connect(self.root / "flow.sqlite3")) as db, db:
            db.execute("""CREATE TABLE sites (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL,
                project_id TEXT REFERENCES projects(id), type TEXT NOT NULL,
                actual_completed_at TEXT NOT NULL, notes TEXT NOT NULL,
                issues TEXT NOT NULL, source_labels TEXT NOT NULL, updated_at TEXT NOT NULL)""")
            Store._schema(db)
            db.execute("INSERT INTO meta VALUES('schema_version','1')")
            db.execute("INSERT INTO meta VALUES('seed_imported','true')")
            db.execute("INSERT INTO projects VALUES('old-project','P','旧项目','',0)")
            db.execute("INSERT INTO sites VALUES('old-site','旧站','code','old-project','','','notes','[]','[\"old\"]','timestamp')")
            for node in ("safety","start","supervision","completion","acceptance","settlement","materials","installation","resources","archive"):
                db.execute("INSERT INTO nodes VALUES('old-site',?,'unknown','','','old note')", (node,))
            db.execute("INSERT INTO source_records VALUES('old-source','old-site','tasks',2,'{\"raw\":\"value\"}')")
            db.execute("INSERT INTO attachments VALUES('old-attachment','old-site','safety','a.txt',3,'then',?)", ("a"*32+".blob",))
            tables = ("projects", "sites", "nodes", "source_records", "attachments")
            columns = {name: ",".join(row[1] for row in db.execute("PRAGMA table_info(" + name + ")"))
                       for name in tables}
            before = {name: db.execute("SELECT " + columns[name] + " FROM " + name).fetchall()
                      for name in tables}
        (self.root / "attachments").mkdir()
        (self.root / "attachments" / ("a"*32+".blob")).write_bytes(b"old")
        for _ in range(2):
            store = Store(self.root, self.root / "missing-seed-must-not-reimport")
            self.assertEqual(store.bootstrap()["meta"]["schema_version"], 5)
            self.assertEqual(store.get_attachment("old-attachment")["path"].read_bytes(), b"old")
            with closing(sqlite3.connect(store.db_path)) as db:
                self.assertEqual({name: db.execute("SELECT " + columns[name] + " FROM " + name).fetchall()
                                  for name in before}, before)
                self.assertEqual(db.execute("SELECT problem_status FROM sites").fetchall(), [(None,)])
                self.assertEqual(db.execute("SELECT resource_entry_name FROM sites").fetchall(), [(None,)])
                self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_unknown_version_rejected_before_any_ddl(self):
        for index, raw_version in enumerate(('999', '"1"', '1.0', 'true', 'null', None)):
            with self.subTest(version=raw_version):
                directory = self.root / str(index)
                directory.mkdir()
                path = directory / "flow.sqlite3"
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute("CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)")
                    if raw_version is not None:
                        db.execute("INSERT INTO meta VALUES('schema_version',?)",(raw_version,))
                # A rollback alone cannot prove version checks precede DDL.
                with mock.patch.object(Store, "_schema", side_effect=AssertionError("DDL reached before version rejection")) as schema:
                    with self.assertRaises(ValidationError):
                        Store(directory)
                    schema.assert_not_called()
                with closing(sqlite3.connect(path)) as db:
                    self.assertEqual(db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall(), [("meta",)])

    def test_failed_migration_rolls_back_schema_and_version(self):
        with closing(sqlite3.connect(self.root / "flow.sqlite3")) as db, db:
            Store._schema(db)
            db.execute("INSERT INTO meta VALUES('schema_version','1')")
        import materials
        original = materials.create_schema
        def broken(db):
            original(db)
            raise RuntimeError("migration interrupted")
        with mock.patch("materials.create_schema", side_effect=broken), self.assertRaises(RuntimeError):
            Store(self.root)
        with closing(sqlite3.connect(self.root / "flow.sqlite3")) as db:
            self.assertEqual(db.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0], "1")
            self.assertEqual(db.execute("SELECT name FROM sqlite_master WHERE name='material_documents'").fetchall(), [])


if __name__ == "__main__":
    unittest.main()
