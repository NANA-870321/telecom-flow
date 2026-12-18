"""Normalize existing material lines to the standard catalog, without touching quantities or sites.

Only unambiguous catalog matches are rewritten. Every other line is reported for manual review.
Preview is the default; --apply first creates a native backup and then PATCHes each affected
document through the authenticated local API so optimistic versions and validation still apply.
"""
import argparse
import json
import re
import sys
from collections import Counter
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_materials import DB, DEV, PROD, fingerprint
from verify_release_materials import request

OUT = DEV / 'test-artifacts/material-normalize'
OUT.mkdir(parents=True, exist_ok=True)

GLASS = '光缆'
CLOSURE = '光缆接头盒'
CABINET = '光缆交接箱'
ODF = 'ODF架'
FIBER_KINDS = (6, 12, 24, 48, 96)          # 144芯光缆 has GYTA and GYTS rows: ambiguous.
SPLICE_KINDS = (24, 48, 96, 144)           # catalog has both spaced and unspaced 96/144 rows.
CABINET_288 = 'SMC|免跳接型|落地式|288芯|单面'
ODF_576 = '线路侧|开放式|2200×840×300|576芯|FC'


def _norm(value):
    return re.sub(r'\s+', ' ', str(value or '')).strip()


def load_catalog():
    specs = request('/api/materials/specs')['specs']
    return {(s['name'], s['spec'], s['unit']) for s in specs}


def decide(line, catalog):
    """Return (name, spec, unit, reason) for an unambiguous standard match, else None."""
    name = _norm(line['material_name'])
    spec = _norm(line['spec'])
    unit = _norm(line['unit'])
    if spec:
        # A recorded free-text spec means the line was already more specific than the automatic rules.
        return None
    names = {(n, s) for n, s, _u in catalog}
    fiber = re.fullmatch(r'(\d+)\s*芯光缆', name) or re.fullmatch(r'(\d+)\s*芯', name)
    bare = re.fullmatch(r'(\d+)', name)
    if fiber or bare:
        cores = int((fiber or bare).group(1))
        if cores not in FIBER_KINDS:
            return None
        key = (GLASS, f'G.652D|GYTS|{cores}芯')
        if unit and unit not in ('KM', '公里'):
            return None
        # 光缆 keeps the user-approved KM unit even though the catalog writes 公里.
        if key in names:
            return (*key, 'KM', f'光纤{cores}芯按芯数唯一匹配标准光缆')
        return None
    splice = re.fullmatch(r'(\d+)\s*芯接头盒', name)
    if splice:
        cores = int(splice.group(1))
        if cores not in SPLICE_KINDS:
            return None
        key = (CLOSURE, f'架空|四进四出|束状|{cores}芯')
        if key in names:
            return (*key, '个', f'接头盒{cores}芯唯一匹配')
        return None
    cabinet = re.fullmatch(r'(\d+)\s*芯?光交', name)
    if cabinet:
        cores = int(cabinet.group(1))
        if cores != 288:
            return None  # 144 has 壁挂/落地, 576 has 传统/免跳接: ambiguous.
        key = (CABINET, CABINET_288)
        if key in names:
            return (*key, '台', '288光交唯一匹配')
        return None
    if name == ODF:
        key = (ODF, ODF_576)
        if key in names:
            return (*key, '个', 'ODF架唯一标准（576芯线路侧）')
    return None


