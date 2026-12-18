"""Backfill installation dates for already completed sites.

Rule: a completed site (completion node done or actual completed date present)
gets its installation node marked done on the day after the start date. Sites
without a start date, or with an existing installation date, are left alone.

Dry-run by default. Pass --apply to back up and write.
"""
from __future__ import annotations

import argparse
import sqlite3
import sys
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from storage import Store, _now  # noqa: E402


def collect(connection):
    rows = connection.execute(
        """SELECT s.id, s.name, s.actual_completed_at,
                  st.date AS start_date, cp.status AS completion_status,
                  ins.status AS installation_status, ins.date AS installation_date
             FROM sites s
             JOIN nodes st ON st.site_id=s.id AND st.node_id='start'
             JOIN nodes cp ON cp.site_id=s.id AND cp.node_id='completion'
             JOIN nodes ins ON ins.site_id=s.id AND ins.node_id='installation'
            ORDER BY s.id""").fetchall()
    result = []
    for row in rows:
        completed = bool((row["actual_completed_at"] or "").strip()) or row["completion_status"] == "done"
        start = (row["start_date"] or "").strip()
        if not completed or not start or (row["installation_date"] or "").strip():
            continue
        try:
            target = (date.fromisoformat(start) + timedelta(days=1)).isoformat()
        except ValueError:
            continue
        result.append((row["id"], row["name"], start, target))
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", default=str(ROOT.parent.parent / "通信工程流程管理平台" / "data"))
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    store = Store(Path(args.data_dir))
    with sqlite3.connect(store.db_path) as connection:
        connection.row_factory = sqlite3.Row
        rows = collect(connection)
    print(f"completed sites needing installation date: {len(rows)}")
    for site_id, name, start, target in rows[:10]:
        print(f"  {site_id} | {name} | 开工 {start} -> 安装 {target}")
    if not args.apply:
        print("dry-run only; pass --apply to write")
        return
    backup = store.backup()
    print(f"backup: {backup['path']}")
    with sqlite3.connect(store.db_path) as connection:
        connection.execute("BEGIN IMMEDIATE")
        stamp = _now()
        for site_id, _name, _start, target in rows:
            connection.execute(
                "UPDATE nodes SET status='done', date=?, due_date='' "
                "WHERE site_id=? AND node_id='installation'", (target, site_id))
            connection.execute(
                "UPDATE sites SET updated_at=? WHERE id=?", (stamp, site_id))
        connection.commit()
    print(f"updated {len(rows)} installation rows")


if __name__ == "__main__":
    main()
