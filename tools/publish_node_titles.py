"""CSS-only node-title emphasis; preserve database, scripts and running backend."""
import json
import shutil
from datetime import datetime
from pathlib import Path
from release_materials import DEV, PROD, DB, digest, fingerprint
from verify_release_materials import request

file = 'static/styles.css'
for name in ['workflow-stages/fixture.json', 'station-materials/fixture.json']:
    r = json.loads((DEV / 'test-artifacts' / name).read_text(encoding='utf8'))
    assert r['status'] == 'passed' and not r['business_writes']
    assert datetime.fromisoformat(r['verified_at'].replace('Z', '+00:00')).timestamp() >= (DEV / file).stat().st_mtime
boot = request('/api/bootstrap')
assert Path(boot['meta']['db_path']) == DB and str(boot['meta']['schema_version']) == '3'
folder = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
assert folder.is_relative_to(PROD / 'data/backups') and (folder / 'flow.sqlite3').is_file()
old = folder / 'frontend-before-node-titles' / file
old.parent.mkdir(parents=True, exist_ok=True)
shutil.copy2(PROD / file, old)
unchanged = {p: digest(PROD / p) for p in ['app.py', 'storage.py', 'materials.py', 'static/app.js', 'static/materials.js']}
before = fingerprint(DB)
shutil.copy2(DEV / file, PROD / file)
assert digest(DEV / file) == digest(PROD / file)
after = fingerprint(DB)
assert all(digest(PROD / p) == h for p, h in unchanged.items())
report = {'status': 'published', 'published_at': datetime.now().isoformat(), 'backup': str(folder),
          'database_unchanged': before == after, 'before': before, 'after': after,
          'old_css': digest(old), 'new_css': digest(PROD / file), 'unchanged_runtime': unchanged,
          'scope': 'Only node title CSS:14px bold dark blue names,3px accent and18px numbered chips; original compact rows and18px heading height preserved. No JS/backend/schema change or restart.'}
out = DEV / 'test-artifacts/node-titles'
out.mkdir(parents=True, exist_ok=True)
(out / 'deployment.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
(PROD / '节点名称显示强化更新.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
print(json.dumps({'status': 'published', 'backup': str(folder), 'database_unchanged': before == after}, ensure_ascii=False, indent=2))
