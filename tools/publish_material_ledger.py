"""Back up current production data/assets, then publish only the tested ledger JS/CSS."""
import json
import shutil
from pathlib import Path
from datetime import datetime
from release_materials import DEV, PROD, DB, digest, fingerprint
from verify_release_materials import request

files = ['static/materials.js', 'static/styles.css']
report = json.loads((DEV / 'test-artifacts/materials-ledger/fixture.json').read_text(encoding='utf8'))
assert report['status'] == 'passed' and not report['business_writes']
tested_at = datetime.fromisoformat(report['verified_at'].replace('Z', '+00:00')).timestamp()
assert tested_at >= max((DEV / name).stat().st_mtime for name in files), 'Files changed after test'
regression = json.loads((DEV / 'test-artifacts/materials-browser/validation.json').read_text(encoding='utf8'))
assert regression['status'] == 'passed' and datetime.fromisoformat(regression['verified_at'].replace('Z', '+00:00')).timestamp() >= max((DEV / name).stat().st_mtime for name in files)
boot = request('/api/bootstrap')
assert Path(boot['meta']['db_path']).resolve() == DB and str(boot['meta']['schema_version']) == '2'
backup = request('/api/backup', 'POST', {}, boot['token'])
folder = Path(backup['path']).resolve()
assert folder.is_relative_to(PROD / 'data/backups') and (folder / 'flow.sqlite3').is_file()
old = {}
for name in files:
    saved = folder / 'frontend-before-ledger' / name
    saved.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(PROD / name, saved)
    old[name] = digest(saved)
    assert old[name] == digest(PROD / name)
before = fingerprint(DB)
for name in files:
    shutil.copy2(DEV / name, PROD / name)
    assert digest(DEV / name) == digest(PROD / name)
after = fingerprint(DB)
result = {'status': 'published', 'published_at': datetime.now().isoformat(), 'url': 'http://127.0.0.1:8766',
          'database_backup': str(folder), 'old_assets': old, 'new_assets': {name: digest(PROD / name) for name in files},
          'database_unchanged_during_static_copy': before == after,
          'database_before': before, 'database_after': after,
          'note': 'Only JS/CSS copied. No server restart, SQL writes, source import, changes to quantities/statuses/bindings or old seed replay. Supported API backup created beforehand.'}
(DEV / 'test-artifacts/materials-ledger/deployment.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
(PROD / '物资台账显示更新.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
print(json.dumps({'status': result['status'], 'backup': str(folder), 'database_unchanged': before == after, 'new_assets': result['new_assets']}, ensure_ascii=False, indent=2))
