"""One-shot additive migration: create reminder_rules and seed the two default rules (schema stays 5)."""
import hashlib
import json
import sqlite3
import sys
import uuid
from contextlib import closing
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_materials import DB, DEV, PROD
from verify_release_materials import request

OUT = DEV / 'test-artifacts/reminder-rules-edit'
DDL = """CREATE TABLE IF NOT EXISTS reminder_rules (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('node','material')),
    trigger_node TEXT NOT NULL,
    target_node TEXT NOT NULL,
    amount INTEGER NOT NULL,
    unit TEXT NOT NULL CHECK(unit IN ('hours','days')),
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
)"""
DEFAULTS = [
    ('数字监理完成后 24 小时内完成安装单', 'node', 'supervision', 'installation', 24, 'hours'),
    ('物料申领后 30 天内领取实物', 'material', 'materials', 'material-receive', 30, 'days'),
]


def dump(cx, tables):
    data = {}
    for name in tables:
        rows = sorted(json.dumps(list(row), ensure_ascii=False, default=str) for row in cx.execute(f'SELECT * FROM "{name}"'))
        data[name] = hashlib.sha256('\n'.join(rows).encode('utf-8')).hexdigest()
    return data


def main():
    boot = request('/api/bootstrap')
    assert Path(boot['meta']['db_path']).resolve() == DB and str(boot['meta']['schema_version']) == '5'
    backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
    assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
    with closing(sqlite3.connect(DB, timeout=30)) as cx:
        cx.execute('PRAGMA busy_timeout=30000')
        tables = [row[0] for row in cx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
        before = dump(cx, tables)
        cx.execute('BEGIN IMMEDIATE')
        try:
            cx.execute(DDL)
            if cx.execute('SELECT COUNT(*) FROM reminder_rules').fetchone()[0] == 0:
                now = datetime.now().isoformat()
                for index, (name, kind, trigger, target, amount, unit) in enumerate(DEFAULTS):
                    cx.execute('INSERT INTO reminder_rules(id,name,kind,trigger_node,target_node,amount,unit,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?)',
                               (str(uuid.uuid4()), name, kind, trigger, target, amount, unit, now, now))
            cx.commit()
        except Exception:
            cx.rollback()
            raise
        after = dump(cx, [name for name in tables if name != 'reminder_rules'])
        before_other = {k: v for k, v in before.items() if k != 'reminder_rules'}
        assert after == before_other, 'Existing tables changed'
        assert cx.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        rules = [dict(zip(('name', 'kind', 'trigger_node', 'target_node', 'amount', 'unit'), row)) for row in
                 cx.execute('SELECT name,kind,trigger_node,target_node,amount,unit FROM reminder_rules ORDER BY created_at,id')]
    report = {'status': 'migrated', 'migrated_at': datetime.now().isoformat(), 'backup': str(backup), 'rules': rules}
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'migration.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False))


if __name__ == '__main__':
    main()
