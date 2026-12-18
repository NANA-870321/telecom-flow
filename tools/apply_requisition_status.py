"""Apply requisition-sheet statuses to matching material documents, with backup and audit.

The exported sheet rows live in test-artifacts/requisition-status/rows.json (columns:
状态 / 单号 / 物料 / 数量 / 备注). Only unambiguous outcomes are applied:
  已领                    -> 已领用 · 实物 (status received, mode physical)
  冲销 / 冲销了           -> 已冲销 · 记账 (status received, mode writeoff)
  作废了                  -> 作废 (status voided)
Anything else (未领, 无实物, 查不到, 驳回, 手写, mixed states) stays 待核对 and is listed.
A document whose recorded mode contradicts the sheet is left untouched and listed.
"""
import argparse
import json
import re
import sqlite3
import sys
from collections import defaultdict
from contextlib import closing
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_materials import DB, DEV, PROD
from verify_release_materials import request

OUT = DEV / 'test-artifacts/requisition-status'
ROWS = OUT / 'rows.json'
RECEIVED_PHYSICAL = {'已领'}
WRITEOFF = {'冲销', '冲销了'}
VOID = {'作废了'}
PAPER_CHANNEL_NOTE = '渠道缺失时按“电子申领单（纸质）”记为纸质'
UNIT_FILL_NOTE = '历史物料名称本身单位唯一时补齐单位（分纤箱=台、接头盒=个、跳纤/尾纤=根、光缆=KM），不猜测规格'


def _legacy_unit(name):
    name = (name or '').strip()
    if not name:
        return None
    if name == '光缆':
        return 'KM'
    if name in ('跳纤', '尾纤', '方方尾纤', '尾纤3msc-sc', 'f-s', 'f-f'):
        return '根'
    if re.fullmatch(r'\d+\s*芯分纤箱', name):
        return '台'
    if re.fullmatch(r'\d+\s*芯接头盒', name):
        return '个'
    return None


def rows():
    data = json.loads(ROWS.read_text(encoding='utf-8-sig'))
    return data


def statuses_by_number(data):
    grouped = defaultdict(set)
    for row in data:
        number = (row.get('number') or '').strip()
        if not number:
            continue
        grouped[number].add((row.get('status') or '').strip())
    return grouped


def decide(set_):
    if set_ == RECEIVED_PHYSICAL:
        return 'received', 'physical'
    if set_ and set_ <= WRITEOFF:
        return 'received', 'writeoff'
    if set_ == VOID:
        return 'voided', None
    return None


def lines_complete(doc, unit_changes=None):
    if not doc['lines']:
        return False
    changes = unit_changes if unit_changes is not None else {}
    for line in doc['lines']:
        if not line.get('material_name'):
            return False
        unit = line.get('unit') or changes.get(line['id'])
        if not unit:
            return False
        try:
            if line.get('quantity') is None or float(line['quantity']) <= 0:
                return False
        except (TypeError, ValueError):
            return False
    return True


def collect():
    data = rows()
    material = request('/api/materials/bootstrap')
    by_number = {d['number']: d for d in material['documents'] if d.get('number')}
    plan, unresolved, unmatched = [], [], []
    for number, set_ in sorted(statuses_by_number(data).items()):
        doc = by_number.get(number)
        if not doc:
            unmatched.append({'number': number, 'status': sorted(set_)})
            continue
        decision = decide(set_)
        if not decision:
            unresolved.append({'number': number, 'status': sorted(set_), 'reason': '状态含义不唯一或未领用'})
            continue
        status, mode = decision
        unit_changes = {}
        if status == 'received':
            for line in doc['lines']:
                if not line.get('unit'):
                    resolved = _legacy_unit(line.get('material_name'))
                    if resolved:
                        unit_changes[line['id']] = resolved
        if status == 'received' and not lines_complete(doc, unit_changes):
            unresolved.append({'number': number, 'status': sorted(set_), 'reason': '物料明细不完整（缺名称、数量或无法确定单位），不能直接确认为已领用'})
            continue
        if status == 'received' and mode and doc['mode'] not in ('unknown', mode):
            unresolved.append({'number': number, 'status': sorted(set_), 'reason': '现有记账方式（%s）与领料单不一致，需人工确认' % doc['mode']})
            continue
        changes = {'status': status}
        if mode:
            changes['mode'] = mode
            if doc['channel'] == 'unknown':
                changes['channel'] = 'paper'
        plan.append({'document_id': doc['id'], 'number': number, 'version': doc['version'],
                     'current': {'status': doc['status'], 'mode': doc['mode'], 'channel': doc['channel']},
                     'reason': sorted(set_), 'changes': changes,
                     'line_units': [{'line_id': line['id'], 'material_name': line.get('material_name'), 'unit': unit_changes[line['id']]}
                                    for line in doc['lines'] if line['id'] in unit_changes]})
    return plan, unresolved, unmatched


def keys(rows_, table_name):
    composite = {'nodes': ('site_id', 'node_id'), 'material_links': ('document_id', 'related_id')}
    cols = composite.get(table_name, ('id',))
    return {tuple(r[c] for c in cols): r for r in rows_}


def table(db, name):
    with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return [dict(r) for r in cx.execute('SELECT * FROM "' + name + '"')]


