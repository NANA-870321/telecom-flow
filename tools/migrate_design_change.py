"""One-shot additive migration: add design-change columns to production sites (schema stays 5)."""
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

OUT = DEV / 'test-artifacts/design-change'
COLUMNS = {
    'design_change_status': "TEXT NOT NULL DEFAULT 'na' CHECK(design_change_status IN ('na','not_started','in_progress','done'))",
    'design_change_date': "TEXT NOT NULL DEFAULT ''",
    'design_change_note': "TEXT NOT NULL DEFAULT ''",
}


def rows_hash(cx, columns):
    data = sorted(json.dumps(list(row), ensure_ascii=False, default=str) for row in cx.execute(
        'SELECT ' + ','.join('"' + c + '"' for c in columns) + ' FROM sites'))
    return hashlib.sha256('\n'.join(data).encode('utf-8')).hexdigest()


def main():
    boot = request('/api/bootstrap')
    assert Path(boot['meta']['db_path']).resolve() == DB
    assert str(boot['meta']['schema_version']) == '5'
    backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
    assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
    with closing(sqlite3.connect(DB, timeout=30)) as cx:
        cx.execute('PRAGMA busy_timeout=30000')
        existing = [row[1] for row in cx.execute('PRAGMA table_info(sites)')]
        old_columns = [c for c in existing if c not in COLUMNS]
        before = rows_hash(cx, old_columns)
        added = []
        cx.execute('BEGIN IMMEDIATE')
        try:
            for name, definition in COLUMNS.items():
                if name not in existing:
                    cx.execute(f'ALTER TABLE sites ADD COLUMN {name} {definition}')
                    added.append(name)
            cx.commit()
        except Exception:
            cx.rollback()
            raise
        columns = [row[1] for row in cx.execute('PRAGMA table_info(sites)')]
        assert all(name in columns for name in COLUMNS)
        assert rows_hash(cx, old_columns) == before, 'Existing site rows changed'
        assert cx.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        assert list(cx.execute('PRAGMA foreign_key_check')) == []
        count = cx.execute('SELECT COUNT(*) FROM sites').fetchone()[0]
    report = {'status': 'migrated', 'migrated_at': datetime.now().isoformat(), 'backup': str(backup),
              'added': added, 'columns': list(COLUMNS), 'site_rows': count, 'schema_version': 5}
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'migration.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'status': report['status'], 'added': added, 'sites': count}, ensure_ascii=False))


if __name__ == '__main__':
    main()
