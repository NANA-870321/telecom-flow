"""Preview/apply 派单日期 from 工程进展 sheet. Dry-run by default; --apply patches empty dates only."""
import csv
import json
import sys
import urllib.request
from collections import defaultdict
from datetime import datetime, timedelta
from pathlib import Path

import openpyxl

BASE = 'http://127.0.0.1:8766'
SHEET = Path(r'F:\Desktop\工程进展 3c160042fde980c7a1a1cd13cccd4019.xlsx')
OUT = Path(r'D:\DSH_workspace\日常对话\telecom-flow\test-artifacts\dispatch-import')


def api(path, method='GET', body=None, token=None):
    headers = {'Accept': 'application/json'}
    if method != 'GET':
        headers['Content-Type'] = 'application/json'
        headers['X-Local-Token'] = token
    request = urllib.request.Request(BASE + path, method=method, headers=headers,
                                     data=None if body is None else json.dumps(body, ensure_ascii=False).encode('utf-8'))
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read().decode('utf-8'))


def iso_date(value):
    if value is None or value == '':
        return ''
    if isinstance(value, datetime):
        return value.date().isoformat()
    if hasattr(value, 'date'):
        try:
            return value.date().isoformat()
        except Exception:
            pass
    text = str(value).strip()
    if not text:
        return ''
    if text.isdigit() and 20000 < int(text) < 90000:
        return (datetime(1899, 12, 30) + timedelta(days=int(text))).date().isoformat()
    for fmt in ('%Y-%m-%d', '%Y/%m/%d', '%Y.%m.%d', '%Y-%m-%d %H:%M:%S'):
        try:
            return datetime.strptime(text, fmt).date().isoformat()
        except ValueError:
            continue
    return text


def main():
    apply = '--apply' in sys.argv
    OUT.mkdir(parents=True, exist_ok=True)
    workbook = openpyxl.load_workbook(SHEET, read_only=True, data_only=True)
    sheet = workbook.worksheets[0]
    header = [str(cell or '').strip() for cell in next(sheet.iter_rows(min_row=1, max_row=1, values_only=True))]
    index = {name: position for position, name in enumerate(header)}
    assert '站点名称' in index and '派单日期' in index, header
    rows = []
    for number, values in enumerate(sheet.iter_rows(min_row=2, values_only=True), start=2):
        name = str(values[index['站点名称']] or '').strip()
        if not name:
            continue
        rows.append({'row': number, 'name': name, 'type': str(values[index.get('类型', 0)] or '').strip(),
                     'dispatch_date': iso_date(values[index['派单日期']])})
    workbook.close()
    boot = api('/api/bootstrap')
    token = boot['token']
    sites = boot['sites']
    by_name = defaultdict(list)
    by_normal = defaultdict(list)
    for site in sites:
        by_name[site['name'].strip()].append(site)
        by_normal[''.join(site['name'].split())].append(site)

    matched, unmatched, duplicates = [], [], []
    used = set()
    for row in rows:
        candidates = by_name.get(row['name']) or by_normal.get(''.join(row['name'].split())) or []
        if not candidates:
            unmatched.append(row)
            continue
        if len(candidates) > 1:
            duplicates.append({**row, 'site_ids': [site['id'] for site in candidates]})
            continue
        matched.append({**row, 'site_id': candidates[0]['id'], 'existing': candidates[0].get('dispatch_date') or ''})
        used.add(candidates[0]['id'])

    fill = [item for item in matched if not item['existing'] and item['dispatch_date']]
    conflicts = [item for item in matched if item['existing'] and item['dispatch_date'] and item['existing'] != item['dispatch_date']]
    empty_source = [item for item in matched if not item['dispatch_date']]

    preview = {'sheet_rows': len(rows), 'matched': len(matched), 'unmatched_count': len(unmatched),
               'duplicate_count': len(duplicates), 'to_fill': len(fill), 'conflicts': len(conflicts),
               'source_empty': len(empty_source), 'sample_fill': fill[:5],
               'unmatched': unmatched[:50], 'duplicates': duplicates[:20], 'conflict_sample': conflicts[:20]}
    (OUT / 'preview.json').write_text(json.dumps(preview, ensure_ascii=False, indent=2), encoding='utf-8')
    with (OUT / 'fill.csv').open('w', newline='', encoding='utf-8-sig') as handle:
        writer = csv.writer(handle)
        writer.writerow(['站点ID', '站点名称', 'Excel行', '派单日期'])
        for item in fill:
            writer.writerow([item['site_id'], item['name'], item['row'], item['dispatch_date']])
    with (OUT / 'unmatched.csv').open('w', newline='', encoding='utf-8-sig') as handle:
        writer = csv.writer(handle)
        writer.writerow(['Excel行', '站点名称', '类型', '派单日期'])
        for item in unmatched:
            writer.writerow([item['row'], item['name'], item['type'], item['dispatch_date']])

    result = {'status': 'preview', **{k: preview[k] for k in ('sheet_rows', 'matched', 'unmatched_count', 'duplicate_count', 'to_fill', 'conflicts', 'source_empty')}}
    if apply:
        backup = api('/api/backup', 'POST', {}, token)
        updated, failed = [], []
        for item in fill:
            try:
                api('/api/sites/' + item['site_id'], 'PATCH', {'dispatch_date': item['dispatch_date']}, token)
                check = api('/api/sites/' + item['site_id'])['site']
                if (check.get('dispatch_date') or '') == item['dispatch_date']:
                    updated.append(item)
                else:
                    failed.append({**item, 'reason': 'verification mismatch', 'stored': check.get('dispatch_date')})
            except Exception as error:
                failed.append({**item, 'reason': str(error)})
        audit = {'status': 'applied', 'at': datetime.now().isoformat(), 'backup': backup.get('path'),
                 'updated': len(updated), 'failed': failed, 'conflicts': conflicts,
                 'unmatched': unmatched, 'duplicates': duplicates}
        (OUT / 'audit.json').write_text(json.dumps(audit, ensure_ascii=False, indent=2), encoding='utf-8')
        result.update({'status': 'applied', 'updated': len(updated), 'failed': len(failed), 'backup': backup.get('path')})
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
