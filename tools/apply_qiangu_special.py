"""Apply 迁改 special cases: stations with two 资管名称 get both names joined; rows whose
资管名称 is an explanatory note get that text in the 管线资源录入 简短说明."""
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
SEP = '；'


def table_pairs(db, name, keycols):
    with closing(sqlite3.connect(Path(db).as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return {tuple(r[col] for col in keycols): dict(r) for r in cx.execute('SELECT * FROM "' + name + '"')}


def table(db, name):
    with closing(sqlite3.connect(Path(db).as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return {r['id']: dict(r) for r in cx.execute('SELECT * FROM "' + name + '"')}


def verify(backup_db, changes):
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
        if site_id in changes:
            assert {k: v for k, v in new.items() if k not in ('updated_at', 'resource_entry_name')} == \
                   {k: v for k, v in old.items() if k not in ('updated_at', 'resource_entry_name')}
            assert (new['resource_entry_name'] or new['name']) == changes[site_id]['name']
        else:
            assert new == old, 'Unrelated site changed ' + site_id
    nodes_before, nodes_after = table_pairs(backup_db, 'nodes', ('site_id', 'node_id')), table_pairs(DB, 'nodes', ('site_id', 'node_id'))
    assert nodes_before.keys() == nodes_after.keys()
    for key, new in nodes_after.items():
        old = nodes_before[key]
        site_id, node_id = key
        if site_id in changes and node_id == 'resources':
            want = changes[site_id]
            if want['status']:
                assert new['status'] == want['status']
            if want['note'] is not None:
                assert new['note'] == want['note']
            assert old['date'] == new['date'] and old['due_date'] == new['due_date']
            continue
        assert new == old, 'Unexpected node change %s' % (key,)
    return {'ok': True, 'changed_sites': len(changes), 'tables_unchanged': compare}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    rows = json.loads((OUT / 'qiangu-special.json').read_text(encoding='utf-8'))
    boot = request('/api/bootstrap')
    sites = {s['id']: s for s in boot['sites']}
    groups = {}
    for row in rows:
        groups.setdefault(row['station'], []).append(row)
    plan, unresolved = [], []
    for station, group in groups.items():
        site_ids = {s['id'] for row in group for s in row['sites']}
        if len(site_ids) != 1:
            unresolved.append({'station': station, 'reason': '站点不唯一或不存在'})
            continue
        site_id = next(iter(site_ids))
        names = [row['g'] for row in group if not row['note_like']]
        notes = [row['g'] for row in group if row['note_like']]
        plan.append({'site_id': site_id, 'site_name': sites[site_id]['name'], 'station': station,
                     'names': names, 'notes': notes,
                     'entry_name': SEP.join(names) if names else None,
                     'status': 'done' if names else None,
                     'note': SEP.join(dict.fromkeys(notes)) if notes else None,
                     'current_name': sites[site_id].get('resource_entry_name') or '',
                     'current_status': sites[site_id]['nodes']['resources']['status'],
                     'current_note': sites[site_id]['nodes']['resources']['note']})
    for item in plan:
        changes = 0
        if item['entry_name'] and item['entry_name'] != item['current_name']:
            changes += 1
        if item['status'] and item['status'] != item['current_status']:
            changes += 1
        if item['note'] is not None and item['note'] != item['current_note']:
            changes += 1
        item['changes'] = changes
    report = {'generated_at': datetime.now().isoformat(), 'plan': plan, 'unresolved': unresolved,
              'change_sites': sum(1 for p in plan if p['changes'])}
    (OUT / 'qiangu-special-preview.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'plan': len(plan), 'change_sites': report['change_sites'], 'unresolved': len(unresolved)}, ensure_ascii=False))
    for p in plan:
        print(' -', p['station'][:30], '| name:', (p['entry_name'] or '')[:50], '| note:', (p['note'] or '')[:20], '| status:', p['status'])
    if not args.apply:
        return 0
    backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path'])
    assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
    journal = []
    changed = {}
    for item in plan:
        if not item['changes']:
            continue
        payload = {}
        if item['entry_name'] and item['entry_name'] != item['current_name']:
            payload['resource_entry_name'] = item['entry_name']
        node = {}
        if item['status'] and item['status'] != item['current_status']:
            node['status'] = item['status']
        if item['note'] is not None and item['note'] != item['current_note']:
            node['note'] = item['note']
        if node:
            payload['nodes'] = {'resources': node}
        current = request('/api/sites/' + item['site_id'])['site']
        assert (current.get('resource_entry_name') or '') == item['current_name']
        assert current['nodes']['resources']['status'] == item['current_status']
        assert current['nodes']['resources']['note'] == item['current_note']
        request('/api/sites/' + item['site_id'], 'PATCH', payload, boot['token'])
        changed[item['site_id']] = {'name': item['entry_name'] or item['current_name'],
                                    'status': item['status'], 'note': item['note']}
        journal.append({**item, 'payload': payload})
    result = {'status': 'applied', 'applied_at': datetime.now().isoformat(), 'backup': str(backup),
              'changed_sites': len(journal), 'journal': journal, 'unresolved': unresolved}
    result['verification'] = verify(backup / 'flow.sqlite3', changed)
    (OUT / 'qiangu-special-apply.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'status': result['status'], 'backup': str(backup), 'changed': len(journal)}, ensure_ascii=False))
    print(json.dumps(result['verification'], ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
