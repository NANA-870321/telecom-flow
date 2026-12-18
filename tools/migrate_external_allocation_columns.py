"""One-shot, additive migration: add the five external-site columns to the production
material_allocations table (schema_version stays 5). Native backup first; no row rewritten."""
import json
import sqlite3
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_materials import DB, DEV, PROD
from verify_release_materials import request

OUT = DEV / 'test-artifacts/external-allocations'
COLUMNS = ['external_site_name', 'external_site_code', 'external_site_team', 'external_site_project', 'external_site_note']


def rows_hash(cx, columns):
    data = sorted(json.dumps(list(row), ensure_ascii=False, default=str) for row in cx.execute(
        'SELECT ' + ','.join('"' + c + '"' for c in columns) + ' FROM material_allocations'))
    import hashlib
    return hashlib.sha256('\n'.join(data).encode('utf-8')).hexdigest()


def main():
    boot = request('/api/bootstrap')
    assert Path(boot['meta']['db_path']).resolve() == DB
    assert str(boot['meta']['schema_version']) == '5'
    backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
    assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
    with closing(sqlite3.connect(DB, timeout=30)) as cx:
        cx.execute('PRAGMA busy_timeout=30000')
        existing = [row[1] for row in cx.execute('PRAGMA table_info(material_allocations)')]
        old_columns = [c for c in existing if c not in COLUMNS]
        assert old_columns == ['id', 'line_id', 'position', 'site_id', 'quantity'], old_columns
        before = rows_hash(cx, old_columns)
        added = []
        cx.execute('BEGIN IMMEDIATE')
        try:
            for column in COLUMNS:
                if column not in existing:
                    cx.execute(f'ALTER TABLE material_allocations ADD COLUMN {column} TEXT')
                    added.append(column)
            cx.commit()
        except Exception:
            cx.rollback()
            raise
        after_columns = [row[1] for row in cx.execute('PRAGMA table_info(material_allocations)')]
        assert all(column in after_columns for column in COLUMNS)
        assert rows_hash(cx, old_columns) == before, 'Existing allocation rows changed'
        assert cx.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        assert list(cx.execute('PRAGMA foreign_key_check')) == []
        counts = {name: cx.execute('SELECT COUNT(*) FROM "' + name + '"').fetchone()[0]
                  for (name,) in cx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
    report = {'status': 'migrated', 'migrated_at': datetime.now().isoformat(), 'backup': str(backup),
              'added_columns': added, 'columns': after_columns, 'row_counts': counts,
              'allocation_rows_unchanged': True, 'schema_version': 5}
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'migration.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'status': report['status'], 'backup': str(backup), 'added': added,
                      'allocations': counts.get('material_allocations')}, ensure_ascii=False))


if __name__ == '__main__':
    main()
