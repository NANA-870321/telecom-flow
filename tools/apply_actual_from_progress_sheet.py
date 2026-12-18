"""Preview/apply 现场实际完工 from 工程进展 sheet, matching by project name + site name."""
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
OUT = Path(r'D:\DSH_workspace\日常对话\telecom-flow\test-artifacts\actual-import')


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


def norm(value):
    return ''.join(str(value or '').split())


def main():
    apply = '--apply' in sys.argv
    OUT.mkdir(parents=True, exist_ok=True)
    workbook = openpyxl.load_workbook(SHEET, read_only=True, data_only=True)
    sheet = workbook.worksheets[0]
    header = [str(cell or '').strip() for cell in next(sheet.iter_rows(min_row=1, max_row=1, values_only=True))]
    index = {name: position for position, name in enumerate(header)}
    assert '站点名称' in index and '项目名称' in index and '现场完工日期' in index, header
    rows = []
    for number, values in enumerate(sheet.iter_rows(min_row=2, values_only=True), start=2):
        site_name = str(values[index['站点名称']] or '').strip()
        if not site_name:
            continue
        rows.append({'row': number, 'site': site_name, 'project': str(values[index['项目名称']] or '').strip(),
                     'actual': iso_date(values[index['现场完工日期']]), 'done': str(values[index.get('是否完工', 0)] or '').strip()})
    workbook.close()

    boot = api('/api/bootstrap')
    token = boot['token']
    projects = {}
    for project in boot['projects']:
        projects.setdefault(norm(project['name']), []).append(project)
    sites = defaultdict(list)
    by_name = defaultdict(list)
    for site in boot['sites']:
        by_name[norm(site['name'])].append(site)
        if site.get('project_id'):
            sites[(site['project_id'], norm(site['name']))].append(site)

    matched, unmatched, duplicates = [], [], []
    for row in rows:
        candidates = projects.get(norm(row['project'])) or []
        if len(candidates) != 1:
            if not row['project']:
                fallback = by_name.get(norm(row['site'])) or []
                if len(fallback) == 1:
                    matched.append({**row, 'site_id': fallback[0]['id'], 'existing': fallback[0].get('actual_completed_at') or '', 'fallback': True})
                    continue
                if len(fallback) > 1:
                    duplicates.append({**row, 'site_ids': [site['id'] for site in fallback], 'reason': '站点重名'})
                    continue
            unmatched.append({**row, 'reason': '项目未匹配' if not candidates else '项目重名'})
            continue
        found = sites.get((candidates[0]['id'], norm(row['site']))) or []
        if not found:
            unmatched.append({**row, 'reason': '站点未匹配'})
            continue
        if len(found) > 1:
            duplicates.append({**row, 'site_ids': [site['id'] for site in found]})
            continue
        site = found[0]
        matched.append({**row, 'site_id': site['id'], 'existing': site.get('actual_completed_at') or ''})

    fill = [item for item in matched if not item['existing'] and item['actual']]
    fallback_count = sum(1 for item in matched if item.get('fallback'))
    conflicts = [item for item in matched if item['existing'] and item['actual'] and item['existing'] != item['actual']]
    source_empty = [item for item in matched if not item['actual']]
    preview = {'sheet_rows': len(rows), 'matched': len(matched), 'unmatched_count': len(unmatched),
               'duplicate_count': len(duplicates), 'to_fill': len(fill), 'conflicts': len(conflicts),
               'source_empty': len(source_empty), 'fallback_count': fallback_count, 'sample_fill': fill[:5],
               'unmatched': unmatched[:60], 'duplicates': duplicates[:20], 'conflict_sample': conflicts[:20]}
    (OUT / 'preview.json').write_text(json.dumps(preview, ensure_ascii=False, indent=2), encoding='utf-8')
    with (OUT / 'fill.csv').open('w', newline='', encoding='utf-8-sig') as handle:
        writer = csv.writer(handle)
        writer.writerow(['站点ID', '项目名称', '站点名称', 'Excel行', '现场完工日期'])
        for item in fill:
            writer.writerow([item['site_id'], item['project'], item['site'], item['row'], item['actual']])
    with (OUT / 'unmatched.csv').open('w', newline='', encoding='utf-8-sig') as handle:
        writer = csv.writer(handle)
        writer.writerow(['Excel行', '项目名称', '站点名称', '现场完工日期', '原因'])
        for item in unmatched:
            writer.writerow([item['row'], item['project'], item['site'], item['actual'], item.get('reason', '')])

    result = {'status': 'preview', **{k: preview[k] for k in ('sheet_rows', 'matched', 'unmatched_count', 'duplicate_count', 'to_fill', 'conflicts', 'source_empty', 'fallback_count')}}
    if apply:
        backup = api('/api/backup', 'POST', {}, token)
        updated, failed = [], []
        for item in fill:
            try:
                api('/api/sites/' + item['site_id'], 'PATCH', {'actual_completed_at': item['actual']}, token)
                check = api('/api/sites/' + item['site_id'])['site']
                if (check.get('actual_completed_at') or '') == item['actual']:
                    updated.append(item)
                else:
                    failed.append({**item, 'reason': 'verification mismatch', 'stored': check.get('actual_completed_at')})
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
