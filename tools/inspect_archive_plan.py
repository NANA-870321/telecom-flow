import json
from collections import Counter
from pathlib import Path

d = json.loads(Path(r'D:\DSH_workspace\日常对话\telecom-flow\test-artifacts\archive-sheet\preview.json').read_text(encoding='utf-8'))
plan = d['plan']
unresolved = d['unresolved_list']
print('matched', len(plan), 'changes', d['changes'], 'unresolved', len(unresolved))
print('match tiers', Counter(p['match'] for p in plan))
print('target', Counter(p['target_status'] for p in plan))
mismatch = [p for p in plan if p['sheet_project'] and p['sheet_project'] not in p['project'] and p['project'] not in p['sheet_project']]
print('project mismatches', len(mismatch))
for p in mismatch[:10]:
    print(' -', p['match'], p['site_name'], '| sheet:', p['sheet_project'], '| ours:', p['project'])
print('--- sample plan ---')
for p in plan[:8]:
    print(p['match'], p['target_status'], p['site_name'][:36], '| note<-', p['archive_name'][:30], '| old', p['current']['status'], p['current']['note'][:16])
print('--- unresolved reasons ---')
print(Counter(u['reason'][:20] for u in unresolved))
print('--- unresolved samples ---')
for u in unresolved[:10]:
    print(u['sheet'], '|', u['archive_name'][:36], '|', u['archive_state'], '|', u['reason'][:24])
