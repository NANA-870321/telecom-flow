import csv
import json
import re
from collections import Counter
from pathlib import Path

import openpyxl

PROD = Path(r'D:\DSH_workspace\通信工程流程管理平台')
OUT = Path(r'D:\DSH_workspace\日常对话\telecom-flow\test-artifacts\archive-sheet')
SHEET = Path(r'C:\Users\Administrator\Downloads\工程明细.xlsx')


def norm(t): return re.sub(r'\s+', '', str(t or '')).strip()


rows = []
wb = openpyxl.load_workbook(SHEET, read_only=True, data_only=True)
for ws in wb.worksheets:
    data = list(ws.iter_rows(values_only=True))
    header = [norm(c) for c in data[0]]
    idx = {name: header.index(name) for name in ('项目名称', '工程', '站点名称', '资管名称', '资管') if name in header}
    for row in data[1:]:
        g = norm(row[idx['资管名称']]) if '资管名称' in idx and idx['资管名称'] < len(row) else ''
        if not g:
            continue
        label = norm(row[idx['工程']]) if '工程' in idx and idx['工程'] < len(row) else ''
        if '站点名称' in idx and idx['站点名称'] < len(row):
            label = norm(row[idx['站点名称']]) or label
        rows.append({'sheet': ws.title,
                     'project': norm(row[idx['项目名称']]) if '项目名称' in idx and idx['项目名称'] < len(row) else '',
                     'label': label, 'g': g,
                     'state': norm(row[idx['资管']]) if '资管' in idx and idx['资管'] < len(row) else ''})

res1 = json.loads((OUT / 'resource-apply.json').read_text(encoding='utf-8'))
res2 = json.loads((OUT / 'qiangu-apply.json').read_text(encoding='utf-8'))
res3 = json.loads((OUT / 'qiangu-special-apply.json').read_text(encoding='utf-8'))
pre1 = json.loads((OUT / 'preview.json').read_text(encoding='utf-8'))
meta1 = {p['site_id']: p for p in pre1['plan']}
detail = []
seen = set()
for item in res1['journal']:
    p = meta1[item['site_id']]
    detail.append({'站点名称': item['site_name'], '来源工作表': p['sheet'], '工程/站点名称': p['short'],
                   '资管名称（资管录入名称）': p['archive_name'], '资管状态': p['archive_state'],
                   '匹配方式': item['match'], '原资管录入名称': item['before_name'],
                   '新资管录入名称': item['after_name'], '原节点08状态': item['before_resources'], '新节点08状态': 'done'})
    seen.add(item['site_id'])
for item in res2['journal']:
    detail.append({'站点名称': item['site_name'], '来源工作表': '迁改', '工程/站点名称': item['station'],
                   '资管名称（资管录入名称）': item['archive_name'], '资管状态': item['state'],
                   '匹配方式': 'station', '原资管录入名称': item['before']['name'],
                   '新资管录入名称': item['after']['name'], '原节点08状态': item['before']['resources'],
                   '新节点08状态': 'done'})
for item in res3['journal']:
    detail.append({'站点名称': item['site_name'], '来源工作表': '迁改', '工程/站点名称': item['station'],
                   '资管名称（资管录入名称）': '；'.join(item['names']) if item['names'] else '',
                   '资管状态': '', '匹配方式': 'station+combined' if len(item['names']) > 1 else 'note',
                   '原资管录入名称': item['before']['name'], '新资管录入名称': '；'.join(item['names']) if item['names'] else item['before']['name'],
                   '原节点08状态': item['before']['status'], '原节点08说明': item['before']['note'],
                   '新节点08状态': item['status'] or '（不变）', '新节点08说明': item['note'] or ''})
fields = list(dict.fromkeys(k for row in detail for k in row))
with (PROD / '资管录入名称更新_明细.csv').open('w', encoding='utf-8-sig', newline='') as fp:
    writer = csv.DictWriter(fp, fieldnames=fields)
    writer.writeheader()
    writer.writerows(detail)

resolved_g = {item['archive_name'] for item in res1['journal']} | {item['archive_name'] for item in res2['journal']}
resolved_g |= {n for item in res3['journal'] for n in item['names']}
resolved_g |= {n for item in res3['journal'] for n in item['notes']}
conflict = {}
for item in res2.get('excluded_conflicts') and [] or []:
    pass
# conflicts: same station mapped to different names
station_rows = {}
for r in rows:
    if r['sheet'] == '迁改':
        station_rows.setdefault(r['label'], []).append(r)
conflict_names = {r['g'] for group in station_rows.values() if len({x['g'] for x in group}) > 1 for r in group}
unresolved = [r for r in rows if r['g'] not in resolved_g]
with (PROD / '资管录入_未匹配清单.csv').open('w', encoding='utf-8-sig', newline='') as fp:
    writer = csv.DictWriter(fp, fieldnames=['来源工作表', '项目名称', '工程/站点名称', '资管名称', '资管状态', '原因'])
    writer.writeheader()
    for r in unresolved:
        reason = '同一站点名称对应多个不同资管名称，需人工确认' if r['g'] in conflict_names else '现有站点中没有匹配的记录'
        writer.writerow({'来源工作表': r['sheet'], '项目名称': r['project'], '工程/站点名称': r['label'],
                         '资管名称': r['g'], '资管状态': r['state'], '原因': reason})
print('detail', len(detail), 'resolved names', len(resolved_g), 'unresolved rows', len(unresolved))
print('sheets resolved', Counter(r['sheet'] for r in rows if r['g'] in resolved_g))
print('unresolved by sheet', Counter(r['sheet'] for r in unresolved))
