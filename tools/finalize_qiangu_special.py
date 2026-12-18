"""Audit the 迁改 special-case update (combined names + explanatory notes)."""
import json
import sqlite3
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from apply_qiangu_special import verify
from release_materials import DB, DEV, PROD

OUT = DEV / 'test-artifacts/archive-sheet'


def read(db, sql, params=()):
    with closing(sqlite3.connect(Path(db).as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return {r['id']: dict(r) for r in cx.execute(sql, params)}


def read_nodes(db):
    with closing(sqlite3.connect(Path(db).as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return {r['site_id']: dict(r) for r in cx.execute("SELECT * FROM nodes WHERE node_id='resources'")}


def main():
    preview = json.loads((OUT / 'qiangu-special-preview.json').read_text(encoding='utf-8'))
    plan = [p for p in preview['plan'] if p['changes']]
    ids = [p['site_id'] for p in plan]
    backups = sorted((PROD / 'data/backups').iterdir(), key=lambda p: p.stat().st_mtime, reverse=True)
    chosen = None
    for folder in backups:
        db = folder / 'flow.sqlite3'
        if not db.is_file():
            continue
        before_sites = read(db, 'SELECT id, name, resource_entry_name FROM sites')
        before_nodes = read_nodes(db)
        if len(before_sites) != 392:
            continue
        ok = True
        for p in plan:
            name = before_sites[p['site_id']]['resource_entry_name'] or before_sites[p['site_id']]['name']
            if name != p['current_name']:
                ok = False
                break
            node = before_nodes[p['site_id']]
            if node['status'] != p['current_status'] or node['note'] != p['current_note']:
                ok = False
                break
        if ok:
            chosen = db
            break
    assert chosen is not None, 'pre-apply backup not found'
    changes = {p['site_id']: {'name': p['entry_name'] or p['current_name'],
                              'status': p['status'], 'note': p['note']} for p in plan}
    journal = [{'site_id': p['site_id'], 'site_name': p['site_name'], 'station': p['station'],
                'names': p['names'], 'notes': p['notes'], 'entry_name': p['entry_name'],
                'status': p['status'], 'note': p['note'],
                'before': {'name': p['current_name'], 'status': p['current_status'], 'note': p['current_note']}}
               for p in plan]
    result = {'status': 'applied', 'applied_at': datetime.now().isoformat(), 'backup': str(chosen.parent),
              'changed_sites': len(journal), 'journal': journal,
              'verification': verify(chosen, changes)}
    (OUT / 'qiangu-special-apply.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'status': result['status'], 'backup': result['backup'], 'changed': len(journal)}, ensure_ascii=False))
    print(json.dumps(result['verification'], ensure_ascii=False))


if __name__ == '__main__':
    main()
