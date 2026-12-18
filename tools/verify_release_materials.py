"""Import fixed review-only source candidates and verify deployed business invariants."""
import hashlib
import json
import sqlite3
from contextlib import closing
from datetime import datetime
from urllib.request import ProxyHandler, Request, build_opener
from release_materials import DEV, PROD, DB, fingerprint, digest

BASE = 'http://127.0.0.1:8766'
opener = build_opener(ProxyHandler({}))


def request(route, method='GET', body=None, token=None):
    headers = {'Accept': 'application/json', 'Origin': BASE}
    if body is not None:
        headers.update({'Content-Type': 'application/json', 'X-Local-Token': token})
    value = None if body is None else json.dumps(body).encode('utf8')
    with opener.open(Request(BASE + route, data=value, method=method, headers=headers), timeout=30) as response:
        return json.load(response)


def main():
    record = json.loads((DEV / 'test-artifacts/materials-upgrade.json').read_text(encoding='utf8'))
    backup = __import__('pathlib').Path(record['backup'])
    boot = request('/api/bootstrap')
    assert __import__('pathlib').Path(boot['meta']['db_path']).resolve() == DB
    assert str(boot['meta']['schema_version']) == '2'
    manifest = json.loads((PROD / 'seed/materials_legacy.json').read_text(encoding='utf8'))
    imported = request('/api/materials/import-legacy', 'POST', {}, boot['token'])
    assert imported['document_count'] == 173 and imported['raw_row_count'] == 307
    material = request('/api/materials/bootstrap')
    docs = material['documents']
    assert len(docs) == 173 and all(doc['status'] == 'needs_review' for doc in docs)
    assert all(doc['formal_confirmed'] is False for doc in docs)
    assert {doc['id'] for doc in docs} == {doc['id'] for doc in manifest['documents']}
    assert sum(len(doc['lines']) for doc in docs) == 197
    assert material['legacy']['source_sha256'] == manifest['source']['sha256']
    history = request('/api/materials/history')
    canonical = lambda rows: sorted(json.dumps(row, ensure_ascii=False, sort_keys=True) for row in rows)
    assert canonical(history['rows']) == canonical(manifest['raw_records'])
    assert len(history['rows']) == 307 and len({row['sheet'] for row in history['rows']}) == 5
    checks = ['original schema1 upgraded atomically to2', '173 candidates /197 lines imported as review-only',
              '307 original rows from5 sheets preserved exactly', 'document UUIDs match manifest; no fixture records',
              'no inferred formal approval facts', 'import source fingerprint preserved']
    old_tables = {key: value for key, value in record['original_tables'].items() if key != 'meta'}
    current = fingerprint(DB, list(old_tables))
    assert current == old_tables, 'An original business table differs; inspect user writes before taking any recovery action'
    checks.append('every original project/site/node/source/attachment row unchanged byte-for-byte in canonical comparison')
    with closing(sqlite3.connect((backup / 'flow.sqlite3').as_uri() + '?mode=ro', uri=True)) as before:
        old_meta = dict(before.execute("SELECT key,value FROM meta WHERE key!='schema_version'"))
    with closing(sqlite3.connect(DB.as_uri() + '?mode=ro', uri=True)) as after:
        new_meta = dict(after.execute('SELECT key,value FROM meta'))
        assert all(new_meta.get(key) == value for key, value in old_meta.items() if key != 'updated_at')
        if 'updated_at' in old_meta:
            assert json.loads(new_meta['updated_at']) >= json.loads(old_meta['updated_at']), 'Global last-write time must advance for intended source import'
        assert after.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        assert list(after.execute('PRAGMA foreign_key_check')) == []
    checks.extend(['source metadata unchanged; only schema_version and global last-write timestamp intentionally advance', 'SQLite integrity and foreign key checks pass'])
    allocated = sorted({a['site_id'] for doc in docs for line in doc['lines'] for a in line['allocations'] if a['site_id']})
    for site_id in allocated[:5]:
        assert not request('/api/materials/sites/' + site_id)['summaries'], 'Review candidate unexpectedly counts confirmed quantities'
    checks.append('sample linked station summaries have no confirmed amount from review candidates')
    again = request('/api/materials/import-legacy', 'POST', {}, boot['token'])
    assert again['already_imported'] and len(request('/api/materials/bootstrap')['documents']) == 173
    checks.append('repeated source import is idempotent')
    original = __import__('pathlib').Path(r'F:\Desktop\电子申领单.xls')
    assert digest(original) == manifest['source']['sha256']
    checks.append('original XLS unchanged')
    expected_runtime = dict(record['new_runtime'])
    static_patch = DEV / 'test-artifacts/materials-static-patch.json'
    if static_patch.is_file():
        expected_runtime.update(json.loads(static_patch.read_text(encoding='utf8'))['new_runtime'])
    assert all(digest(PROD / filename) == value for filename, value in expected_runtime.items())
    checks.append('all deployed runtime assets match tested release')
    source_attachments = {str(f.relative_to(PROD / 'data/attachments')): digest(f) for f in (PROD / 'data/attachments').rglob('*') if f.is_file() and not f.is_symlink()}
    copied_attachments = {str(f.relative_to(backup / 'attachments')): digest(f) for f in (backup / 'attachments').rglob('*') if f.is_file() and not f.is_symlink()}
    assert source_attachments == copied_attachments
    checks.append('attachment files match pre-upgrade snapshot')
    result = {'status': 'passed', 'verified_at': datetime.now().isoformat(), 'url': BASE,
              'production': str(PROD), 'database': str(DB), 'backup': str(backup),
              'schema_version': 2, 'original_tables': current, 'source_sha256': manifest['source']['sha256'],
              'candidate_documents': len(docs), 'material_lines': 197, 'raw_source_rows': len(history['rows']),
              'candidate_allocations': sum(len(line['allocations']) for doc in docs for line in doc['lines']),
              'confirmed_documents': sum(doc['status'] in ('requested', 'received') for doc in docs),
              'checks': checks, 'notes': 'Only intended business write is fixed-source review import; all tests/fixture writes used8767. Existing launcher and shortcut preserved.'}
    (DEV / 'test-artifacts/materials-production-validation.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
    (PROD / '物资升级验证.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
