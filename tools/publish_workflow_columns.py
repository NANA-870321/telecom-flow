"""Publish only tested site-ledger JS/CSS; preserve all actual business facts."""
import json
import shutil
from datetime import datetime
from release_materials import DEV, PROD, DB, digest, fingerprint
from verify_release_materials import request

files = ['static/app.js', 'static/styles.css']
report = json.loads((DEV / 'test-artifacts/workflow-stages/fixture.json').read_text(encoding='utf8'))
assert report['status'] == 'passed' and not report['business_writes']
last_change = max((DEV / name).stat().st_mtime for name in files)
assert datetime.fromisoformat(report['verified_at'].replace('Z', '+00:00')).timestamp() >= last_change
regression = json.loads((DEV / 'test-artifacts/materials-browser/validation.json').read_text(encoding='utf8'))
assert regression['status'] == 'passed' and datetime.fromisoformat(regression['verified_at'].replace('Z', '+00:00')).timestamp() >= last_change
boot = request('/api/bootstrap')
assert boot['meta']['db_path'].replace('\\', '/').lower() == str(DB).replace('\\', '/').lower()
backup = request('/api/backup', 'POST', {}, boot['token'])
from pathlib import Path
folder = Path(backup['path']).resolve()
assert folder.is_relative_to(PROD / 'data/backups') and (folder / 'flow.sqlite3').is_file()
old = {}
for name in files:
    saved = folder / 'frontend-before-workflow-columns' / name
    saved.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(PROD / name, saved)
    old[name] = digest(saved)
materials_hash = digest(PROD / 'static/materials.js')
before = fingerprint(DB)
for name in files:
    shutil.copy2(DEV / name, PROD / name)
    assert digest(DEV / name) == digest(PROD / name)
after = fingerprint(DB)
assert materials_hash == digest(PROD / 'static/materials.js')
result = {'status': 'published', 'published_at': datetime.now().isoformat(), 'url': 'http://127.0.0.1:8766',
          'database_backup': str(folder), 'old_assets': old, 'new_assets': {name: digest(PROD / name) for name in files},
          'database_unchanged_during_copy': before == after, 'before': before, 'after': after,
          'materials_module_unchanged': True,
          'display_rule': 'First non-done node independently in main/resources; when all done show completed terminal node; unknown remains distinct.',
          'note': 'Only two static files copied; no server restart, source replay, node-status writes, new fields or workflow changes.'}
(DEV / 'test-artifacts/workflow-stages/deployment.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
(PROD / '站点当前节点显示更新.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
print(json.dumps({'status': result['status'], 'backup': str(folder), 'database_unchanged': before == after}, ensure_ascii=False, indent=2))
