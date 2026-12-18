"""Copy the same 资管名称/说明 into each affected site's 档案备注 (notes).

Existing notes are preserved: the new content is appended on a new line.
"""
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    content = {}
    for name in ('resource-apply.json', 'qiangu-apply.json', 'qiangu-special-apply.json'):
        data = json.loads((OUT / name).read_text(encoding='utf-8'))
        for item in data['journal']:
            if 'archive_name' in item:
                content[item['site_id']] = item['archive_name']
            elif item.get('names'):
                content[item['site_id']] = '；'.join(item['names'])
            else:
                content[item['site_id']] = '；'.join(item['notes'])
    boot = request('/api/bootstrap')
    sites = {s['id']: s for s in boot['sites']}
    plan = []
    for site_id, text in content.items():
        site = sites[site_id]
        old = site.get('notes') or ''
        new = old + ('\n' if old else '') + text
        plan.append({'site_id': site_id, 'site_name': site['name'], 'old': old, 'new': new,
                     'appended': bool(old), 'content': text})
    changes = [p for p in plan if p['old'] != p['new']]
    report = {'generated_at': datetime.now().isoformat(), 'sites': len(plan), 'changes': len(changes),
              'appended_existing': sum(1 for p in plan if p['appended']), 'plan': plan}
    (OUT / 'site-notes-preview.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({k: report[k] for k in ('sites', 'changes', 'appended_existing')}, ensure_ascii=False))
    if not args.apply:
        return 0
    backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path'])
    assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
    journal = []
    for item in plan:
        current = request('/api/sites/' + item['site_id'])['site']
        assert (current.get('notes') or '') == item['old']
        request('/api/sites/' + item['site_id'], 'PATCH', {'notes': item['new']}, boot['token'])
        journal.append(item)
    verify(backup / 'flow.sqlite3', {j['site_id'] for j in journal})
    result = {'status': 'applied', 'applied_at': datetime.now().isoformat(), 'backup': str(backup),
              'changed_sites': len(journal), 'verification': verify(backup / 'flow.sqlite3', {j['site_id'] for j in journal}),
              'journal': journal}
    (OUT / 'site-notes-apply.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'status': result['status'], 'backup': str(backup), 'changed': len(journal)}, ensure_ascii=False))
    print(json.dumps(result['verification'], ensure_ascii=False))
    return 0


def verify(backup_db, changed):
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
        if site_id in changed:
            assert {k: v for k, v in new.items() if k not in ('updated_at', 'notes')} == \
                   {k: v for k, v in old.items() if k not in ('updated_at', 'notes')}
        else:
            assert new == old, 'Unrelated site changed ' + site_id
    nodes_before, nodes_after = table_pairs(backup_db, 'nodes', ('site_id', 'node_id')), table_pairs(DB, 'nodes', ('site_id', 'node_id'))
    assert nodes_before == nodes_after, 'Nodes must not change'
    return {'ok': True, 'changed_sites': len(changed), 'nodes_unchanged': True, 'tables_unchanged': compare}


if __name__ == '__main__':
    sys.exit(main())
