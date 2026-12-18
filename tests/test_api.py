from __future__ import annotations
import base64
from pathlib import Path
import json
import sys
import tempfile
import threading
import unittest
import zipfile
from urllib.request import Request, urlopen
from urllib.error import HTTPError

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from app import LocalServer
from storage import Store


class LocalApiTests(unittest.TestCase):
    def setUp(self):
        artifacts = ROOT / 'test-artifacts'
        artifacts.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=artifacts, prefix='api-')
        self.store = Store(Path(self.temp.name) / 'data')
        self.server = LocalServer(('127.0.0.1', 0), self.store)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'
        self.token = self.server.token

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)
        self.temp.cleanup()

    def call(self, path, method='GET', payload=None, headers=None):
        h = {}
        if method != 'GET':
            h.update({'Content-Type':'application/json','X-Local-Token':self.token,'Origin':self.url})
        h.update(headers or {})
        data = json.dumps(payload if payload is not None else {}).encode() if method != 'GET' else None
        req = Request(self.url + path, data=data, headers=h, method=method)
        try:
            with urlopen(req, timeout=5) as response:
                raw = response.read()
                return response.status, response.headers, raw
        except HTTPError as response:
            return response.code, response.headers, response.read()

    def create_site(self, name='API测试站点'):
        status, _, raw = self.call('/api/sites', 'POST', {'name':name})
        self.assertEqual(status,201,raw)
        return json.loads(raw)['site']

    def test_second_listener_cannot_bind_same_port(self):
        with self.assertRaises(OSError):
            duplicate = LocalServer(self.server.server_address, self.store)
            duplicate.server_close()

    def test_health_and_bootstrap(self):
        status,_,raw = self.call('/api/health')
        self.assertEqual(status,200)
        self.assertTrue(json.loads(raw)['ok'])
        status,headers,raw=self.call('/api/bootstrap')
        value=json.loads(raw)
        self.assertEqual(status,200)
        self.assertEqual(len(value['nodes']),10)
        self.assertEqual(value['token'],self.token)
        self.assertEqual(headers['Cache-Control'],'no-store')
        self.assertNotIn('Access-Control-Allow-Origin',headers)

    def test_create_patch_reopen_and_persist(self):
        site=self.create_site()
        self.assertEqual(len(site['nodes']),10)
        original_id=site['id']
        status,_,raw=self.call('/api/sites/'+original_id,'PATCH',{'nodes':{'acceptance':{'status':'done','date':'2026-11-09','note':'单验已完成'}}})
        self.assertEqual(status,200,raw)
        self.assertEqual(json.loads(raw)['site']['nodes']['acceptance']['status'],'done')
        status,_,raw=self.call('/api/sites/'+original_id,'PATCH',{'nodes':{'acceptance':{'status':'in_progress','due_date':'2026-11-10'}}})
        self.assertEqual(status,200,raw)
        restored=Store(self.store.data_dir).get_site(original_id)
        self.assertEqual(restored['nodes']['acceptance']['status'],'in_progress')
        self.assertEqual(restored['nodes']['acceptance']['due_date'],'2026-11-10')
        self.assertEqual(len(Store(self.store.data_dir).bootstrap()['sites']),1)

    def test_project_owner_update_endpoint(self):
        status,_,raw=self.call('/api/projects','POST',{'name':'负责人接口项目','code':'P-OWN'})
        self.assertEqual(status,201,raw)
        project=json.loads(raw)['project']
        self.assertEqual(project['owner'],'')
        status,_,raw=self.call('/api/projects/'+project['id'],'PATCH',{'owner':'王工'})
        self.assertEqual(status,200,raw)
        self.assertEqual(json.loads(raw)['project']['owner'],'王工')
        self.assertEqual(self.store.bootstrap()['projects'][0]['owner'],'王工')

    def test_focus_flags_update_through_project_and_site_endpoints(self):
        status,_,raw=self.call('/api/projects','POST',{'name':'重点接口项目','code':'P-FOCUS'})
        self.assertEqual(status,201,raw)
        project=json.loads(raw)['project']
        status,_,raw=self.call('/api/projects/'+project['id'],'PATCH',{'focus':1})
        self.assertEqual(status,200,raw)
        self.assertEqual(json.loads(raw)['project']['focus'],1)
        site=self.create_site()
        status,_,raw=self.call('/api/sites/'+site['id'],'PATCH',{'focus':1})
        self.assertEqual(status,200,raw)
        self.assertEqual(json.loads(raw)['site']['focus'],1)
        self.assertEqual(Store(self.store.data_dir).get_site(site['id'])['focus'],1)
        self.assertEqual(Store(self.store.data_dir).bootstrap()['projects'][0]['focus'],1)
        status,_,raw=self.call('/api/sites/'+site['id'],'PATCH',{'focus':0})
        self.assertEqual(status,200,raw)
        self.assertEqual(json.loads(raw)['site']['focus'],0)

    def test_reassignment_without_reason_or_approval(self):
        site=self.create_site()
        status,_,raw=self.call('/api/projects','POST',{'name':'本地新项目','code':'P-001'})
        self.assertEqual(status,201,raw)
        project=json.loads(raw)['project']
        status,_,raw=self.call('/api/sites/'+site['id'],'PATCH',{'project_id':project['id']})
        self.assertEqual(status,200,raw)
        self.assertEqual(json.loads(raw)['site']['project_id'],project['id'])
        status,_,raw=self.call('/api/sites/'+site['id'],'PATCH',{'project_id':None})
        self.assertEqual(status,200,raw)
        self.assertIsNone(json.loads(raw)['site']['project_id'])

    def test_failed_validation_does_not_save(self):
        site=self.create_site()
        status,_,raw=self.call('/api/sites/'+site['id'],'PATCH',{'name':'不可半保存','nodes':{'acceptance':{'due_date':'2026-02-31'}}})
        self.assertEqual(status,400,raw)
        self.assertEqual(self.store.get_site(site['id'])['name'],'API测试站点')
        status,_,_=self.call('/api/sites/'+site['id'],'PATCH',{'nodes':{'wrong-node':{'status':'done'}}})
        self.assertEqual(status,400)
        status,_,_=self.call('/api/sites/'+site['id'],'PATCH',{'nodes':{'safety':{'status':'approved'}}})
        self.assertEqual(status,400)

    def test_reject_cross_origin_and_invalid_local_token(self):
        status,_,_=self.call('/api/sites','POST',{'name':'禁止'},{'Origin':'https://example.invalid'})
        self.assertEqual(status,403)
        status,_,_=self.call('/api/sites','POST',{'name':'禁止'},{'X-Local-Token':'wrong'})
        self.assertEqual(status,403)
        status,_,_=self.call('/api/sites','POST',{'name':'禁止'},{'Sec-Fetch-Site':'cross-site'})
        self.assertEqual(status,403)
        self.assertEqual(len(self.store.bootstrap()['sites']),0)

    def test_reject_host_rebinding_and_directory_listing(self):
        status,_,_=self.call('/api/bootstrap',headers={'Host':'attacker.invalid'})
        self.assertEqual(status,403)
        for path in ['/data/flow.sqlite3','/../data/flow.sqlite3','/storage.py','/seed/progress.csv']:
            status,_,_=self.call(path)
            self.assertEqual(status,404,path)

    def test_safe_attachment_and_csv_export(self):
        site=self.create_site('=NOT_A_FORMULA')
        content='本地资料内容'.encode()
        status,_,raw=self.call('/api/sites/'+site['id']+'/attachments','POST',{'node_id':'acceptance','filename':'验收资料.txt','content_base64':base64.b64encode(content).decode()})
        self.assertEqual(status,201,raw)
        info=json.loads(raw)['attachment']
        status,headers,raw=self.call('/api/attachments/'+info['id'])
        self.assertEqual(status,200)
        self.assertEqual(raw,content)
        self.assertIn('attachment',headers['Content-Disposition'])
        self.assertEqual(headers['X-Content-Type-Options'],'nosniff')
        status,_,raw=self.call('/api/export')
        self.assertEqual(status,200)
        self.assertTrue(raw.startswith(b'\xef\xbb\xbf'))
        self.assertNotIn('\n=NOT_A_FORMULA',raw.decode('utf-8-sig'))

    def test_resource_entry_name_json_contract_default_manual_empty_and_reopen(self):
        site = self.create_site('默认工程名称')
        self.assertEqual(site['resource_entry_name'], '默认工程名称')
        self.assertIs(site['resource_entry_name_is_default'], True)
        path = '/api/sites/' + site['id']
        status, _, raw = self.call(path, 'PATCH', {'resource_entry_name':'独立资管录入名称'})
        self.assertEqual(status, 200, raw)
        manual = json.loads(raw)['site']
        self.assertEqual(manual['name'], site['name'])
        self.assertEqual(manual['resource_entry_name'], '独立资管录入名称')
        self.assertIs(manual['resource_entry_name_is_default'], False)
        self.assertEqual(manual['nodes'], site['nodes'])
        status, _, raw = self.call(path, 'PATCH', {'resource_entry_name':''})
        self.assertEqual(status, 200, raw)
        cleared = json.loads(raw)['site']
        self.assertEqual(cleared['resource_entry_name'], '')
        self.assertIs(cleared['resource_entry_name_is_default'], False)
        self.assertEqual(Store(self.store.data_dir).get_site(site['id']), cleared)
        state = json.loads(self.call('/api/bootstrap')[2])
        self.assertEqual(state['meta']['schema_version'], 5)
        self.assertEqual(state['sites'], [cleared])
        status, _, raw = self.call('/api/sites', 'POST', {
            'name':'创建工程', 'resource_entry_name':'创建时独立资管名'})
        self.assertEqual(status, 201, raw)
        created = json.loads(raw)['site']
        self.assertEqual(created['resource_entry_name'], '创建时独立资管名')
        self.assertIs(created['resource_entry_name_is_default'], False)

    def test_resource_entry_name_http_validation_errors_are_atomic(self):
        site = self.create_site('不可部分改写')
        path = '/api/sites/' + site['id']
        invalid = [{'resource_entry_name':True}, {'resource_entry_name':[]},
                   {'resource_entry_name':'含\x00空字符'}, {'resource_entry_name':'名' * 1001},
                   {'resource_entry_name':'禁止', 'resource_entry_name_is_default':False},
                   {'resource_entry_name':'禁止', 'nodes':{'resources':{'date':'2025-02-30'}}}]
        for patch in invalid:
            with self.subTest(patch=repr(patch)[:100]):
                status, _, raw = self.call(path, 'PATCH', {'name':'不得半保存', **patch})
                self.assertEqual(status, 400, raw)
                self.assertEqual(self.store.get_site(site['id']), site)
        for fields in invalid[:-1]:
            status, _, raw = self.call('/api/sites', 'POST', {'name':'不得新增', **fields})
            self.assertEqual(status, 400, raw)
        self.assertEqual(len(self.store.bootstrap()['sites']), 1)

    def test_backup_and_missing_record(self):
        self.create_site()
        status,_,raw=self.call('/api/backup','POST',{})
        self.assertEqual(status,200,raw)
        info=json.loads(raw)
        self.assertTrue(Path(info['path']).exists())
        status,_,_=self.call('/api/sites/missing-record','PATCH',{'notes':'nothing'})
        self.assertEqual(status,404)

    def test_backup_zip_import_endpoint_and_onedrive_status(self):
        site=self.create_site('ZIP导入前')
        status,_,raw=self.call('/api/backup','POST',{})
        self.assertEqual(status,200,raw)
        snapshot=json.loads(raw)
        source=Path(snapshot['path'])
        archive=Path(self.temp.name)/'telecom-backup.zip'
        with zipfile.ZipFile(archive,'w',zipfile.ZIP_DEFLATED) as bundle:
            bundle.write(source/'flow.sqlite3','20260101-test/flow.sqlite3')
        status,_,raw=self.call('/api/sites/'+site['id'])
        current=json.loads(raw)['site']
        status,_,raw=self.call('/api/sites/'+site['id'],'PATCH',{'name':'ZIP导入后'})
        self.assertEqual(status,200,raw)
        request=Request(self.url+'/api/backups/import?filename=telecom-backup.zip',
                        data=archive.read_bytes(),
                        headers={'Content-Type':'application/zip','X-Local-Token':self.token,'Origin':self.url},
                        method='POST')
        with urlopen(request,timeout=10) as response:
            self.assertEqual(response.status,200)
            imported=json.loads(response.read())['import']
        self.assertEqual(self.store.get_site(site['id'])['name'],'ZIP导入前')
        self.assertEqual(imported['restore']['restored'],imported['backup'])
        status,_,raw=self.call('/api/onedrive-backup')
        self.assertEqual(status,200,raw)
        self.assertIn('configured',json.loads(raw))

    def test_ai_token_read_patch_audit_and_revoke(self):
        site=self.create_site('AI接口站点')
        status,_,raw=self.call('/api/ai/clients','POST',{'name':'API AI 测试','permissions':'read,write'})
        self.assertEqual(status,201,raw)
        created=json.loads(raw)
        token=created['token']
        self.assertTrue(token.startswith('ai_'))
        auth={'Authorization':'Bearer '+token}
        status,_,raw=self.call('/api/ai/v1/meta',headers=auth)
        self.assertEqual(status,200,raw)
        self.assertEqual(json.loads(raw)['schema_version'],5)
        status,_,raw=self.call('/api/ai/v1/overview',headers=auth)
        self.assertEqual(status,200,raw)
        self.assertGreater(json.loads(raw)['total_sites'],0)
        status,_,raw=self.call('/api/ai/v1/sites/'+site['id'],headers=auth)
        self.assertEqual(status,200,raw)
        status,_,raw=self.call('/api/ai/v1/sites/'+site['id'],'PATCH',{'notes':'AI 修改备注'},headers=auth)
        self.assertEqual(status,200,raw)
        self.assertEqual(json.loads(raw)['site']['notes'],'AI 修改备注')
        status,_,raw=self.call('/api/ai/audit?limit=30',headers={'X-Local-Token':self.token})
        self.assertEqual(status,200,raw)
        audit=json.loads(raw)['audit']
        self.assertTrue(any(item['action']=='write' and item['entity_id']==site['id'] for item in audit))
        client_id=created['client']['id']
        status,_,raw=self.call('/api/ai/clients/'+client_id,'DELETE')
        self.assertEqual(status,200,raw)
        status,_,raw=self.call('/api/ai/v1/meta',headers=auth)
        self.assertEqual(status,401,raw)



    def test_summary_endpoint_returns_small_aggregate_without_site_rows(self):
        status, _, raw = self.call('/api/summary')
        self.assertEqual(status, 200)
        payload = json.loads(raw)
        self.assertNotIn('sites', payload)
        for key in ('total_sites', 'total_projects', 'nodes', 'pending', 'overdue', 'design_pending', 'material_documents'):
            self.assertIn(key, payload)
        self.assertIsInstance(payload['nodes'], dict)

if __name__=='__main__':
    unittest.main()

