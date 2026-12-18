"""Guarded schema4 + resource-name UI release. No business value backfill or DB restore."""
import argparse
import json
import shutil
import socket
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path
from release_materials import DEV, PROD, DB, fingerprint, digest
from verify_release_materials import request

FILES = ['storage.py', 'static/app.js', 'static/styles.css', 'README.md']
UNCHANGED = ['app.py', 'materials.py', 'static/materials.js', 'static/index.html', 'desktop_launcher.pyw', '启动平台.cmd']
OUT = DEV / 'test-artifacts/resource-entry-name'
REPORT = OUT / 'deployment.json'


def rows(db, table):
    with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return [dict(r) for r in cx.execute('SELECT * FROM "' + table + '"')]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['prepare', 'install', 'verify'])
    args = parser.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    if args.mode == 'prepare':
        latest = max((DEV / p).stat().st_mtime for p in FILES[:3])
        for name in ['resource-entry-name/backend-tests.json', 'resource-entry-name/fixture.json',
                     'workflow-stages/fixture.json', 'station-materials/fixture.json',
                     'browser-validation.json', 'ledger-node-filters/fixture.json',
                     'ledger-type-problem/fixture.json', 'materials-compact/fixture.json']:
            path = DEV / 'test-artifacts' / name
            test = json.loads(path.read_text(encoding='utf-8-sig'))
            assert test['status'] == 'passed', name
            # Backend tests need only be newer than the backend, browser tests newer than UI + backend.
            minimum = (DEV / 'storage.py').stat().st_mtime if name.endswith('backend-tests.json') else latest
            assert path.stat().st_mtime >= minimum, 'Stale tests: ' + name
        boot = request('/api/bootstrap')
        assert Path(boot['meta']['db_path']).resolve() == DB and str(boot['meta']['schema_version']) == '3'
        folder = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
        assert folder.is_relative_to(PROD / 'data/backups') and (folder / 'flow.sqlite3').is_file()
        baseline = fingerprint(folder / 'flow.sqlite3')
        assert baseline == fingerprint(DB), 'Concurrent edit during backup; prepare again before stopping'
        for p in FILES:
            target = folder / 'before-resource-entry-name' / p
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(PROD / p, target)
        report = {'status': 'prepared', 'prepared_at': datetime.now().isoformat(), 'backup': str(folder),
                  'before': baseline, 'assets': {p: digest(DEV / p) for p in FILES},
                  'unchanged_runtime': {p: digest(PROD / p) for p in UNCHANGED},
                  'sites': len(boot['sites']), 'projects': len(boot['projects']),
                  'scope': 'Schema3 to4: sites.resource_entry_name nullable, no backfill. API computes explicitly labeled default from site.name. Resources/archive date inputs removed; all historical dates and statuses preserved. Independent name editor + safe copy. Ledger10 columns with leading engineering type and source-only construction company. Type/company/problem filters AND with project/node/status/keyword; full-scope counts. Compact material ledger CSS only (1360 page cap,900 table minimum,8px cell padding,4px document separators); every existing document/material/site fact retained. No type/company/problem business-value backfill, no autostart or replacement URL.'}
    else:
        report = json.loads(REPORT.read_text(encoding='utf-8'))
        assert all(digest(PROD / p) == h for p, h in report['unchanged_runtime'].items())
        if args.mode == 'install':
            assert report['status'] == 'prepared'
            try:
                with socket.create_connection(('127.0.0.1', 8766), timeout=3):
                    raise RuntimeError('Original service is still running: stop only verified desktop daemon first')
            except ConnectionRefusedError:
                pass
            assert fingerprint(DB) == report['before'], 'Concurrent user edits after backup; restart old service and prepare again, never restore DB'
            for p in FILES:
                assert digest(DEV / p) == report['assets'][p], 'Changed after tested preparation: ' + p
                shutil.copy2(DEV / p, PROD / p)
                assert digest(PROD / p) == report['assets'][p]
            report.update(status='installed', installed_at=datetime.now().isoformat())
        else:
            boot = request('/api/bootstrap')
            assert Path(boot['meta']['db_path']).resolve() == DB and str(boot['meta']['schema_version']) == '4'
            assert all(digest(PROD / p) == h for p, h in report['assets'].items())
            backup_db = Path(report['backup']) / 'flow.sqlite3'
            before, after = fingerprint(backup_db), fingerprint(DB)
            assert before.keys() == after.keys()
            for table in before:
                if table not in ('sites', 'meta'):
                    assert before[table] == after[table], 'Business table changed: ' + table
            old_sites = {r['id']: r for r in rows(backup_db, 'sites')}
            new_sites = {r['id']: r for r in rows(DB, 'sites')}
            assert old_sites.keys() == new_sites.keys()
            for sid, row in new_sites.items():
                assert row.pop('resource_entry_name') is None, 'Unexpected persisted name backfill'
                assert row == old_sites[sid], 'Existing site field changed: ' + sid
            old_meta = {r['key']: r['value'] for r in rows(backup_db, 'meta')}
            new_meta = {r['key']: r['value'] for r in rows(DB, 'meta')}
            assert str(old_meta['schema_version']) == '3' and str(new_meta.pop('schema_version')) == '4'
            old_meta.pop('schema_version')
            assert old_meta == new_meta, 'Unexpected metadata mutation'
            assert all(s['resource_entry_name_is_default'] and s['resource_entry_name'] == s['name'] for s in boot['sites'])
            with closing(sqlite3.connect(DB.as_uri() + '?mode=ro', uri=True)) as cx:
                assert cx.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
                assert list(cx.execute('PRAGMA foreign_key_check')) == []
            report.update(status='verified', verified_at=datetime.now().isoformat(), after=after,
                          old_business_values_unchanged=True, new_column_all_null=True, integrity='ok')
    REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    if args.mode == 'verify':
        (PROD / '资源录入名称与日期编辑更新.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({k: report[k] for k in ['status', 'backup', 'sites', 'projects']}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
