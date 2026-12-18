"""Global sanity check: every custom 资管录入名称 should correspond to a sheet row whose
station/工程 resembles the site's own name."""
import re
import difflib
import sys
import openpyxl
sys.path.insert(0, r'D:\DSH_workspace\日常对话\telecom-flow\tools')
from verify_release_materials import request


def norm(t): return re.sub(r'\s+', '', str(t or '')).strip()


def core(t):
    t = norm(t)
    t = re.sub(r'[（(][^（）()]*[）)]', '', t)
    for w in ('光缆', '迁改', '接入单位工程', '接入工程', '单位工程', '工程'):
        t = t.replace(w, '')
    return t


boot = request('/api/bootstrap')
custom = [s for s in boot['sites'] if not s.get('resource_entry_name_is_default', True)]
wb = openpyxl.load_workbook(r'C:\Users\Administrator\Downloads\工程明细.xlsx', read_only=True, data_only=True)
rows = []
for ws in wb.worksheets:
    data = list(ws.iter_rows(values_only=True))
    header = [norm(c) for c in data[0]]
    idx = {name: header.index(name) for name in ('工程', '站点名称', '资管名称') if name in header}
    for row in data[1:]:
        g = norm(row[idx['资管名称']]) if '资管名称' in idx else ''
        if not g:
            continue
        label = norm(row[idx['站点名称']]) if '站点名称' in idx else ''
        if not label and '工程' in idx:
            label = norm(row[idx['工程']])
        rows.append({'sheet': ws.title, 'g': g, 'label': label})
by_g = {}
for r in rows:
    by_g.setdefault(r['g'], []).append(r)
flagged = []
for s in custom:
    key = s['resource_entry_name']
    match = by_g.get(key)
    if not match:
        flagged.append((s, None, 0))
        continue
    ratio = max(difflib.SequenceMatcher(None, core(s['name']), core(m['label'])).ratio() for m in match)
    if ratio < 0.55:
        flagged.append((s, match[0], ratio))
print('custom', len(custom), 'flagged', len(flagged))
for s, m, ratio in flagged[:20]:
    print(' -', s['name'][:36], '=>', s['resource_entry_name'][:36], '| sheet label:', (m['label'][:24] if m else 'NOT-IN-SHEET'), '| ratio', round(ratio, 2))
