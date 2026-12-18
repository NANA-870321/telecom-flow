"""Parity checks for the shadow read model.

Run against a copied database only. It compares the compact query rows with
the legacy per-site bootstrap/detail assembly and checks that supported filters
and sorts select the same IDs. Unsupported legacy sorts are intentionally not
registered by the API and are reported, never silently claimed as parity.
"""
from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path

APP_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP_DIR))
from storage import NODE_IDS, Store  # noqa: E402


CORE_FIELDS = (
    "id", "name", "code", "project_id", "type", "actual_completed_at", "notes",
    "issues", "source_labels", "updated_at", "problem_status", "resource_entry_name",
    "resource_entry_name_is_default", "dispatch_date", "construction_company",
    "construction_manager", "design_change_status", "design_change_date",
    "design_change_note", "focus",
)


def paginate(store: Store, payload: dict) -> list[dict]:
    rows = []
    cursor = ""
    while True:
        body = dict(payload)
        if cursor:
            body["cursor"] = cursor
        page = store.query_sites(body)
        rows.extend(page["rows"])
        cursor = page["next_cursor"]
        if not cursor:
            return rows


def normalized(value):
    if isinstance(value, list):
        return [normalized(item) for item in value]
    if isinstance(value, dict):
        return {key: normalized(item) for key, item in value.items()}
    return value


