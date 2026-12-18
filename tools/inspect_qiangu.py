import json, re, difflib
import sys
sys.path.insert(0, r'D:\DSH_workspace\日常对话\telecom-flow\tools')
from verify_release_materials import request
import openpyxl

def norm(t): return re.sub(r'\s+', '', str(t or '')).strip()
def core(t):
    t = norm(t)
    t = re.sub(r'[（(][^（）()]*[）)]', '', t)
    for w in ('光缆', '迁改', '接入单位工程', '接入工程', '单位工程', '工程'):
        t = t.replace(w, '')
    return t

boot = request('/api/bootstrap')
sites = boot['sites']
wb = openpyxl.load_workbook(r'C:\Users\Administrator\Downloads\工程明细.xlsx', read_only=True, data_only=True)

# sites whose entry name is custom
custom = [s for s in sites if not s.get('resource_entry_name_is_default', True)]
print('custom entry sites', len(custom))

ws = wb['迁改']
rows = list(ws.iter_rows(values_only=True))
h = [norm(c) for c in rows[0]]
ix = {name: h.index(name) for name in ('项目名称', '站点名称', '资管名称', '资管') if name in h}
print('columns', ix)
qrows = []
for r in rows[1:]:
    g = norm(r[ix['资管名称']])
    if not g: continue
    qrows.append({'project': norm(r[ix['项目名称']]), 'station': norm(r[ix.get('站点名称', 0)]), 'g': g,
                  'state': norm(r[ix['资管']])})
print('迁改 rows with 资管名称', len(qrows))
assigned = [s for s in custom if any(s['resource_entry_name'] == q['g'] for q in qrows)]
print('assigned to 迁改 G values', len(assigned))
for s in assigned:
    row = next(q for q in qrows if q['g'] == s['resource_entry_name'])
    ok_p = row['project'] in s.get('project_name', '') or True
    ratio = difflib.SequenceMatcher(None, core(s['name']), core(row['station'] or row['g'])).ratio()
    print(' -', s['name'][:36], '=>', s['resource_entry_name'][:36], '| station:', row['station'][:20], '| ratio', round(ratio, 2), '| state', row['state'])
