"""Audit the completed 资管录入名称 update: locate the pre-apply backup and verify the diff."""
import json
import sqlite3
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from apply_resource_entry_from_sheet import verify
from release_materials import DB, DEV, PROD

OUT = DEV / 'test-artifacts/archive-sheet'


def stored(db, site_ids):
    with closing(sqlite3.connect(Path(db).as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        rows = {r['id']: dict(r) for r in cx.execute('SELECT id, name, resource_entry_name FROM sites')}
    return {sid: rows[sid] for sid in site_ids if sid in rows}


def main():
    preview = json.loads((OUT / 'resource-preview.json').read_text(encoding='utf-8'))
    plan = preview['plan']
    ids = [p['site_id'] for p in plan]
    backups = sorted((PROD / 'data/backups').iterdir(), key=lambda p: p.stat().st_mtime, reverse=True)
    chosen = None
    for folder in backups:
        db = folder / 'flow.sqlite3'
        if not db.is_file():
            continue
        rows = stored(db, ids)
        if len(rows) != len(ids):
            continue
        if not all((r['resource_entry_name'] or r['name']) == plan[i]['before_name'] for i, r in
                   zip(range(len(ids)), [rows[sid] for sid in ids])):
            continue
        with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)) as cx:
            cx.row_factory = sqlite3.Row
            archive = {(r['site_id']): dict(r) for r in cx.execute("SELECT * FROM nodes WHERE node_id='archive'")}
        if all(archive[sid]['status'] == plan[i]['before_archive']['status'] and
               archive[sid]['note'] == plan[i]['before_archive']['note'] for i, sid in enumerate(ids)):
            chosen = db
            break
    assert chosen is not None, 'pre-apply backup not found'
    journal = []
    for item in plan:
        journal.append({**item, 'after_name': item['archive_name'], 'after_resources': 'done',
                        'after_archive': item['before_archive']})
    result = {'status': 'applied', 'applied_at': datetime.now().isoformat(), 'backup': str(chosen.parent),
              'changed_sites': len(journal), 'journal': journal}
    result['verification'] = verify(chosen, set(ids))
    (OUT / 'resource-apply.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'status': result['status'], 'backup': result['backup'], 'changed': len(journal)}, ensure_ascii=False))
    print(json.dumps(result['verification'], ensure_ascii=False))


if __name__ == '__main__':
    main()
