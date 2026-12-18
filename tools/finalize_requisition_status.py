"""Finalize the requisition-status audit after the apply run patched all documents.

The apply loop completed; only the audit step failed on a composite-key bug. Compare the
pre-apply backup with the live database, prove only the planned status/mode/channel and
unambiguous unit fills changed, and write the audit report.
"""
import json
import sqlite3
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_materials import DB, DEV, PROD

OUT = DEV / 'test-artifacts/requisition-status'
preview = json.loads((OUT / 'preview.json').read_text(encoding='utf-8'))
plan = preview['plan']

COMPOSITE = {'nodes': ('site_id', 'node_id'), 'material_links': ('document_id', 'related_id')}
TABLES = ['projects', 'sites', 'nodes', 'source_records', 'attachments', 'material_documents',
          'material_lines', 'material_allocations', 'material_owned_ids', 'material_links',
          'material_raw_records', 'material_specs']


def rows(db, name):
    with closing(sqlite3.connect(Path(db).as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return [dict(r) for r in cx.execute('SELECT * FROM "' + name + '"')]


def keyed(db, name):
    cols = COMPOSITE.get(name, ('id',))
    return {tuple(r[c] for c in cols): r for r in rows(db, name)}


candidates = []
for folder in (PROD / 'data/backups').iterdir():
    db = folder / 'flow.sqlite3'
    if not db.is_file():
        continue
    try:
        with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)) as cx:
            has = cx.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_documents'").fetchone()
            version = cx.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        if has and version and int(version[0]) == 5:
            candidates.append(folder)
    except sqlite3.DatabaseError:
        continue
backup = max(candidates, key=lambda p: (p / 'flow.sqlite3').stat().st_mtime)
backup_db = backup / 'flow.sqlite3'
print('pre-apply backup', backup.name)

before = {name: keyed(backup_db, name) for name in TABLES}
after = {name: keyed(DB, name) for name in TABLES}
for name in TABLES:
    assert before[name].keys() == after[name].keys(), 'Row identity changed in ' + name
for name in ('projects', 'sites', 'nodes', 'source_records', 'attachments', 'material_allocations',
             'material_owned_ids', 'material_links', 'material_raw_records', 'material_specs'):
    for key, old in after[name].items():
        assert old == before[name][key], 'Unexpected change in %s %s' % (name, key)

allowed_units = {lu['line_id']: lu['unit'] for p in plan for lu in p['line_units']}
lines_before = {r['id']: r for r in rows(backup_db, 'material_lines')}
lines_after = {r['id']: r for r in rows(DB, 'material_lines')}
for line_id, new in lines_after.items():
    old = lines_before[line_id]
    if line_id in allowed_units:
        assert old['unit'] == '', 'Unit fill expected only for empty units ' + str(line_id)
        assert new == {**old, 'unit': allowed_units[line_id]}, 'Unexpected line change ' + str(line_id)
    else:
        assert new == old, 'Unrelated line changed ' + line_id

docs_before = {r['id']: r for r in rows(backup_db, 'material_documents')}
docs_after = {r['id']: r for r in rows(DB, 'material_documents')}
changed = 0
journal = []
for item in plan:
    old = docs_before[item['document_id']]
    new = docs_after[item['document_id']]
    assert {k: v for k, v in new.items() if k not in ('status', 'mode', 'channel', 'version', 'updated_at')} == \
           {k: v for k, v in old.items() if k not in ('status', 'mode', 'channel', 'version', 'updated_at')}
    assert new['version'] == old['version'] + 1
    assert new['status'] == item['changes']['status']
    assert new['mode'] == item['changes'].get('mode', old['mode'])
    assert new['channel'] == item['changes'].get('channel', old['channel'])
    changed += 1
    journal.append({'document_id': item['document_id'], 'number': item['number'],
                    'before': item['current'], 'after': item['changes'],
                    'sheet_status': item['reason'], 'filled_units': item['line_units']})
planned = {item['document_id'] for item in plan}
for doc_id, new in docs_after.items():
    if doc_id in planned:
        continue
    assert new == docs_before[doc_id], 'Unrelated document changed ' + doc_id

report = {'status': 'applied', 'applied_at': datetime.now().isoformat(), 'backup_apply': str(backup),
          'documents': changed, 'journal': journal,
          'unresolved': preview['unresolved'], 'unmatched_numbers': preview['unmatched_numbers'],
          'verification': {'ok': True, 'changed_documents': changed, 'filled_units': len(allowed_units),
                           'tables_unchanged': [t for t in TABLES if t not in ('material_documents', 'material_lines')]}}
(OUT / 'apply.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps({'status': report['status'], 'backup': str(backup), 'documents': changed, 'filled_units': len(allowed_units)}, ensure_ascii=False))
