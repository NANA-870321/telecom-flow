"""One-shot additive migration: create the reminders/reminder_settings tables in production (schema stays 5)."""
import hashlib
import json
import sqlite3
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_materials import DB, DEV, PROD
from verify_release_materials import request

OUT = DEV / 'test-artifacts/reminders-edit'

DDL = [
    """CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        site_id TEXT,
        due_date TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )""",
    "CREATE INDEX IF NOT EXISTS reminders_due_date_idx ON reminders(due_date)",
    "CREATE TABLE IF NOT EXISTS reminder_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
]
SEED = [('installation_hours', '24'), ('material_days', '30'), ('installation_enabled', '1'), ('material_enabled', '1')]


def dump(cx, tables):
    data = {}
    for name in tables:
        rows = sorted(json.dumps(list(row), ensure_ascii=False, default=str) for row in cx.execute(f'SELECT * FROM "{name}"'))
        data[name] = hashlib.sha256('\n'.join(rows).encode('utf-8')).hexdigest()
    return data


def main():
    boot = request('/api/bootstrap')
    assert Path(boot['meta']['db_path']).resolve() == DB
    assert str(boot['meta']['schema_version']) == '5'
    backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
    assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
    with closing(sqlite3.connect(DB, timeout=30)) as cx:
        cx.execute('PRAGMA busy_timeout=30000')
        tables = [row[0] for row in cx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
        before = dump(cx, tables)
        cx.execute('BEGIN IMMEDIATE')
        try:
            for statement in DDL:
                cx.execute(statement)
            for key, value in SEED:
                cx.execute('INSERT OR IGNORE INTO reminder_settings(key,value) VALUES(?,?)', (key, value))
            cx.commit()
        except Exception:
            cx.rollback()
            raise
        after = dump(cx, tables)
        assert before == after, 'Existing tables changed'
        assert cx.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        assert list(cx.execute('PRAGMA foreign_key_check')) == []
        counts = {'reminders': cx.execute('SELECT COUNT(*) FROM reminders').fetchone()[0],
                  'reminder_settings': cx.execute('SELECT COUNT(*) FROM reminder_settings').fetchone()[0]}
    report = {'status': 'migrated', 'migrated_at': datetime.now().isoformat(), 'backup': str(backup),
              'tables': ['reminders', 'reminder_settings'], 'counts': counts, 'schema_version': 5}
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'migration.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False))


if __name__ == '__main__':
    main()
