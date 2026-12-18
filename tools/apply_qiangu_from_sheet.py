"""Fill 资管录入名称 for 迁改 rows (station match) and mark 管线资源录入 done.

The 迁改 sheet has no 工程 column; matching uses 站点名称 (and core form without
parentheses). Rows whose 资管名称 is a free-text note, or stations that appear twice with
different 资管名称, are excluded and reported. A native backup is created before applying.
"""
import argparse
import json
import sys
from collections import Counter
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from apply_resource_entry_from_sheet import verify
from release_materials import DEV, PROD
from verify_release_materials import request

OUT = DEV / 'test-artifacts/archive-sheet'


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    data = json.loads((OUT / 'qiangu-preview.json').read_text(encoding='utf-8'))
    plan = data['plan']
    counts = Counter(p['site_id'] for p in plan)
    conflicted = {sid for sid, n in counts.items() if n > 1}
    rows = [p for p in plan if p['site_id'] not in conflicted]
    boot = request('/api/bootstrap')
    sites = {s['id']: s for s in boot['sites']}
    rows = [{**p, 'before_resources': sites[p['site_id']]['nodes']['resources']['status'],
             'before_name': sites[p['site_id']].get('resource_entry_name') or ''} for p in rows]
    changes = [p for p in rows if p['before_name'] != p['archive_name'] or p['before_resources'] != 'done']
    report = {'generated_at': datetime.now().isoformat(), 'rows': len(rows), 'changes': len(changes),
              'name_changes': sum(1 for p in rows if p['before_name'] != p['archive_name']),
              'resources_to_done': sum(1 for p in rows if p['before_resources'] != 'done'),
              'excluded_conflicts': len(conflicted), 'conflict_rows': [p for p in plan if p['site_id'] in conflicted],
              'plan': rows}
    (OUT / 'qiangu-apply-preview.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({k: report[k] for k in ('rows', 'changes', 'name_changes', 'resources_to_done', 'excluded_conflicts')}, ensure_ascii=False))
    if not args.apply:
        return 0
    backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path'])
    assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
    journal = []
    for item in rows:
        current = request('/api/sites/' + item['site_id'])['site']
        assert current['nodes']['resources']['status'] == item['before_resources']
        assert (current.get('resource_entry_name') or '') == item['before_name']
        request('/api/sites/' + item['site_id'], 'PATCH',
                {'resource_entry_name': item['archive_name'], 'nodes': {'resources': {'status': 'done'}}},
                boot['token'])
        journal.append({'site_id': item['site_id'], 'site_name': item['site_name'], 'station': item['station'],
                        'archive_name': item['archive_name'], 'state': item['state'],
                        'before': {'name': item['before_name'], 'resources': item['before_resources']},
                        'after': {'name': item['archive_name'], 'resources': 'done'}})
    result = {'status': 'applied', 'applied_at': datetime.now().isoformat(), 'backup': str(backup),
              'changed_sites': len(journal), 'journal': journal, 'excluded_conflicts': len(conflicted)}
    result['verification'] = verify(backup / 'flow.sqlite3', {j['site_id'] for j in journal})
    (OUT / 'qiangu-apply.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'status': result['status'], 'backup': str(backup), 'changed': len(journal)}, ensure_ascii=False))
    print(json.dumps(result['verification'], ensure_ascii=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
