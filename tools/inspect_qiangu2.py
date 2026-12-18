import re, difflib, json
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
ws = wb['迁改']
rows = list(ws.iter_rows(values_only=True))
h = [norm(c) for c in rows[0]]
ix = {name: h.index(name) for name in ('项目名称', '站点名称', '资管名称', '资管')}
print('name | entry_eq_g | best_site | ratio | site_entry')
for r in rows[1:]:
    g = norm(r[ix['资管名称']])
    if not g: continue
    station = norm(r[ix['站点名称']])
    best, ratio = None, 0
    for s in sites:
        for key in (core(s['name']), core(station)):
            pass
        d = difflib.SequenceMatcher(None, core(s['name']), core(station)).ratio()
        if d > ratio:
            best, ratio = s, d
    same = best and best.get('resource_entry_name') == g
    flag = 'OK' if same else 'CHECK'
    print(flag, '|', station[:30], '|', g[:34], '|', (best['name'][:26] if best else ''), '|', round(ratio, 2),
          '|', (best.get('resource_entry_name') or '')[:30], '| default', best and best.get('resource_entry_name_is_default'))
