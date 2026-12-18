"""Retire installation from active UI only; preserve legacy nodes and the original server."""
import json
import shutil
from datetime import datetime
from pathlib import Path
from release_materials import DEV, PROD, DB, digest, fingerprint
from verify_release_materials import request

files = ['static/app.js', 'README.md']
latest = (DEV / 'static/app.js').stat().st_mtime
for name in ['workflow-stages/fixture.json', 'station-materials/fixture.json', 'browser-validation.json', 'materials-browser/validation.json']:
    p = DEV / 'test-artifacts' / name
    r = json.loads(p.read_text(encoding='utf8'))
    assert r['status'] == 'passed'
    verified = (datetime.fromisoformat(r['verified_at'].replace('Z', '+00:00')).timestamp()
                if r.get('verified_at') else p.stat().st_mtime)
    assert verified >= latest, name
boot = request('/api/bootstrap')
assert Path(boot['meta']['db_path']) == DB and str(boot['meta']['schema_version']) == '3'
assert 'installation' in {n['id'] for n in boot['nodes']}, 'Legacy API must remain intact'
folder = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
assert folder.is_relative_to(PROD / 'data/backups') and (folder / 'flow.sqlite3').is_file()
for file in files:
    target = folder / 'frontend-before-retire-installation' / file
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(PROD / file, target)
unchanged = {p: digest(PROD / p) for p in ['app.py', 'storage.py', 'materials.py', 'static/styles.css', 'static/materials.js', '启动平台.cmd']}
before = fingerprint(DB)
for file in files:
    shutil.copy2(DEV / file, PROD / file)
    assert digest(DEV / file) == digest(PROD / file)
after = fingerprint(DB)
assert all(digest(PROD / p) == h for p, h in unchanged.items())
report = {'status': 'published', 'published_at': datetime.now().isoformat(), 'backup': str(folder),
          'database_unchanged': before == after, 'before': before, 'after': after,
          'assets': {p: digest(PROD / p) for p in files}, 'unchanged_runtime': unchanged,
          'scope': 'Nine active UI nodes: remove installation editor/matrix/counters/reminders/new attachment option, renumber resources08/archive09. Keep ALL legacy node rows and values, attachments, API, full-history CSV, schema3 and original8766 process. No restart.'}
out = DEV / 'test-artifacts/retire-installation'
out.mkdir(parents=True, exist_ok=True)
(out / 'deployment.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
(PROD / '安装单流程移除更新.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
print(json.dumps({'status': 'published', 'backup': str(folder), 'database_unchanged': before == after}, ensure_ascii=False, indent=2))