class Parity:
    def __init__(self, data_dir: Path):
        self.store = Store(data_dir)
        self.base = self.store.bootstrap()
        self.sites = self.base["sites"]
        self.by_id = {site["id"]: site for site in self.sites}
        with sqlite3.connect(self.store.db_path) as db:
            self.rowid = {site_id: row for site_id, row in db.execute("SELECT id,rowid FROM sites")}
        self.project_name = {p["id"]: p["name"] for p in self.base["projects"]}
        self.checks = []

    def check(self, name, ok, detail=""):
        self.checks.append({"name": name, "ok": bool(ok), "detail": detail})

    def projection(self):
        rows = paginate(self.store, {"limit": 100})
        self.check("compact row count", len(rows) == len(self.sites),
                   f"{len(rows)} vs {len(self.sites)}")
        diffs = []
        for row in rows[:300]:
            full = self.by_id[row["id"]]
            for field in CORE_FIELDS:
                if normalized(row.get(field)) != normalized(full.get(field)):
                    diffs.append(f"{row['id']}:{field}:{row.get(field)!r}!={full.get(field)!r}")
            for node_id in NODE_IDS:
                if row["nodes"][node_id]["status"] != full["nodes"][node_id]["status"]:
                    diffs.append(f"{row['id']}:node:{node_id}")
                if row["nodes"][node_id]["date"] != full["nodes"][node_id]["date"]:
                    diffs.append(f"{row['id']}:node-date:{node_id}")
            if row.get("project_name", "") != (self.project_name.get(full.get("project_id"), "") if full.get("project_id") else ""):
                diffs.append(f"{row['id']}:project_name")
        self.check("compact projection (first 300)", not diffs, "; ".join(diffs[:5]))

    def expected(self, predicate):
        return {site["id"] for site in self.sites if predicate(site)}

    def filters(self):
        def keyword(site, text):
            text = text.lower()
            hay = " ".join(str(site.get(k) or "") for k in (
                "name", "code", "id", "type", "notes", "construction_company", "construction_manager"))
            hay += " " + (self.project_name.get(site.get("project_id"), ""))
            return text in hay.lower()

        def company(site, values):
            names = []
            manual = str(site.get("construction_company") or "").strip()
            if manual:
                names = [manual]
            else:
                names = [str(record.get("record", {}).get("施工单位") or "").strip()
                         for record in site.get("source_records", []) if record.get("source") == "tasks"]
                names = sorted({name for name in names if name})
            if not names:
                return "" in values
            return any(name in values for name in names)

        scenarios = [
            ("project-unassigned", {"project_ids": ["unassigned"]}, lambda s: not s.get("project_id")),
            ("keyword", {"keyword": "滨州"}, lambda s: keyword(s, "滨州")),
            ("type", {"types": ["迁改"]}, lambda s: s.get("type") == "迁改"),
            ("type-blank", {"types": [""]}, lambda s: not s.get("type")),
            ("problem", {"problem_status": "problem"}, lambda s: s.get("problem_status") == "problem"),
            ("dispatch-gap", {"completion": "dispatch"}, lambda s: not str(s.get("dispatch_date") or "").strip()),
            ("actual-gap", {"completion": "actual"}, lambda s: not str(s.get("actual_completed_at") or "").strip()),
            ("actual-date", {"actual_mode": "on", "actual_date": "2026-03-01"},
             lambda s: str(s.get("actual_completed_at") or "")[:10] == "2026-03-01"),
            ("node-done", {"node_id": "safety", "status": "done"},
             lambda s: (s.get("nodes", {}).get("safety") or {}).get("status") == "done"),
            ("node-pending", {"node_id": "safety", "status": "pending"},
             lambda s: (s.get("nodes", {}).get("safety") or {}).get("status") in ("not_started", "in_progress")),
        ]
        for company_value in ("华光浩阳", ""):
            scenarios.append((f"company-{company_value or 'blank'}", {"companies": [company_value]},
                              lambda s, value=company_value: company(s, {value})))
        for name, payload, predicate in scenarios:
            got = {row["id"] for row in paginate(self.store, {**payload, "limit": 100})}
            want = self.expected(predicate)
            self.check(f"filter {name}", got == want,
                       f"missing={len(want-got)} extra={len(got-want)}")

    def sorts(self):
        def key(site, name):
            if name == "updated":
                return str(site.get("updated_at") or "")
            if name == "dispatch":
                return str(site.get("dispatch_date") or "")
            if name == "name":
                return str(site.get("name") or "")
            if name == "code":
                return str(site.get("code") or "")
            if name == "type":
                return str(site.get("type") or "")
            if name == "actual":
                return str(site.get("actual_completed_at") or "")
            if name == "manager":
                return str(site.get("construction_manager") or "")
            if name == "notes":
                return str(site.get("notes") or "")
            if name == "company":
                return str(site.get("construction_company") or "")
            if name == "project":
                return self.project_name.get(site.get("project_id"), "")
            if name == "taskcode":
                return str(site.get("code") or "")
            if name == "problem":
                return {"problem": 0, "unknown": 1, "normal": 2}.get(site.get("problem_status") or "unknown", 3)
            raise KeyError(name)

        for name in ("updated", "dispatch", "name", "code", "type", "actual", "manager",
                     "notes", "company", "project", "taskcode", "problem"):
            for direction in ("asc", "desc"):
                got = [row["id"] for row in paginate(self.store, {
                    "sort": name, "dir": direction, "limit": 100})]
                want = sorted(self.sites, key=lambda s: (key(s, name), self.rowid[s["id"]]),
                              reverse=(direction == "desc"))
                want_ids = [site["id"] for site in want]
                self.check(f"sort {name} {direction}", got == want_ids,
                           f"first_diff={next((i for i,(a,b) in enumerate(zip(got,want_ids)) if a!=b), None)}")

    def default_order(self):
        got = [row["id"] for row in paginate(self.store, {"limit": 100})]
        want = [site["id"] for site in self.sites]
        self.check("default order equals bootstrap order", got == want)

    def report(self):
        self.projection()
        self.filters()
        self.sorts()
        self.default_order()
        failed = [item for item in self.checks if not item["ok"]]
        return {
            "data_dir": str(self.store.data_dir),
            "sites": len(self.sites),
            "checks": self.checks,
            "passed": len(self.checks) - len(failed),
            "failed": len(failed),
        }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, default=APP_DIR / "test-artifacts" / "perf-copy")
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args()
    parity = Parity(args.data_dir)
    report = parity.report()
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if args.out:
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0 if report["failed"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
