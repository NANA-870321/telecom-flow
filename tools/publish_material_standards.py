"""Guarded schema5 + material standard UI release. No business value rewrite happens here."""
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

FILES = ['storage.py', 'materials.py', 'app.py', 'static/materials.js', 'static/styles.css',
         'static/index.html', 'README.md']
UNCHANGED = ['static/app.js', 'desktop_launcher.pyw', '启动平台.cmd']
OUT = DEV / 'test-artifacts/material-specs'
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
        latest = max((DEV / p).stat().st_mtime for p in FILES)
        for name in ['material-specs/backend-tests.json', 'material-specs/fixture.json',
                     'materials-compact/fixture.json', 'resource-entry-name/fixture.json',
                     'ledger-type-problem/fixture.json']:
            path = DEV / 'test-artifacts' / name
            test = json.loads(path.read_text(encoding='utf-8-sig'))
            assert test['status'] == 'passed', name
            minimum = (DEV / 'storage.py').stat().st_mtime if name.endswith('backend-tests.json') else latest
            assert path.stat().st_mtime >= minimum, 'Stale tests: ' + name
        boot = request('/api/bootstrap')
        assert Path(boot['meta']['db_path']).resolve() == DB and str(boot['meta']['schema_version']) == '4'
        folder = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
        assert folder.is_relative_to(PROD / 'data/backups') and (folder / 'flow.sqlite3').is_file()
        baseline = fingerprint(folder / 'flow.sqlite3')
        assert baseline == fingerprint(DB), 'Concurrent edit during backup; prepare again'
        for p in FILES:
            target = folder / 'before-material-standards' / p
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(PROD / p, target)
        report = {'status': 'prepared', 'prepared_at': datetime.now().isoformat(), 'backup': str(folder),
                  'before': baseline, 'assets': {p: digest(DEV / p) for p in FILES},
                  'unchanged_runtime': {p: digest(PROD / p) for p in UNCHANGED},
                  'sites': len(boot['sites']), 'projects': len(boot['projects']),
                  'scope': 'Schema4 to5 adds material_specs catalog with49 standard rows only. Material ledger gains a dedicated channel column, full-width layout and auto-summed line quantity; standard catalog dialog can add/delete standards. No material line, quantity, allocation, site, node or source value is rewritten by this deployment; normalization runs separately with its own backup.'}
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
            assert fingerprint(DB) == report['before'], 'Concurrent user edits after backup; restart old service and re-prepare, never restore DB'
            for p in FILES:
                assert digest(DEV / p) == report['assets'][p], 'Changed after tested preparation: ' + p
                shutil.copy2(DEV / p, PROD / p)
                assert digest(PROD / p) == report['assets'][p]
            report.update(status='installed', installed_at=datetime.now().isoformat())
        else:
            boot = request('/api/bootstrap')
            assert Path(boot['meta']['db_path']).resolve() == DB and str(boot['meta']['schema_version']) == '5'
            assert all(digest(PROD / p) == h for p, h in report['assets'].items())
            backup_db = Path(report['backup']) / 'flow.sqlite3'
            before, after = fingerprint(backup_db), fingerprint(DB)
            assert set(after) - set(before) == {'material_specs'}
            for table in before:
                assert before[table] == after[table], 'Business table changed: ' + table
            specs = rows(DB, 'material_specs')
            assert len(specs) >= 49 and all(s['name'] and s['spec'] and s['unit'] for s in specs)
            old_meta = {r['key']: r['value'] for r in rows(backup_db, 'meta')}
            new_meta = {r['key']: r['value'] for r in rows(DB, 'meta')}
            assert str(old_meta['schema_version']) == '4' and str(new_meta.pop('schema_version')) == '5'
            old_meta.pop('schema_version')
            assert old_meta == new_meta, 'Unexpected metadata mutation'
            with closing(sqlite3.connect(DB.as_uri() + '?mode=ro', uri=True)) as cx:
                assert cx.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
                assert list(cx.execute('PRAGMA foreign_key_check')) == []
            report.update(status='verified', verified_at=datetime.now().isoformat(), after=after,
                          material_specs=len(specs), business_tables_unchanged=True, integrity='ok')
    REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    if args.mode == 'verify':
        (PROD / '物料标准与台账更新.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({k: report[k] for k in ['status', 'backup', 'sites', 'projects']}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
