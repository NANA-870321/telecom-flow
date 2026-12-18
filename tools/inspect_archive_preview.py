import json
from collections import Counter
from pathlib import Path

p = Path(r'D:\DSH_workspace\日常对话\telecom-flow\test-artifacts\archive-sheet\preview.json')
d = json.loads(p.read_text(encoding='utf-8'))
print('rows', d['rows'], 'matched', d['matched'], 'ambiguous', d['ambiguous'], 'unmatched', d['unmatched'])
rows = d['preview']
matched = [r for r in rows if r['site_ids']]
print('states', Counter(r['archive_state'] for r in matched))
print('sheets', Counter(r['sheet'] for r in rows))
print('--- unmatched samples ---')
for r in [x for x in rows if not x['site_ids']][:10]:
    print(r['sheet'], '|', r['short'], '|', r['archive_name'][:40], '|', r['archive_state'])
print('--- ambiguous samples ---')
amb = [x for x in rows if len(x['site_ids']) > 1]
for r in amb[:8]:
    print(r['sheet'], '|', r['short'], '|', len(r['site_ids']), [s['name'][:30] for s in r.get('sites', [])][:3])
print('--- fuzzy vs exact ---')
print(Counter(r['match'] for r in matched))
