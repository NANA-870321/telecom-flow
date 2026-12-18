"""Three guarded phases: prepare live backup; install after owned8766 stop; verify after restart."""
import hashlib
import json
import shutil
import socket
import sqlite3
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path
from release_materials import DEV, PROD, DB, digest
from verify_release_materials import request

FILES = ['storage.py', 'static/app.js', 'static/styles.css']
REPORT = DEV / 'test-artifacts/problem-columns/deployment.json'


def save(report):
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')


def fresh_tests():
    latest = max((DEV / p).stat().st_mtime for p in FILES)
    for p in ['problem-columns/fixture.json', 'materials-browser/validation.json',
              'workflow-stages/fixture.json', 'station-materials/fixture.json',
              'problem-columns/python-validation.json']:
        report = json.loads((DEV / 'test-artifacts' / p).read_text(encoding='utf-8-sig'))
        assert report['status'] == 'passed', p
        assert datetime.fromisoformat(report['verified_at'].replace('Z', '+00:00')).timestamp() >= latest, p


def projection(db, columns=None):
    with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)) as cx:
        cx.execute('BEGIN')
        names = [r[0] for r in cx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
        actual = {n: [r[1] for r in cx.execute('PRAGMA table_info("' + n.replace('"', '""') + '")')] for n in names}
        if columns is not None:
            assert set(columns) == set(actual), 'Unexpected business table change'
            for n in names:
                assert set(actual[n]) == set(columns[n]) | ({'problem_status'} if n == 'sites' else set()), n
        else:
            columns = actual
        result = {}
        for name, fields in columns.items():
            quoted = ','.join('"' + f.replace('"', '""') + '"' for f in fields)
            sql = 'SELECT ' + quoted + ' FROM "' + name.replace('"', '""') + '"'
            if name == 'meta':
                sql += " WHERE key != 'schema_version'"
            rows = sorted(json.dumps(list(r), ensure_ascii=False, separators=(',', ':'), default=lambda x: {'blob_hex': x.hex()} if isinstance(x, bytes) else str(x)) for r in cx.execute(sql))
            result[name] = {'rows': len(rows), 'sha256': hashlib.sha256('\n'.join(rows).encode('utf8')).hexdigest()}
        return columns, result


def main(stage):
    assert PROD == Path(r'D:\DSH_workspace\通信工程流程管理平台')
    if stage == 'prepare':
        fresh_tests()
        boot = request('/api/bootstrap')
        assert Path(boot['meta']['db_path']) == DB and str(boot['meta']['schema_version']) == '2'
        backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
        assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
        for file in FILES:
            target = backup / 'runtime-before-problem-columns' / file
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(PROD / file, target)
        save({'status': 'prepared', 'prepared_at': datetime.now().isoformat(), 'backup': str(backup),
              'files': FILES, 'old_assets': {p: digest(PROD / p) for p in FILES},
              'materials_js_before': digest(PROD / 'static/materials.js')})
        print(json.dumps({'status': 'prepared', 'backup': str(backup)}, ensure_ascii=False, indent=2))
    elif stage == 'install':
        fresh_tests()
        report = json.loads(REPORT.read_text(encoding='utf8'))
        assert report['status'] == 'prepared'
        # Probe exclusive bind, matching app.py: a closed Windows loopback connect
        # can time out instead of refusing, which is not proof of a live listener.
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as port_guard:
            if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
                port_guard.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            port_guard.bind(('127.0.0.1', 8766))
        backup = Path(report['backup']).resolve()
        assert backup.is_relative_to(PROD / 'data/backups') and backup.is_dir()
        final = backup / 'pre-upgrade-final.sqlite3'
        assert not final.exists()
        with closing(sqlite3.connect(DB.as_uri() + '?mode=ro', uri=True)) as source, closing(sqlite3.connect(final)) as destination:
            assert str(source.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0]) == '2'
            source.backup(destination)
            assert destination.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        attachments = PROD / 'data/attachments'
        if attachments.is_dir():
            shutil.copytree(attachments, backup / 'attachments-final', symlinks=True)
        columns, before = projection(final)
        assert 'problem_status' not in columns['sites'] and before == projection(DB)[1]
        for file in FILES:
            assert digest(PROD / file) == report['old_assets'][file], 'Production code changed since backup'
            shutil.copy2(DEV / file, PROD / file)
            assert digest(DEV / file) == digest(PROD / file)
        assert digest(PROD / 'static/materials.js') == report['materials_js_before']
        report.update(status='installed-awaiting-start', old_columns=columns, before=before,
                      final_database_backup=str(final), new_assets={p: digest(PROD / p) for p in FILES})
        save(report)
        print(json.dumps({'status': report['status'], 'final_database_backup': str(final)}, ensure_ascii=False, indent=2))
    elif stage == 'verify':
        report = json.loads(REPORT.read_text(encoding='utf8'))
        assert report['status'] == 'installed-awaiting-start'
        boot = request('/api/bootstrap')
        assert Path(boot['meta']['db_path']) == DB and str(boot['meta']['schema_version']) == '3'
        _, after = projection(DB, report['old_columns'])
        assert report['before'] == after, 'Existing business columns changed; investigate without restoring over user data'
        with closing(sqlite3.connect(DB.as_uri() + '?mode=ro', uri=True)) as cx:
            assert cx.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
            assert not cx.execute("SELECT COUNT(*) FROM sites WHERE problem_status IS NOT NULL AND problem_status NOT IN ('problem','normal','unknown')").fetchone()[0]
        report.update(status='verified', verified_at=datetime.now().isoformat(), after=after,
                      old_business_values_unchanged=True, site_count=len(boot['sites']),
                      allowed_changes='Only nullable sites.problem_status column and schema metadata2->3; no source/notes/nodes/materials backfill.')
        save(report)
        (PROD / '问题站点与备注更新.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
        print(json.dumps({'status': 'verified', 'sites': len(boot['sites']), 'old_business_values_unchanged': True, 'backup': report['backup']}, ensure_ascii=False, indent=2))
    else:
        raise ValueError('Expected prepare, install or verify')


if __name__ == '__main__':
    main(sys.argv[1])
