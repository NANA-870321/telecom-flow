"""Prepare or verify windowless launcher deployment; never rewrite business records."""
import argparse
import json
import shutil
from datetime import datetime
from pathlib import Path
from release_materials import DEV, PROD, DB, digest, fingerprint
from verify_release_materials import request

parser = argparse.ArgumentParser()
parser.add_argument('mode', choices=['prepare', 'verify'])
parser.add_argument('--shortcut', type=Path)
args = parser.parse_args()
out = DEV / 'test-artifacts/windowless-launcher'
out.mkdir(parents=True, exist_ok=True)
state_file = out / 'deployment.json'
files = ['desktop_launcher.pyw', '启动平台.cmd', 'README.md']
if args.mode == 'prepare':
    boot = request('/api/bootstrap')
    assert Path(boot['meta']['db_path']) == DB and str(boot['meta']['schema_version']) == '3'
    shortcut = args.shortcut.resolve()
    assert shortcut.name == '通信工程流程管理平台.lnk' and shortcut.is_file()
    folder = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
    assert folder.is_relative_to(PROD / 'data/backups') and (folder / 'flow.sqlite3').is_file()
    old = folder / 'before-windowless-launcher'
    old.mkdir()
    for file in files:
        if (PROD / file).exists():
            shutil.copy2(PROD / file, old / file)
    shutil.copy2(shortcut, old / shortcut.name)
    unchanged = {p: digest(PROD / p) for p in ['app.py', 'storage.py', 'materials.py', 'static/app.js', 'static/styles.css', 'static/materials.js', 'static/index.html']}
    before = fingerprint(DB)
    for file in files:
        shutil.copy2(DEV / file, PROD / file)
        assert digest(DEV / file) == digest(PROD / file)
    report = {'status': 'prepared', 'prepared_at': datetime.now().isoformat(), 'backup': str(folder),
              'shortcut': str(shortcut), 'before': before, 'unchanged_runtime': unchanged,
              'assets': {p: digest(PROD / p) for p in files},
              'scope': 'Windowless pythonw desktop launcher only. No frontend/backend/schema changes, no autostart/task. Original database and URL8766 preserved.'}
else:
    report = json.loads(state_file.read_text(encoding='utf8'))
    boot = request('/api/bootstrap')
    assert Path(boot['meta']['db_path']) == DB and str(boot['meta']['schema_version']) == '3'
    assert all(digest(PROD / p) == h for p, h in report['unchanged_runtime'].items())
    assert all(digest(PROD / p) == h for p, h in report['assets'].items())
    after = fingerprint(DB)
    report.update(status='verified', verified_at=datetime.now().isoformat(), after=after,
                  database_unchanged=report['before'] == after,
                  sites=len(boot['sites']), projects=len(boot['projects']))
state_file.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
(PROD / '无窗口后台启动更新.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
print(json.dumps({k: v for k, v in report.items() if k in ['status', 'backup', 'database_unchanged', 'sites', 'projects']}, ensure_ascii=False, indent=2))
