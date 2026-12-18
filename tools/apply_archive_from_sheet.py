"""Sheet-driven archive update: 归档节点状态与归档名称（写入归档节点备注）。

Matching (conservative, unique only):
  1. site.name == 资管名称 (normalized);
  2. site.name == 资管名称 with bracketed segments removed;
  3. site.name == 工程 short name (legacy records named from the short column).
Every other row is reported for manual review. Status: 已归档/归档 -> done, otherwise not_started.
The note receives the sheet's 资管名称 (归档名称). Every apply creates a native backup first.
"""
import argparse
import json
import re
import sqlite3
import sys
from collections import defaultdict
from contextlib import closing
from datetime import datetime
from pathlib import Path

import openpyxl

sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_materials import DB, DEV, PROD
from verify_release_materials import request

OUT = DEV / 'test-artifacts/archive-sheet'
SHEET = Path(r'C:\Users\Administrator\Downloads\工程明细.xlsx')
DONE_STATES = {'已归档', '归档'}


def norm(text):
    return re.sub(r'\s+', '', str(text or '')).strip()


def relaxed(text):
    return re.sub(r'[（(][^（）()]*[）)]', '', norm(text)).replace('(', '').replace(')', '')


def read_sheet():
    wb = openpyxl.load_workbook(SHEET, read_only=True, data_only=True)
    rows = []
    for ws in wb.worksheets:
        data = list(ws.iter_rows(values_only=True))
        if not data:
            continue
        header = [norm(c) for c in data[0]]
        idx = {}
        for i, name in enumerate(header):
            if name in ('项目名称', '工程', '资管名称', '资管') and name not in idx:
                idx[name] = i
        if not all(k in idx for k in ('项目名称', '资管名称', '资管')):
            continue
        for row in data[1:]:
            archive_name = norm(row[idx['资管名称']]) if idx['资管名称'] < len(row) else ''
            if not archive_name:
                continue
            rows.append({'sheet': ws.title,
                         'project': norm(row[idx['项目名称']]) if idx['项目名称'] < len(row) else '',
                         'short': norm(row[idx['工程']]) if idx.get('工程') is not None and idx['工程'] < len(row) else '',
                         'archive_name': archive_name,
                         'archive_state': norm(row[idx['资管']])})
    return rows


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    boot = request('/api/bootstrap')
    sites = boot['sites']
    projects = {p['id']: p['name'] for p in boot['projects']}
    exact = defaultdict(list)
    lax = defaultdict(list)
    short = defaultdict(list)
    for site in sites:
        exact[norm(site['name'])].append(site)
        lax[relaxed(site['name'])].append(site)
        short[norm(site['name'])].append(site)
    plan, unresolved = [], []
    seen = set()
    for row in read_sheet():
        candidates, tier = [], ''
        for pool, label in ((exact, 'exact'), (lax, 'relaxed'), (short, 'short')):
            key = relaxed(row['archive_name']) if label == 'relaxed' else (norm(row['short']) if label == 'short' else norm(row['archive_name']))
            hits = pool.get(key, []) if key else []
            if hits:
                candidates, tier = hits, label
                break
        if len(candidates) == 1:
            site = candidates[0]
            if site['id'] in seen:
                unresolved.append({**row, 'reason': '同一站点被多行命中，需人工确认'})
                continue
            seen.add(site['id'])
            # A blank 资管 cell means the sheet did not record the archive state; keep the current status.
            target = 'done' if row['archive_state'] in DONE_STATES else ('' if row['archive_state'] == '' else 'not_started')
            plan.append({'site_id': site['id'], 'site_name': site['name'], 'project': projects.get(site['project_id'], ''),
                         'sheet': row['sheet'], 'sheet_project': row['project'], 'short': row['short'],
                         'archive_name': row['archive_name'], 'archive_state': row['archive_state'],
                         'match': tier, 'target_status': target,
                         'current': {'status': site['nodes']['archive']['status'], 'note': site['nodes']['archive']['note']}})
        elif len(candidates) > 1:
            unresolved.append({**row, 'reason': '名称命中多个站点（%d 条），需人工确认' % len(candidates),
                               'candidates': [s['name'] for s in candidates][:5]})
        else:
            unresolved.append({**row, 'reason': '现有站点中没有唯一匹配的名称'})
    changes = [p for p in plan if (p['target_status'] and p['current']['status'] != p['target_status']) or p['current']['note'] != p['archive_name']]
    report = {'generated_at': datetime.now().isoformat(), 'sheet': str(SHEET), 'rows': len(plan) + len(unresolved),
              'matched': len(plan), 'changes': len(changes), 'unresolved': len(unresolved),
              'by_match': dict(defaultdict(int, {k: sum(1 for p in plan if p['match'] == k)
                                                 for k in {p['match'] for p in plan}})),
              'by_target': dict(defaultdict(int, {k: sum(1 for p in plan if p['target_status'] == k)
                                                  for k in {p['target_status'] for p in plan}})),
              'plan': plan, 'unresolved_list': unresolved}
    (OUT / 'preview.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({k: report[k] for k in ('rows', 'matched', 'changes', 'unresolved', 'by_match', 'by_target')}, ensure_ascii=False))
    if not args.apply:
        return 0
    backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path'])
    assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
    journal = []
    for item in changes:
        current = request('/api/sites/' + item['site_id'])['site']
        assert current['nodes']['archive']['status'] == item['current']['status']
        request('/api/sites/' + item['site_id'], 'PATCH',
                {'nodes': {'archive': {'note': item['archive_name'], **({'status': item['target_status']} if item['target_status'] else {})}}}, boot['token'])
        journal.append({'site_id': item['site_id'], 'site_name': item['site_name'],
                        'before': item['current'], 'after': {'status': item['target_status'] or item['current']['status'], 'note': item['archive_name']},
                        'sheet_project': item['sheet_project'], 'match': item['match']})
    report = {'status': 'applied', 'applied_at': datetime.now().isoformat(), 'backup': str(backup),
              'matched': len(plan), 'changed_sites': len(journal), 'journal': journal,
              'unresolved': unresolved}
    report['verification'] = verify(backup / 'flow.sqlite3', {j['site_id'] for j in journal})
    (OUT / 'apply.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'status': report['status'], 'backup': str(backup), 'changed': len(journal)}, ensure_ascii=False))
    print(json.dumps(report['verification'], ensure_ascii=False))
    return 0


def table(db, name):
    with closing(sqlite3.connect(Path(db).as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return [dict(r) for r in cx.execute('SELECT * FROM "' + name + '"')]


def verify(backup_db, changed_sites):
    compare = ['projects', 'source_records', 'attachments', 'material_documents', 'material_lines',
               'material_allocations', 'material_owned_ids', 'material_links', 'material_raw_records',
               'material_specs']
    for name in compare:
        before = {r['id']: r for r in table(backup_db, name)}
        after = {r['id']: r for r in table(DB, name)}
        assert before.keys() == after.keys(), 'Row identity changed in ' + name
        for key, old in after.items():
            assert old == before[key], 'Unexpected change in %s %s' % (name, key)
    sites_before = {r['id']: r for r in table(backup_db, 'sites')}
    sites_after = {r['id']: r for r in table(DB, 'sites')}
    assert sites_before.keys() == sites_after.keys()
    for site_id, new in sites_after.items():
        old = sites_before[site_id]
        if site_id not in changed_sites:
            assert new == old, 'Unrelated site changed ' + site_id
            continue
        assert {k: v for k, v in new.items() if k not in ('updated_at',)} == \
               {k: v for k, v in old.items() if k not in ('updated_at',)}
    nodes_before = {(r['site_id'], r['node_id']): r for r in table(backup_db, 'nodes')}
    nodes_after = {(r['site_id'], r['node_id']): r for r in table(DB, 'nodes')}
    assert nodes_before.keys() == nodes_after.keys()
    changed_nodes = 0
    for key, new in nodes_after.items():
        old = nodes_before[key]
        if key in {(site, 'archive') for site in changed_sites}:
            assert new['status'] in ('done', 'not_started')
            assert old['date'] == new['date'] and old['due_date'] == new['due_date']
            changed_nodes += 1
        else:
            assert new == old, 'Unrelated node changed %s' % (key,)
    assert changed_nodes == len(changed_sites)
    return {'ok': True, 'changed_sites': len(changed_sites), 'archive_nodes_checked': changed_nodes,
            'tables_unchanged': compare}


if __name__ == '__main__':
    sys.exit(main())