def collect():
    boot = request('/api/bootstrap')
    material = request('/api/materials/bootstrap')
    catalog = load_catalog()
    plan = []
    unresolved = Counter()
    for doc in material['documents']:
        changes = []
        for line in doc['lines']:
            decision = decide(line, catalog)
            if decision:
                name, spec, unit, reason = decision
                if (line['material_name'], line['spec'], line['unit']) != (name, spec, unit):
                    changes.append({'line_id': line['id'], 'before': [line['material_name'], line['spec'], line['unit']],
                                    'after': [name, spec, unit], 'reason': reason})
            elif not line['spec']:
                unresolved[(line['material_name'] or '(空名称)', line['unit'] or '(空单位)')] += 1
        if changes:
            plan.append({'document_id': doc['id'], 'number': doc['number'], 'version': doc['version'], 'changes': changes})
    return boot, plan, unresolved


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    boot, plan, unresolved = collect()
    total = sum(len(item['changes']) for item in plan)
    preview = {'generated_at': datetime.now().isoformat(), 'db': str(DB), 'documents': len(plan), 'lines': total,
               'plan': plan, 'unresolved': [{'material_name': k[0], 'unit': k[1], 'lines': v}
                                            for k, v in sorted(unresolved.items(), key=lambda kv: -kv[1])]}
    (OUT / 'preview.json').write_text(json.dumps(preview, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({k: preview[k] for k in ('documents', 'lines')}, ensure_ascii=False))
    if not args.apply:
        return 0
    backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path'])
    assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
    baseline = fingerprint(backup / 'flow.sqlite3')
    assert baseline == fingerprint(DB), 'Concurrent edits during backup; rerun preview and apply'
    journal = []
    for item in plan:
        current = request('/api/materials/documents/' + item['document_id'])['document']
        if current['version'] != item['version']:
            raise RuntimeError('Document changed after preview: ' + item['document_id'])
        lines = []
        for line in current['lines']:
            replacement = next((c for c in item['changes'] if c['line_id'] == line['id']), None)
            changed = {key: line[key] for key in ('id', 'material_name', 'spec', 'unit', 'quantity', 'actual_quantity')}
            changed['allocations'] = [{'id': a['id'], 'site_id': a['site_id'], 'quantity': a['quantity']} for a in line['allocations']]
            if replacement:
                name, spec, unit = replacement['after']
                changed.update(material_name=name, spec=spec, unit=unit)
                journal.append({'document_id': current['id'], 'line_id': line['id'],
                                'before': replacement['before'], 'after': replacement['after']})
            lines.append(changed)
        payload = {key: current[key] for key in ('number', 'channel', 'mode', 'status', 'date', 'person',
                                                 'project_id', 'formal_confirmed', 'notes')}
        payload.update({'lines': lines, 'version': current['version']})
        try:
            request('/api/materials/documents/' + current['id'], 'PATCH', payload, boot['token'])
        except Exception as error:  # report which document and the server reason before aborting
            body = getattr(error, 'read', lambda: b'')()
            print('PATCH failed for', current['id'], current.get('number'), 'version', current['version'],
                  'lines', [(l.get('material_name'), l.get('spec'), l.get('unit'), l.get('quantity')) for l in lines])
            print('server:', body.decode('utf-8', 'replace')[:800])
            raise
    report = {'status': 'applied', 'applied_at': datetime.now().isoformat(), 'backup': str(backup),
              'documents': len(plan), 'lines': len(journal), 'journal': journal}
    report['verification'] = verify(backup / 'flow.sqlite3', {j['line_id'] for j in journal}, {item['document_id'] for item in plan})
    (OUT / 'apply.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({k: report[k] for k in ('status', 'backup', 'documents', 'lines')}, ensure_ascii=False))
    print(json.dumps(report['verification'], ensure_ascii=False))
    return 0


def verify(backup_db, changed_lines, changed_docs):
    """Prove that only the intended line texts moved; every other business value is byte-equal.

    Rows are compared as keyed dictionaries: the API re-inserts lines/allocations for a
    touched document, which legitimately changes physical row order but not any value.
    """
    import sqlite3
    from contextlib import closing

    keys = {'projects': ('id',), 'sites': ('id',), 'nodes': ('site_id', 'node_id'),
            'source_records': ('id',), 'attachments': ('id',), 'material_documents': ('id',),
            'material_lines': ('id',), 'material_allocations': ('id',),
            'material_owned_ids': ('id',), 'material_links': ('document_id', 'related_id'),
            'material_raw_records': ('id',), 'material_specs': ('id',)}

    def rows(db, table):
        with closing(sqlite3.connect(Path(db).as_uri() + '?mode=ro', uri=True)) as cx:
            cx.row_factory = sqlite3.Row
            return [dict(r) for r in cx.execute('SELECT * FROM "' + table + '"')]

    def keyed(db, table):
        return {tuple(r[k] for k in keys[table]): r for r in rows(db, table)}

    before = {table: keyed(backup_db, table) for table in keys}
    after = {table: keyed(DB, table) for table in keys}
    for table in ('projects', 'sites', 'nodes', 'source_records', 'attachments',
                  'material_allocations', 'material_owned_ids', 'material_links',
                  'material_raw_records', 'material_specs'):
        assert before[table].keys() == after[table].keys(), 'Row identity changed in ' + table
        for key, old in after[table].items():
            assert old == before[table][key], 'Unexpected change in %s %s' % (table, key)
    old_lines = before['material_lines']
    new_lines = after['material_lines']
    assert old_lines.keys() == new_lines.keys()
    changed = 0
    for line_id, new in new_lines.items():
        old = old_lines[line_id]
        if line_id in changed_lines:
            assert (new['material_name'], new['spec'], new['unit']) != (old['material_name'], old['spec'], old['unit'])
            assert {k: v for k, v in new.items() if k not in ('material_name', 'spec', 'unit')} == \
                   {k: v for k, v in old.items() if k not in ('material_name', 'spec', 'unit')}
            changed += 1
        else:
            assert new == old, 'Unrelated material line changed: ' + line_id
    assert changed == len(changed_lines), 'Changed line count mismatch'
    old_docs = before['material_documents']
    new_docs = after['material_documents']
    assert old_docs.keys() == new_docs.keys()
    for doc_id, new in new_docs.items():
        old = old_docs[doc_id]
        if doc_id in changed_docs:
            assert {k: v for k, v in new.items() if k not in ('version', 'updated_at')} == \
                   {k: v for k, v in old.items() if k not in ('version', 'updated_at')}
            assert new['version'] == old['version'] + 1
        else:
            assert new == old, 'Unrelated document changed: ' + doc_id
    return {'ok': True, 'changed_lines': changed, 'changed_documents': len(changed_docs),
            'tables_unchanged': [t for t in keys if t not in ('material_lines', 'material_documents')]}


if __name__ == '__main__':
    sys.exit(main())
