"""Mark only materials workflow status done for all project-assigned sites, with backup/audit."""
import argparse
import copy
import json
from datetime import datetime
from pathlib import Path
from release_materials import PROD, DB, digest, fingerprint
from verify_release_materials import request
from complete_2024_2025_workflows import verify_database


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    assert request('/api/health')['app'] == 'telecom-flow'
    boot = request('/api/bootstrap')
    assert Path(boot['meta']['db_path']).resolve() == DB and str(boot['meta']['schema_version']) == '3'
    assert 'materials' in {n['id'] for n in boot['nodes']}
    project_ids = {p['id'] for p in boot['projects']}
    assert all(not s['project_id'] or s['project_id'] in project_ids for s in boot['sites'])
    sites = [s for s in boot['sites'] if s['project_id'] in project_ids]
    pending = [s for s in sites if s['nodes']['materials']['status'] != 'done']
    report = {'projects': len(project_ids), 'target_sites': len(sites), 'already_done': len(sites)-len(pending),
              'changes_needed': len(pending), 'unassigned_untouched': sum(not s['project_id'] for s in boot['sites'])}
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)
    if not args.apply:
        return
    assert len(project_ids) == 21 and len(sites) == 307, 'Inspected project scope changed'
    folder = Path(request('/api/backup', 'POST', {}, boot['token'])['path']).resolve()
    backup_db = folder / 'flow.sqlite3'
    assert folder.is_relative_to(PROD / 'data/backups') and backup_db.is_file()
    assert fingerprint(backup_db) == fingerprint(DB), 'Database changed during backup; no mutation started'
    fresh = request('/api/bootstrap')
    assert fresh['projects'] == boot['projects'] and fresh['sites'] == boot['sites'], 'Concurrent edit before mutation'
    runtime = {p: digest(PROD / p) for p in ['app.py', 'storage.py', 'materials.py', 'static/app.js',
               'static/styles.css', 'static/materials.js', 'desktop_launcher.pyw', '启动平台.cmd']}
    report.update(status='in_progress', started_at=datetime.now().isoformat(), backup=str(folder),
                  target_nodes=['materials'], target_site_ids=[s['id'] for s in sites],
                  project_details=boot['projects'], patched_site_ids=[])
    journal = folder / 'project-materials-completion-audit.json'
    def save():
        journal.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
    save()
    try:
        for site in pending:
            current = request('/api/sites/' + site['id'])['site']
            assert current == site, 'Concurrent edit; stopped before changing ' + site['id']
            result = request('/api/sites/' + site['id'], 'PATCH',
                             {'nodes': {'materials': {'status': 'done'}}}, fresh['token'])['site']
            expected = copy.deepcopy(site)
            expected['nodes']['materials']['status'] = 'done'
            expected['updated_at'] = result['updated_at']
            assert result == expected, 'Unexpected API response for ' + site['id']
            report['patched_site_ids'].append(site['id'])
            save()
        after = request('/api/bootstrap')
        assert after['projects'] == boot['projects']
        final_sites = [s for s in after['sites'] if s['project_id'] in project_ids]
        assert {s['id'] for s in final_sites} == set(report['target_site_ids'])
        assert all(s['nodes']['materials']['status'] == 'done' for s in final_sites)
        changed, tables = verify_database(backup_db, set(report['target_site_ids']),
                                         set(report['patched_site_ids']), node_ids=('materials',))
        assert changed == len(pending)
        assert all(digest(PROD / p) == h for p, h in runtime.items())
        report.update(status='completed', completed_at=datetime.now().isoformat(), changed_node_statuses=changed,
                      all_project_materials_done=len(final_sites), unrelated_data_unchanged=True,
                      runtime_unchanged=True, integrity='ok', after_tables=tables)
        save()
        marker = PROD / ('已立项站点物资申领完成更新-' + folder.name + '.json')
        assert not marker.exists()
        marker.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
        print(json.dumps({k: report[k] for k in ['status', 'projects', 'all_project_materials_done',
                         'changed_node_statuses', 'unassigned_untouched', 'unrelated_data_unchanged', 'backup']},
                         ensure_ascii=False, indent=2), flush=True)
    except BaseException as exc:
        report.update(status='interrupted', error=str(exc))
        save()
        raise


if __name__ == '__main__':
    main()
