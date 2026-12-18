"""Publish project/node/status ledger facets without restarting the desktop service."""
import json
import shutil
from datetime import datetime
from pathlib import Path
from release_materials import DEV, PROD, DB, digest, fingerprint
from verify_release_materials import request

files = ['static/app.js', 'static/styles.css', 'README.md']
latest = max((DEV / p).stat().st_mtime for p in files[:2])
for name in ['ledger-node-filters/fixture.json', 'workflow-stages/fixture.json',
             'station-materials/fixture.json', 'browser-validation.json', 'multiselect-validation.json']:
    p = DEV / 'test-artifacts' / name
    r = json.loads(p.read_text(encoding='utf-8-sig'))
    assert r['status'] == 'passed', name
    verified = (datetime.fromisoformat(r['verified_at'].replace('Z', '+00:00')).timestamp()
                if r.get('verified_at') else p.stat().st_mtime)
    assert verified >= latest, name
    if 'business_writes' in r:
        assert not r['business_writes'], name
boot = request('/api/bootstrap')
assert Path(boot['meta']['db_path']) == DB and str(boot['meta']['schema_version']) == '3'
folder = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
assert folder.is_relative_to(PROD / 'data/backups') and (folder / 'flow.sqlite3').is_file()
for file in files:
    target = folder / 'frontend-before-ledger-node-filters' / file
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(PROD / file, target)
unchanged = {p: digest(PROD / p) for p in ['app.py', 'storage.py', 'materials.py',
              'static/materials.js', 'desktop_launcher.pyw', '启动平台.cmd']}
before = fingerprint(DB)
for file in files:
    shutil.copy2(DEV / file, PROD / file)
    assert digest(DEV / file) == digest(PROD / file)
after = fingerprint(DB)
assert all(digest(PROD / p) == h for p, h in unchanged.items())
report = {'status': 'published', 'published_at': datetime.now().isoformat(), 'backup': str(folder),
          'database_unchanged': before == after, 'before': before, 'after': after,
          'assets': {p: digest(PROD / p) for p in files}, 'unchanged_runtime': unchanged,
          'scope': 'Read-only ledger facets project x active node x status; disjoint done/pending/unknown counts; selected-node status/date and existing eight columns. No backend/schema/runtime restart or business-data edits.'}
out = DEV / 'test-artifacts/ledger-node-filters'
(out / 'deployment.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
(PROD / '项目环节状态筛选更新.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
print(json.dumps({'status': 'published', 'backup': str(folder), 'database_unchanged': before == after}, ensure_ascii=False, indent=2))
