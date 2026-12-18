"""Guarded release: single/bulk deletion for site records and material documents."""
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

FILES = ['storage.py', 'materials.py', 'app.py', 'static/app.js', 'static/app-icons.js', 'static/materials.js',
         'static/memos.js', 'static/index.html', 'static/styles.css', 'README.md']
UNCHANGED = ['desktop_launcher.pyw', '启动平台.cmd']
OUT = DEV / 'test-artifacts/deletion'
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
        latest_static = max((DEV / p).stat().st_mtime for p in FILES if str(p).startswith('static/'))
        for name in ['deletion/backend-tests.json', 'deletion/fixture.json', 'sorting/fixture.json', 'import-sites/backend-tests.json', 'import-sites/ui.json', 'reminder-rules-edit/backend-tests.json', 'reminder-rules-edit/ui.json', 'search-ime/ui.json', 'external-allocations/backend-tests.json', 'external-allocations/ui.json', 'dispatch-date/backend-tests.json', 'dispatch-date/ui.json', 'bulk-edit/backend-tests.json', 'bulk-edit/ui.json', 'bulk-node-status/backend-tests.json', 'material-name-picker/ui.json', 'material-import/backend-tests.json', 'material-import/ui.json', 'material-export/ui.json', 'pms-save/ui.json', 'close-failed-save/ui.json', 'delete-unsaved/ui.json', 'reminders-edit/backend-tests.json', 'site-column-resize/ui.json', 'sticky-headers/ui.json', 'actual-filter/ui.json', 'dashboard/ui.json', 'completion-inline/ui.json', 'computed-due/ui.json', 'drawer-nav/ui.json', 'reminder-overdue/ui.json', 'dashboard-layout/ui.json', 'saved-views/ui.json', 'project-detail/ui.json', 'export-filtered/ui.json', 'material-usage/ui.json', 'usage-report/ui.json', 'usage-column-resize/ui.json', 'site-views/ui.json', 'chart-types/ui.json', 'design-page/ui.json', 'global-search/ui.json', 'daily-summary/ui.json', 'site-page/ui.json', 'material-receipt-dates/ui.json', 'design-change/backend-tests.json', 'design-change/ui.json',
                     'material-specs/fixture.json', 'materials-compact/fixture.json', 'node-date/ui.json',
                     'resource-entry-name/fixture.json', 'ledger-type-problem/fixture.json', 'optimizations/ui.json', 'focus/ui.json', 'backup-restore/ui.json', 'credentials/ui.json', 'memos/ui.json', 'ai/ui.json', 'material-edit-scroll/ui.json']:
            path = DEV / 'test-artifacts' / name
            test = json.loads(path.read_text(encoding='utf-8-sig'))
            assert test['status'] == 'passed', name
            minimum = max((DEV / f).stat().st_mtime for f in ('storage.py', 'materials.py', 'app.py')) if name.endswith('backend-tests.json') else latest_static
            assert path.stat().st_mtime >= minimum, 'Stale tests: ' + name
        boot = request('/api/bootstrap')
        assert Path(boot['meta']['db_path']).resolve() == DB and str(boot['meta']['schema_version']) == '5'
        folder = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
        assert folder.is_relative_to(PROD / 'data/backups') and (folder / 'flow.sqlite3').is_file()
        baseline = fingerprint(folder / 'flow.sqlite3')
        assert baseline == fingerprint(DB), 'Concurrent edit during backup; prepare again'
        for p in FILES:
            target = folder / 'before-deletion' / p
            target.parent.mkdir(parents=True, exist_ok=True)
            if (PROD / p).exists():
                shutil.copy2(PROD / p, target)
        report = {'status': 'prepared', 'prepared_at': datetime.now().isoformat(), 'backup': str(folder),
                  'before': baseline, 'assets': {p: digest(DEV / p) for p in FILES},
                  'unchanged_runtime': {p: digest(PROD / p) for p in UNCHANGED},
                  'sites': len(boot['sites']), 'projects': len(boot['projects']),
                  'scope': 'Adds guarded single/bulk deletion for sites (blocked while material allocations reference them; cascades nodes, source records and attachment files) and for material documents (cascades lines, allocations, links, raw-record references; keeps ownership tombstones). Every deletion creates a native backup first. No existing business value is rewritten by deployment.'}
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
            assert fingerprint(DB) == report['before'], 'Concurrent user edits after backup; restart old service and re-prepare'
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
            assert before == after, 'Database changed during a non-destructive deployment'
            with closing(sqlite3.connect(DB.as_uri() + '?mode=ro', uri=True)) as cx:
                assert cx.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
                assert list(cx.execute('PRAGMA foreign_key_check')) == []
            report.update(status='verified', verified_at=datetime.now().isoformat(), after=after,
                          database_unchanged=True)
    REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    if args.mode == 'verify':
        (PROD / '删除功能更新.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({k: report[k] for k in ['status', 'backup', 'sites', 'projects']}, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
