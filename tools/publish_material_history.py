"""Publish tested read-only source viewer; preserve prior static assets and database."""
import json
import shutil
from datetime import datetime
from uuid import uuid4
from pathlib import Path
from release_materials import DEV, PROD, digest

record = json.loads((DEV / 'test-artifacts/materials-upgrade.json').read_text(encoding='utf8'))
files = ['static/index.html', 'static/materials.js', 'static/styles.css']
for report_name in ['history-fixture-validation.json', 'materials-browser/validation.json']:
    report = json.loads((DEV / 'test-artifacts' / report_name).read_text(encoding='utf8'))
    assert report['status'] == 'passed'
    tested_at = datetime.fromisoformat(report['verified_at'].replace('Z', '+00:00')).timestamp()
    assert tested_at >= max((DEV / filename).stat().st_mtime for filename in files), 'Assets changed after browser validation'
for filename, expected in record['new_runtime'].items():
    assert digest(PROD / filename) == expected, 'Unexpected deployed asset change'
backup = Path(record['backup']) / ('before-source-viewer-' + uuid4().hex[:8])
assert backup.is_relative_to(PROD / 'data/backups') and not backup.exists()
backup.mkdir()
previous = {}
for filename in files:
    saved = backup / filename
    saved.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(PROD / filename, saved)
    previous[filename] = digest(saved)
# Markup first: the original script tolerates the new dialog until the next fresh page load.
for filename in files:
    shutil.copy2(DEV / filename, PROD / filename)
    assert digest(DEV / filename) == digest(PROD / filename)
patch = {'created_at': datetime.now().isoformat(), 'backup': str(backup), 'old_runtime': previous,
         'new_runtime': {filename: digest(PROD / filename) for filename in files},
         'note': 'Read-only307-row source history viewer. No backend/DB changes; fresh page loads use new local static assets.'}
(backup / 'patch-manifest.json').write_text(json.dumps(patch, ensure_ascii=False, indent=2), encoding='utf8')
(DEV / 'test-artifacts/materials-static-patch.json').write_text(json.dumps(patch, ensure_ascii=False, indent=2), encoding='utf8')
print(json.dumps(patch, ensure_ascii=False, indent=2))
