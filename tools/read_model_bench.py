"""Benchmark the shadow read model against a copied 100x database.

This is a measurement tool, not a server. It prints per-operation p50/p95 so the
step-2 decision can be based on server-side evidence. It never writes product
data; opening the store may add the documented read indexes.
"""
from __future__ import annotations

import argparse
import json
import statistics
import sys
import time
from pathlib import Path

APP_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(APP_DIR))
from storage import Store  # noqa: E402


def timed(fn, repeats=7):
    values = []
    result = None
    for _ in range(repeats):
        start = time.perf_counter()
        result = fn()
        values.append((time.perf_counter() - start) * 1000)
    ordered = sorted(values)
    p95 = ordered[min(len(ordered) - 1, int(round((len(ordered) - 1) * 0.95)))]
    return {
        "p50_ms": round(statistics.median(values), 2),
        "p95_ms": round(p95, 2),
        "min_ms": round(ordered[0], 2),
        "max_ms": round(ordered[-1], 2),
        "repeats": repeats,
        "result": result,
    }


def size(value):
    return len(json.dumps(value, ensure_ascii=False).encode("utf-8"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", type=Path, default=APP_DIR / "test-artifacts" / "perf-scale100")
    parser.add_argument("--repeats", type=int, default=7)
    parser.add_argument("--deep-page", type=int, default=100)
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args()

    started = time.perf_counter()
    store = Store(args.data_dir)
    open_ms = (time.perf_counter() - started) * 1000

    shell_time = timed(store.shell, args.repeats)
    shell = shell_time.pop("result")
    shell_bytes = size(shell)
    first = store.query_sites({"limit": 50})
    rows = first["rows"]
    project_id = next((row["project_id"] for row in rows if row.get("project_id")), "")
    type_value = next((row["type"] for row in rows if row.get("type")), "")

    # Build a stable cursor for the deep page before timing.
    cursor = ""
    page = 0
    scan_start = time.perf_counter()
    while page < args.deep_page - 1:
        body = {"limit": 50}
        if cursor:
            body["cursor"] = cursor
        result = store.query_sites(body)
        cursor = result["next_cursor"]
        page += 1
        if not cursor:
            break
    deep_build_ms = (time.perf_counter() - scan_start) * 1000

    scenarios = [
        ("default-page1-50", {"limit": 50}),
        ("default-page100-50", {"limit": 50, "cursor": cursor}),
        ("default-page1-100", {"limit": 100}),
        ("updated-desc", {"sort": "updated", "dir": "desc", "limit": 50}),
        ("name-asc", {"sort": "name", "dir": "asc", "limit": 50}),
        ("keyword-滨州", {"keyword": "滨州", "limit": 50}),
        ("project", {"project_ids": [project_id], "limit": 50} if project_id else {"limit": 50}),
        ("type", {"types": [type_value], "limit": 50} if type_value else {"limit": 50}),
        ("actual-empty", {"actual_mode": "empty", "limit": 50}),
        ("node-safety-pending", {"node_id": "safety", "status": "pending", "limit": 50}),
        ("completion-dispatch", {"completion": "dispatch", "limit": 50}),
        ("problem", {"problem_status": "problem", "limit": 50}),
        ("company", {"companies": ["华光浩阳"], "limit": 50}),
    ]
    measurements = []
    for name, payload in scenarios:
        item = timed(lambda payload=payload: store.query_sites(payload), args.repeats)
        result = item.pop("result")
        measurements.append({
            "name": name,
            **item,
            "rows": len(result["rows"]),
            "total": result["total"],
            "json_bytes": size(result),
        })

    sample_ids = [row["id"] for row in rows[:20]]
    detail = timed(lambda: [store.get_site(site_id) for site_id in sample_ids], args.repeats)
    detail.pop("result")
    detail = {key: (round(value / len(sample_ids), 2) if key.endswith("_ms") else value)
              for key, value in detail.items()}
    detail["name"] = "detail-per-site"

    bootstrap_start = time.perf_counter()
    old = store.bootstrap()
    bootstrap_ms = (time.perf_counter() - bootstrap_start) * 1000

    report = {
        "data_dir": str(store.data_dir),
        "db_bytes": store.db_path.stat().st_size,
        "sites": shell["counts"]["sites"],
        "open_ms": round(open_ms, 2),
        "shell": {**shell_time, "json_bytes": shell_bytes},
        "old_bootstrap": {"ms": round(bootstrap_ms, 2), "json_bytes": None,
                           "sites": len(old["sites"])},
        "deep_cursor_build_ms": round(deep_build_ms, 2),
        "deep_page": args.deep_page,
        "queries": measurements,
        "detail": detail,
    }
    text = json.dumps(report, ensure_ascii=False, indent=2)
    print(text)
    if args.out:
        args.out.write_text(text, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