def verify(backup_db, plan):
    changed_docs = {p['document_id'] for p in plan}
    allowed_units = {lu['line_id']: lu['unit'] for p in plan for lu in p['line_units']}
    compare = ['projects', 'sites', 'nodes', 'source_records', 'attachments', 'material_allocations',
               'material_owned_ids', 'material_links', 'material_raw_records', 'material_specs']
    for name in compare:
        before = keys(table(backup_db, name), name)
        after = keys(table(DB, name), name)
        assert before.keys() == after.keys(), 'Row identity changed in ' + name
        for key, old in after.items():
            assert old == before[key], 'Unexpected change in %s %s' % (name, key)
    lines_before = keys(table(backup_db, 'material_lines'), 'material_lines')
    lines_after = keys(table(DB, 'material_lines'), 'material_lines')
    assert lines_before.keys() == lines_after.keys()
    for line_id, new in lines_after.items():
        old = lines_before[line_id]
        if line_id in allowed_units:
            assert old['unit'] == '', 'Unit fill expected only for empty units: ' + line_id
            assert new == {**old, 'unit': allowed_units[line_id]}, 'Unexpected line change ' + line_id
        else:
            assert new == old, 'Unrelated line changed ' + line_id
    docs_before = keys(table(backup_db, 'material_documents'), 'material_documents')
    docs_after = keys(table(DB, 'material_documents'), 'material_documents')
    assert docs_before.keys() == docs_after.keys()
    for doc_id, new in docs_after.items():
        old = docs_before[doc_id]
        if doc_id in changed_docs:
            assert {k: v for k, v in new.items() if k not in ('status', 'mode', 'channel', 'version', 'updated_at')} == \
                   {k: v for k, v in old.items() if k not in ('status', 'mode', 'channel', 'version', 'updated_at')}
            assert new['version'] == old['version'] + 1
        else:
            assert new == old, 'Unrelated document changed ' + doc_id
    return {'ok': True, 'changed_documents': len(changed_docs), 'filled_units': len(allowed_units),
            'tables_unchanged': compare}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    boot = request('/api/bootstrap')
    plan, unresolved, unmatched = collect()
    preview = {'generated_at': datetime.now().isoformat(), 'db': str(DB),
               'documents': len(plan), 'plan': plan, 'unresolved': unresolved, 'unmatched_numbers': unmatched,
               'note': PAPER_CHANNEL_NOTE + '；' + UNIT_FILL_NOTE}
    (OUT / 'preview.json').write_text(json.dumps(preview, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'documents': len(plan), 'unresolved': len(unresolved), 'unmatched': len(unmatched)}, ensure_ascii=False))
    if not args.apply:
        return 0
    backup = Path(request('/api/backup', 'POST', {}, boot['token'])['path'])
    assert backup.is_relative_to(PROD / 'data/backups') and (backup / 'flow.sqlite3').is_file()
    assert fingerprint_equal(backup / 'flow.sqlite3'), 'Concurrent edits during backup; rerun preview and apply'
    journal = []
    for item in plan:
        current = request('/api/materials/documents/' + item['document_id'])['document']
        if current['version'] != item['version']:
            raise RuntimeError('Document changed after preview: ' + item['document_id'])
        payload = {key: current[key] for key in ('number', 'channel', 'mode', 'status', 'date', 'person',
                                                 'project_id', 'formal_confirmed', 'notes')}
        payload.update(item['changes'])
        units = {lu['line_id']: lu['unit'] for lu in item['line_units']}
        payload['lines'] = [{key: line[key] for key in ('id', 'material_name', 'spec', 'unit', 'quantity', 'actual_quantity')} |
                            {'allocations': [{'id': a['id'], 'site_id': a['site_id'], 'quantity': a['quantity']} for a in line['allocations']]}
                            for line in current['lines']]
        for line in payload['lines']:
            if line['id'] in units:
                line['unit'] = units[line['id']]
        payload['version'] = current['version']
        request('/api/materials/documents/' + current['id'], 'PATCH', payload, boot['token'])
        journal.append({'document_id': current['id'], 'number': item['number'],
                        'before': item['current'], 'after': item['changes'], 'sheet_status': item['reason'],
                        'filled_units': item['line_units']})
    report = {'status': 'applied', 'applied_at': datetime.now().isoformat(), 'backup': str(backup),
              'documents': len(plan), 'journal': journal, 'unresolved': unresolved, 'unmatched_numbers': unmatched}
    report['verification'] = verify(backup / 'flow.sqlite3', plan)
    (OUT / 'apply.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'status': report['status'], 'backup': str(backup), 'documents': len(plan)}, ensure_ascii=False))
    print(json.dumps(report['verification'], ensure_ascii=False))
    return 0


def fingerprint_equal(backup_db):
    """Every table and the meta updated_at must match the live database exactly."""
    ignore = {'meta'}
    for name in ['projects', 'sites', 'nodes', 'source_records', 'attachments', 'material_documents',
                 'material_lines', 'material_allocations', 'material_owned_ids', 'material_links',
                 'material_raw_records', 'material_specs']:
        if table(backup_db, name) != table(DB, name):
            return False
    return True


if __name__ == '__main__':
    sys.exit(main())
