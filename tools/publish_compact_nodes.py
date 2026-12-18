"""Publish only compact node editor JS/CSS, never rewrite any business record."""
import json
import shutil
from datetime import datetime
from pathlib import Path
from release_materials import DEV, PROD, DB, digest, fingerprint
from verify_release_materials import request

files = ['static/app.js', 'static/styles.css']
latest = max((DEV / p).stat().st_mtime for p in files)
for p in ['workflow-stages/fixture.json', 'materials-browser/validation.json']:
    r = json.loads((DEV / 'test-artifacts' / p).read_text(encoding='utf8'))
    assert r['status'] == 'passed'
    assert datetime.fromisoformat(r['verified_at'].replace('Z', '+00:00')).timestamp() >= latest
boot = request('/api/bootstrap')
assert Path(boot['meta']['db_path']) == DB and str(boot['meta']['schema_version']) == '3'
folder = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
assert folder.is_relative_to(PROD / 'data/backups') and (folder / 'flow.sqlite3').is_file()
for file in files:
    target = folder / 'frontend-before-compact-nodes' / file
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(PROD / file, target)
materials_before = digest(PROD / 'static/materials.js')
before = fingerprint(DB)
for file in files:
    shutil.copy2(DEV / file, PROD / file)
    assert digest(DEV / file) == digest(PROD / file)
after = fingerprint(DB)
assert materials_before == digest(PROD / 'static/materials.js')
report = {'status': 'published', 'published_at': datetime.now().isoformat(), 'backup': str(folder),
          'database_unchanged': before == after, 'before': before, 'after': after,
          'assets': {p: digest(PROD / p) for p in files},
          'scope': 'Status/date/note on one row, node padding8x10px and gap4px; preserve all10 manual nodes, material associations, stored values, autosave and schema3. Static files only; no restart.'}
out = DEV / 'test-artifacts/compact-nodes'
out.mkdir(parents=True, exist_ok=True)
(out / 'deployment.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
(PROD / '流程节点紧凑布局更新.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
print(json.dumps({'status': 'published', 'backup': str(folder), 'database_unchanged': before == after}, ensure_ascii=False, indent=2))
