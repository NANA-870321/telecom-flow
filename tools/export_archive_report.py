import csv
import json
from pathlib import Path

OUT = Path(r'D:\DSH_workspace\通信工程流程管理平台')
report = json.loads(Path(r'D:\DSH_workspace\日常对话\telecom-flow\test-artifacts\archive-sheet\apply.json').read_text(encoding='utf-8'))
preview = json.loads(Path(r'D:\DSH_workspace\日常对话\telecom-flow\test-artifacts\archive-sheet\preview.json').read_text(encoding='utf-8'))
plan = {p['site_id']: p for p in preview['plan']}

rows = []
for item in report['journal']:
    source = plan.get(item['site_id'], {})
    rows.append({'站点名称': item['site_name'], '项目归属': source.get('project', ''),
                 '来源工作表': source.get('sheet', ''), '工程（短名）': source.get('short', ''),
                 '资管名称（写入归档备注）': source.get('archive_name', ''), '资管状态': source.get('archive_state', ''),
                 '匹配方式': item['match'], '原归档状态': item['before']['status'], '新归档状态': item['after']['status'],
                 '原归档备注': item['before']['note'], '新归档备注': item['after']['note']})
with (OUT / '归档更新_明细.csv').open('w', encoding='utf-8-sig', newline='') as fp:
    writer = csv.DictWriter(fp, fieldnames=list(rows[0]))
    writer.writeheader()
    writer.writerows(rows)

unresolved = preview['unresolved_list']
with (OUT / '归档更新_未匹配清单.csv').open('w', encoding='utf-8-sig', newline='') as fp:
    writer = csv.DictWriter(fp, fieldnames=['来源工作表', '项目名称', '工程（短名）', '资管名称', '资管状态', '原因'])
    writer.writeheader()
    for item in unresolved:
        writer.writerow({'来源工作表': item['sheet'], '项目名称': item['project'], '工程（短名）': item['short'],
                         '资管名称': item['archive_name'], '资管状态': item['archive_state'], '原因': item['reason']})
from collections import Counter
print('detail rows', len(rows), 'unresolved', len(unresolved))
print('new status', Counter(r['新归档状态'] for r in rows))
print('match', Counter(r['匹配方式'] for r in rows))
