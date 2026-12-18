"""Backfill receipt dates for material documents already marked as received.

Rule: a document with status `received` and no receipt date gets the day after
its document date. Documents without a valid document date or with an existing
receipt date are left alone.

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
        """SELECT id, number, date, received_date
             FROM material_documents
            WHERE status='received' AND received_date='' AND date<>''
            ORDER BY date, number, id""").fetchall()
    result = []
    for row in rows:
        try:
            target = (date.fromisoformat(row["date"]) + timedelta(days=1)).isoformat()
        except ValueError:
            continue
        result.append((row["id"], row["number"], row["date"], target))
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
    print(f"received documents needing receipt date: {len(rows)}")
    for doc_id, number, doc_date, target in rows[:10]:
        print(f"  {doc_id} | {number} | 单据 {doc_date} -> 领回 {target}")
    if not args.apply:
        print("dry-run only; pass --apply to write")
        return
    backup = store.backup()
    print(f"backup: {backup['path']}")
    with sqlite3.connect(store.db_path) as connection:
        connection.execute("BEGIN IMMEDIATE")
        stamp = _now()
        for doc_id, _number, _doc_date, target in rows:
            connection.execute(
                "UPDATE material_documents SET received_date=?, updated_at=?, version=version+1 WHERE id=?",
                (target, stamp, doc_id))
        connection.commit()
    print(f"updated {len(rows)} material documents")


if __name__ == "__main__":
    main()
