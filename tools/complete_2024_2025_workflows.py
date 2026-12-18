"""Explicit operator bulk correction via the original authenticated API, never SQL writes."""
import argparse
import copy
import json
import re
import sqlite3
from collections import Counter
from contextlib import closing
from datetime import datetime
from pathlib import Path
from release_materials import DEV, PROD, DB, fingerprint, digest
from verify_release_materials import request

NODE_IDS = ('safety', 'start', 'supervision', 'completion', 'acceptance', 'settlement', 'materials')
YEAR = re.compile(r'(?<!\d)(2024|2025)年')


def scope(boot):
    projects = {p['id']: p for p in boot['projects'] if YEAR.search(p['name'])}
    sites = [s for s in boot['sites'] if s['project_id'] in projects]
    return projects, sites


def summary(boot, projects, sites):
    labels = {n['id']: n['label'] for n in boot['nodes']}
    return {
        'projects': len(projects), 'sites': len(sites), 'node_slots': len(sites) * len(NODE_IDS),
        'by_year': {y: {'projects': sum(YEAR.search(p['name'])[1] == y for p in projects.values()),
                        'sites': sum(YEAR.search(projects[s['project_id']]['name'])[1] == y for s in sites)}
                    for y in ('2024', '2025')},
        'before_statuses': {n: {'label': labels[n], **dict(Counter(s['nodes'][n]['status'] for s in sites))} for n in NODE_IDS},
        'status_changes_needed': sum(s['nodes'][n]['status'] != 'done' for s in sites for n in NODE_IDS),
        'sites_needing_changes': sum(any(s['nodes'][n]['status'] != 'done' for n in NODE_IDS) for s in sites),
    }


def rows(db, table):
    with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return [dict(r) for r in cx.execute('SELECT * FROM "' + table + '"')]


def verify_database(backup_db, target_ids, patched_ids, node_ids=NODE_IDS):
    before, after = fingerprint(backup_db), fingerprint(DB)
    assert before.keys() == after.keys()
    for table in before:
        if table not in ('nodes', 'sites', 'meta'):
            assert before[table] == after[table], f'Unrelated table differs: {table}'
    original = {(r['site_id'], r['node_id']): r for r in rows(backup_db, 'nodes')}
    current = {(r['site_id'], r['node_id']): r for r in rows(DB, 'nodes')}
    assert original.keys() == current.keys()
    changed = 0
    for key, old in original.items():
        expected = old.copy()
        if key[0] in target_ids and key[1] in node_ids:
            expected['status'] = 'done'
        assert current[key] == expected, f'Unexpected node difference: {key}'
        changed += old['status'] != current[key]['status']
    original_sites = {r['id']: r for r in rows(backup_db, 'sites')}
    current_sites = {r['id']: r for r in rows(DB, 'sites')}
    assert original_sites.keys() == current_sites.keys()
    for sid, old in original_sites.items():
        new = current_sites[sid].copy()
        if sid in patched_ids:
            new['updated_at'] = old['updated_at']
        assert new == old, f'Unexpected site field difference: {sid}'
    old_meta = {r['key']: r['value'] for r in rows(backup_db, 'meta') if r['key'] != 'updated_at'}
    new_meta = {r['key']: r['value'] for r in rows(DB, 'meta') if r['key'] != 'updated_at'}
    assert old_meta == new_meta
    with closing(sqlite3.connect(DB.as_uri() + '?mode=ro', uri=True)) as cx:
        assert cx.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
        assert list(cx.execute('PRAGMA foreign_key_check')) == []
    return changed, after


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true', help='Without this flag only print the scope.')
    args = parser.parse_args()
    assert request('/api/health')['app'] == 'telecom-flow'
    boot = request('/api/bootstrap')
    assert Path(boot['meta']['db_path']).resolve() == DB and str(boot['meta']['schema_version']) == '3'
    assert {n['id'] for n in boot['nodes'] if n['group'] == 'main'} == set(NODE_IDS[:-1])
    projects, sites = scope(boot)
    report = summary(boot, projects, sites)
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)
    if not args.apply:
        return
    # Pin the explicitly inspected scope, rather than silently widening an operator correction.
    assert len(projects) == 16 and len(sites) == 241
    assert report['by_year'] == {'2024': {'projects': 8, 'sites': 112}, '2025': {'projects': 8, 'sites': 129}}
    folder = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
    backup_db = folder / 'flow.sqlite3'
    assert folder.is_relative_to(PROD / 'data/backups') and backup_db.is_file()
    assert fingerprint(backup_db) == fingerprint(DB), 'Data changed during backup; no status updates started'
    fresh = request('/api/bootstrap')
    assert fresh['sites'] == boot['sites'] and fresh['projects'] == boot['projects'], 'Scope changed before update'
    token = fresh['token']
    runtime = {p: digest(PROD / p) for p in ['app.py', 'storage.py', 'materials.py', 'static/app.js',
               'static/styles.css', 'static/materials.js', 'desktop_launcher.pyw', '启动平台.cmd']}
    report.update(status='in_progress', started_at=datetime.now().isoformat(), backup=str(folder),
                  target_nodes=list(NODE_IDS), project_details=list(projects.values()),
                  target_site_ids=[s['id'] for s in sites], patched_site_ids=[])
    journal = folder / '2024-2025-workflow-completion-audit.json'
    def save():
        journal.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    save()
    try:
        for site in sites:
            changes = {n: {'status': 'done'} for n in NODE_IDS if site['nodes'][n]['status'] != 'done'}
            if not changes:
                continue
            current = request('/api/sites/' + site['id'])['site']
            assert current == site, f'Site changed concurrently; stopped before modifying: {site["id"]}'
            result = request('/api/sites/' + site['id'], 'PATCH', {'nodes': changes}, token)['site']
            expected = copy.deepcopy(site)
            for n in changes:
                expected['nodes'][n]['status'] = 'done'
            expected['updated_at'] = result['updated_at']
            assert result == expected, f'Unexpected API response for {site["id"]}'
            report['patched_site_ids'].append(site['id'])
            save()
        after_boot = request('/api/bootstrap')
        after_projects, after_sites = scope(after_boot)
        assert after_projects == projects and {s['id'] for s in after_sites} == set(report['target_site_ids'])
        assert all(s['nodes'][n]['status'] == 'done' for s in after_sites for n in NODE_IDS)
        changes, after_tables = verify_database(backup_db, set(report['target_site_ids']), set(report['patched_site_ids']))
        assert changes == report['status_changes_needed']
        assert all(digest(PROD / p) == h for p, h in runtime.items())
        report.update(status='completed', completed_at=datetime.now().isoformat(), changed_node_statuses=changes,
                      changed_sites=len(report['patched_site_ids']), all_target_node_slots_done=len(after_sites)*7,
                      unrelated_data_unchanged=True, runtime_unchanged=True, integrity='ok', after_tables=after_tables)
        save()
        marker = PROD / ('2024-2025项目节点完成更新-' + folder.name + '.json')
        assert not marker.exists()
        marker.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
        print(json.dumps({k: report[k] for k in ('status', 'projects', 'sites', 'by_year', 'changed_sites',
                         'changed_node_statuses', 'all_target_node_slots_done', 'unrelated_data_unchanged', 'backup')},
                         ensure_ascii=False, indent=2), flush=True)
    except BaseException as exc:
        report.update(status='interrupted', error=str(exc))
        save()
        raise


if __name__ == '__main__':
    main()
