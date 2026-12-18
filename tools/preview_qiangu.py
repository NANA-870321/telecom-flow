import re, json, difflib
import sys
sys.path.insert(0, r'D:\DSH_workspace\日常对话\telecom-flow\tools')
from verify_release_materials import request
import openpyxl

def norm(t): return re.sub(r'\s+', '', str(t or '')).strip()
def core(t):
    t = norm(t)
    t = re.sub(r'[（(][^（）()]*[）)]', '', t)
    return t

boot = request('/api/bootstrap')
sites = boot['sites']
projects = {p['id']: p['name'] for p in boot['projects']}
wb = openpyxl.load_workbook(r'C:\Users\Administrator\Downloads\工程明细.xlsx', read_only=True, data_only=True)
ws = wb['迁改']
rows = list(ws.iter_rows(values_only=True))
h = [norm(c) for c in rows[0]]
ix = {name: h.index(name) for name in ('项目名称', '站点名称', '资管名称', '资管')}

pools = {}
for s in sites:
    pools.setdefault(norm(s['name']), []).append(s)
    pools.setdefault(core(s['name']), []).append(s)

plan, issues = [], []
for r in rows[1:]:
    g = norm(r[ix['资管名称']])
    if not g or ('无法' in g) or ('系统' in g):
        continue
    station = norm(r[ix['站点名称']])
    project = norm(r[ix['项目名称']])
    cands = pools.get(norm(station)) or pools.get(core(station)) or []
    uniq = {s['id']: s for s in cands}
    if len(uniq) == 1:
        s = next(iter(uniq.values()))
        proj = projects.get(s['project_id'], '')
        plan.append({'site_id': s['id'], 'site_name': s['name'], 'project': proj,
                     'sheet_project': project, 'station': station, 'archive_name': g,
                     'state': norm(r[ix['资管']]), 'current': s.get('resource_entry_name') or '',
                     'current_default': s.get('resource_entry_name_is_default', True)})
    elif len(uniq) > 1:
        issues.append({'station': station, 'archive_name': g, 'reason': '同名站点 %d 个' % len(uniq),
                       'candidates': [s['name'] for s in uniq.values()][:4]})
    else:
        issues.append({'station': station, 'archive_name': g, 'reason': '没有同名站点'})
seen = {}
for p in plan:
    seen.setdefault(p['site_id'], []).append(p)
conflicts = [v for v in seen.values() if len(v) > 1]
print('plan', len(plan), 'unique sites', len(seen), 'issues', len(issues), 'conflicts', len(conflicts))
for p in plan:
    if p['current'] != p['archive_name']:
        print(' -', p['site_name'][:34], '| cur:', p['current'][:22], '| G:', p['archive_name'][:30], '| proj', p['sheet_project'][:16])
print('issues:')
for i in issues[:30]:
    print(' *', i['reason'], '|', i['station'][:30], '|', i['archive_name'][:30])
JSON = r'D:\DSH_workspace\日常对话\telecom-flow\test-artifacts\archive-sheet\qiangu-preview.json'
open(JSON, 'w', encoding='utf-8').write(json.dumps({'plan': plan, 'issues': issues}, ensure_ascii=False, indent=2))
print('saved', JSON)
