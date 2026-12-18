import json, re, difflib
from collections import Counter, defaultdict
from pathlib import Path
import sys
sys.path.insert(0, r'D:\DSH_workspace\日常对话\telecom-flow\tools')
from verify_release_materials import request

boot = request('/api/bootstrap')
sites = boot['sites']
projects = {p['id']: p['name'] for p in boot['projects']}
d = json.loads(Path(r'D:\DSH_workspace\日常对话\telecom-flow\test-artifacts\archive-sheet\preview.json').read_text(encoding='utf-8'))
rows = d['preview']

def norm(text):
    return re.sub(r'\s+', '', str(text or '')).strip()

def relaxed(text):
    t = norm(text)
    t = re.sub(r'[（(][^（）()]*[）)]', '', t)
    t = t.replace('(', '').replace(')', '').replace('（', '').replace('）', '')
    return t

index = defaultdict(list)
for s in sites:
    index[relaxed(s['name'])].append(s)
unmatched = [r for r in rows if not r['site_ids']]
print('unmatched rows', len(unmatched))
for r in unmatched[:20]:
    key = relaxed(r['archive_name'])
    hits = index.get(key, [])
    best = difflib.get_close_matches(key, list(index), n=2, cutoff=0.9) if not hits else []
    print('-', r['sheet'], '|', r['archive_name'][:34], '| relaxed hits', [h['id'] for h in hits][:2], '| close', [(b[:26], [x['name'] for x in index[b]][:1]) for b in best][:2])
