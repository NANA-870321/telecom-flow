"""Revert the 档案备注 backfill for every site except the six rows whose 资管名称 is an
explanatory note (those keep the note text in 档案备注)."""
import argparse
import json
import sqlite3
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_materials import DB, DEV, PROD
from verify_release_materials import request

OUT = DEV / 'test-artifacts/archive-sheet'


def table(db, name):
    with closing(sqlite3.connect(Path(db).as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return {r['id']: dict(r) for r in cx.execute('SELECT * FROM "' + name + '"')}


def table_pairs(db, name, keycols):
    with closing(sqlite3.connect(Path(db).as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return {tuple(r[col] for col in keycols): dict(r) for r in cx.execute('SELECT * FROM "' + name + '"')}


def verify(backup_db, reverted):
    compare = ['projects', 'source_records', 'attachments', 'material_documents', 'material_lines',
               'material_allocations', 'material_owned_ids', 'material_links', 'material_raw_records', 'material_specs']
    for name in compare:
        before, after = table(backup_db, name), table(DB, name)
        assert before.keys() == after.keys(), 'Row identity changed in ' + name
        for key, new in after.items():
            assert new == before[key], 'Unexpected change in %s %s' % (name, key)
    sites_before, sites_after = table(backup_db, 'sites'), table(DB, 'sites')
    assert sites_before.keys() == sites_after.keys()
    for site_id, new in sites_after.items():
        old = sites_before[site_id]
        if site_id in reverted:
            assert {k: v for k, v in new.items() if k not in ('updated_at', 'notes')} == \
                   {k: v for k, v in old.items() if k not in ('updated_at', 'notes')}
        else:
            assert new == old, 'Unrelated site changed ' + site_id
    assert table_pairs(backup_db, 'nodes', ('site_id', 'node_id')) == table_pairs(DB, 'nodes', ('site_id', 'node_id')), 'Nodes must not change'
    return {'ok': True, 'reverted_sites': len(reverted), 'nodes_unchanged': True, 'tables_unchanged': compare}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    notes = json.loads((OUT / 'site-notes-apply.json').read_text(encoding='utf-8'))
    special = json.loads((OUT / 'qiangu-special-apply.json').read_text(encoding='utf-8'))
    note_sites = {item['site_id'] for item in special['journal'] if item.get('notes')}
    plan = [item for item in notes['journal'] if item['site_id'] not in note_sites]
    print(json.dumps({'keep': len(note_sites), 'revert': len(plan)}, ensure_ascii=False))
    if not args.apply:
        return 0
    boot = request('/api/bootstrap')
    backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path'])
    assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
    for item in plan:
        current = request('/api/sites/' + item['site_id'])['site']
        assert (current.get('notes') or '') == item['new']
        request('/api/sites/' + item['site_id'], 'PATCH', {'notes': item['old']}, boot['token'])
    verification = verify(backup / 'flow.sqlite3', {item['site_id'] for item in plan})
    result = {'status': 'applied', 'applied_at': datetime.now().isoformat(), 'backup': str(backup),
              'reverted_sites': len(plan), 'kept_note_sites': sorted(note_sites), 'verification': verification}
    (OUT / 'site-notes-revert.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'status': result['status'], 'backup': str(backup), 'reverted': len(plan)}, ensure_ascii=False))
    print(json.dumps(verification, ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
