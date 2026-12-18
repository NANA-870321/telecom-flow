import re, json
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
pools = {}
for s in sites:
    pools.setdefault(norm(s['name']), []).append(s)
    pools.setdefault(core(s['name']), []).append(s)

wb = openpyxl.load_workbook(r'C:\Users\Administrator\Downloads\工程明细.xlsx', read_only=True, data_only=True)
ws = wb['迁改']
rows = list(ws.iter_rows(values_only=True))
h = [norm(c) for c in rows[0]]
ix = {name: h.index(name) for name in ('项目名称', '站点名称', '资管名称', '资管')}
data = []
for r in rows[1:]:
    g = norm(r[ix['资管名称']])
    if not g: continue
    station = norm(r[ix['站点名称']])
    state = norm(r[ix['资管']])
    note_like = ('无法' in g) or ('系统' in g) or ('接头盒' in g)
    cands = {s['id']: s for s in (pools.get(norm(station)) or pools.get(core(station)) or [])}
    data.append({'station': station, 'g': g, 'state': state, 'note_like': note_like,
                 'sites': [{'id': s['id'], 'name': s['name']} for s in cands.values()]})
by_station = {}
for d in data:
    by_station.setdefault(d['station'], []).append(d)
print('rows', len(data))
print('--- note-like rows ---')
for d in data:
    if d['note_like']:
        print(' *', d['station'][:34], '|', d['g'], '|', d['state'], '| sites', [s['name'][:20] for s in d['sites']])
print('--- stations with multiple distinct non-note names ---')
for station, group in by_station.items():
    names = {d['g'] for d in group if not d['note_like']}
    if len(names) > 1:
        print(' #', station, '|', names, '| sites', [s['name'] for d in group for s in d['sites']])
        for d in group:
            print('    -', d['g'], '|', d['state'], '| note', d['note_like'])
json.dump(data, open(r'D:\DSH_workspace\日常对话\telecom-flow\test-artifacts\archive-sheet\qiangu-special.json','w',encoding='utf-8'), ensure_ascii=False, indent=2)
