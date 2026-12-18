"""Finalize the material normalization audit after an interrupted apply run.

The 105 documents were already patched (schema5 API). Compare the newest backup with the
live database, prove only the previewed line texts changed, and write the audit report.
"""
import json
import sqlite3
import sys
from contextlib import closing
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_materials import DB, DEV, PROD

OUT = DEV / 'test-artifacts/material-normalize'
preview = json.loads((OUT / 'preview.json').read_text(encoding='utf-8'))
plan = preview['plan']
backups = [b for b in (PROD / 'data/backups').iterdir() if (b / 'flow.sqlite3').is_file()]
candidates = []
for b in backups:
    try:
        with closing(sqlite3.connect((b / 'flow.sqlite3').as_uri() + '?mode=ro', uri=True)) as cx:
            has = cx.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_documents'").fetchone()
            version = cx.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        if has and version and int(version[0]) == 5:
            candidates.append(b)
    except sqlite3.DatabaseError:
        continue
newest = max(candidates, key=lambda p: (p / 'flow.sqlite3').stat().st_mtime)
print('newest schema5 backup', newest.name)
backup_db = newest / 'flow.sqlite3'

KEYS = {'projects': ('id',), 'sites': ('id',), 'nodes': ('site_id', 'node_id'),
        'source_records': ('id',), 'attachments': ('id',), 'material_documents': ('id',),
        'material_lines': ('id',), 'material_allocations': ('id',),
        'material_owned_ids': ('id',), 'material_links': ('document_id', 'related_id'),
        'material_raw_records': ('id',), 'material_specs': ('id',)}


def rows(db, table):
    with closing(sqlite3.connect(Path(db).as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return [dict(r) for r in cx.execute('SELECT * FROM "' + table + '"')]


def keyed(db, table):
    return {tuple(r[k] for k in KEYS[table]): r for r in rows(db, table)}


before = {t: keyed(backup_db, t) for t in KEYS}
after = {t: keyed(DB, t) for t in KEYS}
for table in ('projects', 'sites', 'nodes', 'source_records', 'attachments',
              'material_allocations', 'material_owned_ids', 'material_links',
              'material_raw_records', 'material_specs'):
    assert before[table].keys() == after[table].keys(), 'Row identity changed in ' + table
    for key, old in after[table].items():
        assert old == before[table][key], 'Unexpected change in %s %s' % (table, key)

expected = {c['line_id']: (c['before'], c['after']) for item in plan for c in item['changes']}
lines_before = {r['id']: r for r in rows(backup_db, 'material_lines')}
lines_after = {r['id']: r for r in rows(DB, 'material_lines')}
docs_before = {r['id']: r for r in rows(backup_db, 'material_documents')}
docs_after = {r['id']: r for r in rows(DB, 'material_documents')}
journal = []
for line_id, (old_values, new_values) in expected.items():
    old = lines_before[line_id]
    new = lines_after[line_id]
    assert (old['material_name'], old['spec'], old['unit']) == tuple(old_values), 'Backup line mismatch ' + line_id
    assert (new['material_name'], new['spec'], new['unit']) == tuple(new_values), 'Live line mismatch ' + line_id
    assert {k: v for k, v in new.items() if k not in ('material_name', 'spec', 'unit')} == \
           {k: v for k, v in old.items() if k not in ('material_name', 'spec', 'unit')}
    journal.append({'line_id': line_id, 'before': old_values, 'after': new_values})
for line_id, new in lines_after.items():
    if line_id in expected:
        continue
    assert new == lines_before[line_id], 'Unrelated line changed ' + line_id
for doc_id, new in docs_after.items():
    old = docs_before[doc_id]
    if doc_id in {item['document_id'] for item in plan}:
        assert {k: v for k, v in new.items() if k not in ('version', 'updated_at')} == \
               {k: v for k, v in old.items() if k not in ('version', 'updated_at')}
        assert new['version'] == old['version'] + 1
    else:
        assert new == old, 'Unrelated document changed ' + doc_id

report = {'status': 'applied', 'applied_at': datetime.now().isoformat(), 'backup': str(newest),
          'documents': len(plan), 'lines': len(journal), 'journal': journal,
          'verification': {'ok': True, 'changed_lines': len(journal), 'changed_documents': len(plan),
                           'tables_unchanged': [t for t in KEYS if t not in ('material_lines', 'material_documents')]}}
(OUT / 'apply.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps({'status': report['status'], 'backup': str(newest), 'documents': len(plan), 'lines': len(journal)}, ensure_ascii=False))
print(json.dumps(report['verification'], ensure_ascii=False))
