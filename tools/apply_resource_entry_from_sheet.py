"""Write the sheet's 资管名称 into 资管录入名称 and mark 管线资源录入 done.

Corrects the earlier pass that wrote the name into the archive note: the archive node is
restored to its previous status/note (from the apply journal), while
- sites.resource_entry_name receives the sheet's 资管名称;
- node 'resources' (管线资源录入) becomes done because the name now has data.
Every apply creates a native backup first and verifies that only those fields changed.
"""
import argparse
import json
import sqlite3
import sys
from collections import Counter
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
    applied = json.loads((OUT / 'apply.json').read_text(encoding='utf-8'))
    preview = json.loads((OUT / 'preview.json').read_text(encoding='utf-8'))
    meta = {p['site_id']: p for p in preview['plan']}
    boot = request('/api/bootstrap')
    sites = {s['id']: s for s in boot['sites']}
    plan = []
    for item in applied['journal']:
        site = sites[item['site_id']]
        row = meta[item['site_id']]
        plan.append({
            'site_id': site['id'], 'site_name': site['name'], 'sheet': row['sheet'], 'match': item['match'],
            'archive_name': row['archive_name'],
            'before_name': site.get('resource_entry_name') or '',
            'before_resources': site['nodes']['resources']['status'],
            'before_archive': item['before'],
        })
    changes = [p for p in plan
               if p['before_name'] != p['archive_name']
               or p['before_resources'] != 'done'
               or p['before_archive']['status'] != sites[p['site_id']]['nodes']['archive']['status']
               or p['before_archive']['note'] != sites[p['site_id']]['nodes']['archive']['note']]
    report = {'generated_at': datetime.now().isoformat(), 'matched': len(plan), 'changes': len(changes),
              'by_match': dict(Counter(p['match'] for p in plan)),
              'name_changes': sum(1 for p in plan if p['before_name'] != p['archive_name']),
              'resources_to_done': sum(1 for p in plan if p['before_resources'] != 'done'),
              'archive_restore': sum(1 for p in plan if p['before_archive']['status'] != sites[p['site_id']]['nodes']['archive']['status']
                                     or p['before_archive']['note'] != sites[p['site_id']]['nodes']['archive']['note']),
              'plan': plan}
    (OUT / 'resource-preview.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({k: report[k] for k in ('matched', 'changes', 'name_changes', 'resources_to_done', 'archive_restore', 'by_match')}, ensure_ascii=False))
    if not args.apply:
        return 0
    backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path'])
    assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
    journal = []
    for item in plan:
        current = request('/api/sites/' + item['site_id'])['site']
        assert current['nodes']['resources']['status'] == item['before_resources']
        request('/api/sites/' + item['site_id'], 'PATCH', {
            'resource_entry_name': item['archive_name'],
            'nodes': {'resources': {'status': 'done'},
                      'archive': {'status': item['before_archive']['status'], 'note': item['before_archive']['note']}},
        }, boot['token'])
        journal.append({**item, 'after_name': item['archive_name'],
                        'after_resources': 'done', 'after_archive': item['before_archive']})
    result = {'status': 'applied', 'applied_at': datetime.now().isoformat(), 'backup': str(backup),
              'changed_sites': len(journal), 'journal': journal}
    result['verification'] = verify(backup / 'flow.sqlite3', {j['site_id'] for j in journal})
    (OUT / 'resource-apply.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'status': result['status'], 'backup': str(backup), 'changed': len(journal)}, ensure_ascii=False))
    print(json.dumps(result['verification'], ensure_ascii=False))
    return 0


def verify(backup_db, changed_sites):
    compare = ['projects', 'source_records', 'attachments', 'material_documents', 'material_lines',
               'material_allocations', 'material_owned_ids', 'material_links', 'material_raw_records',
               'material_specs']
    for name in compare:
        before, after = table(backup_db, name), table(DB, name)
        assert before.keys() == after.keys(), 'Row identity changed in ' + name
        for key, new in after.items():
            assert new == before[key], 'Unexpected change in %s %s' % (name, key)
    sites_before, sites_after = table(backup_db, 'sites'), table(DB, 'sites')
    assert sites_before.keys() == sites_after.keys()
    for site_id, new in sites_after.items():
        old = sites_before[site_id]
        if site_id in changed_sites:
            assert {k: v for k, v in new.items() if k not in ('updated_at', 'resource_entry_name')} == \
                   {k: v for k, v in old.items() if k not in ('updated_at', 'resource_entry_name')}
            assert new['resource_entry_name']
        else:
            assert new == old, 'Unrelated site changed ' + site_id
    nodes_before, nodes_after = table_pairs(backup_db, 'nodes', ('site_id', 'node_id')), table_pairs(DB, 'nodes', ('site_id', 'node_id'))
    assert nodes_before.keys() == nodes_after.keys()
    for key, new in nodes_after.items():
        old = nodes_before[key]
        site_id, node_id = key
        if site_id in changed_sites and node_id == 'resources':
            assert new['status'] == 'done' and old['date'] == new['date'] and old['due_date'] == new['due_date']
            continue
        assert new == old, 'Unexpected node change %s' % (key,)
    return {'ok': True, 'changed_sites': len(changed_sites), 'tables_unchanged': compare}


if __name__ == '__main__':
    sys.exit(main())
