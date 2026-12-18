"""Publish compact station allocations UI without touching persisted business facts."""
import json
import shutil
from datetime import datetime
from pathlib import Path
from release_materials import DEV, PROD, DB, digest, fingerprint
from verify_release_materials import request

files = ['static/app.js', 'static/materials.js', 'static/styles.css']
last_change = max((DEV / file).stat().st_mtime for file in files)
for relative in ['test-artifacts/station-materials/fixture.json', 'test-artifacts/materials-browser/validation.json']:
    report = json.loads((DEV / relative).read_text(encoding='utf8'))
    assert report['status'] == 'passed', relative
    assert datetime.fromisoformat(report['verified_at'].replace('Z', '+00:00')).timestamp() >= last_change, relative
boot = request('/api/bootstrap')
assert boot['meta']['db_path'].replace('\\', '/').lower() == str(DB).replace('\\', '/').lower()
backup = request('/api/backup', 'POST', {}, boot['token'])
folder = Path(backup['path']).resolve()
assert folder.is_relative_to(PROD / 'data/backups') and (folder / 'flow.sqlite3').is_file()
old = {}
for file in files:
    saved = folder / 'frontend-before-station-materials' / file
    saved.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(PROD / file, saved)
    old[file] = digest(saved)
before = fingerprint(DB)
for file in files:
    shutil.copy2(DEV / file, PROD / file)
    assert digest(DEV / file) == digest(PROD / file)
after = fingerprint(DB)
result = {'status': 'published', 'published_at': datetime.now().isoformat(), 'url': 'http://127.0.0.1:8766',
          'backup': str(folder), 'old_assets': old, 'new_assets': {f: digest(PROD / f) for f in files},
          'database_unchanged_during_copy': before == after, 'before': before, 'after': after,
          'scope': 'Three static assets only; no backend/schema/seed replay or service restart.',
          'display_rule': 'At node07 show explicit site allocation rows sorted by valid document date newest first, unknown dates last. Manual node settings and classification summaries remain collapsed. Physical/writeoff/status/unit remain distinct.'}
(DEV / 'test-artifacts/station-materials/deployment.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
(PROD / '站点物资明细显示更新.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
print(json.dumps({'status': 'published', 'backup': str(folder), 'database_unchanged': before == after}, ensure_ascii=False, indent=2))
