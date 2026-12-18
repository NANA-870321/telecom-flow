"""Exercise the materials HTTP contract on ephemeral fixture-only listeners."""
import json
import sqlite3
import unittest
import uuid
from unittest import mock

import test_api
import test_materials


class MaterialsApiTests(unittest.TestCase):
    setUp = test_api.LocalApiTests.setUp
    tearDown = test_api.LocalApiTests.tearDown
    call = test_api.LocalApiTests.call

    def create(self, **fields):
        status, _, raw = self.call('/api/materials/documents', 'POST', {'id':str(uuid.uuid4()), **fields})
        self.assertEqual(status, 201, raw)
        return json.loads(raw)['document']

    def test_bootstrap_create_retry_get_and_version_conflict(self):
        status, _, raw = self.call('/api/materials/bootstrap')
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw)['summary']['document_count'], 0)
        doc = self.create(number='P1', channel='paper')
        status, _, raw = self.call('/api/materials/documents', 'POST', {'id':doc['id'], 'notes':'retry'})
        self.assertIn(status, (200,201), raw)
        self.assertEqual(json.loads(raw)['document'], doc)
        path = '/api/materials/documents/' + doc['id']
        status, _, raw = self.call(path)
        self.assertEqual(json.loads(raw)['document'], doc)
        status, _, raw = self.call(path, 'PATCH', {'version':1, 'person':'新经办人'})
        self.assertEqual(status,200,raw)
        self.assertEqual(json.loads(raw)['document']['version'],2)
        status, _, raw = self.call(path, 'PATCH', {'version':1, 'notes':'stale'})
        self.assertEqual(status,409,raw)
        self.assertEqual(json.loads(raw)['current_version'],2)
        status, _, raw = self.call('/api/materials/documents', 'POST', {'id':str(uuid.uuid4()), 'number':'P1', 'channel':'paper'})
        self.assertEqual(status,409,raw)

    def test_materials_security_validation_and_missing_paths(self):
        for headers in ({'Origin':'https://bad.invalid'}, {'X-Local-Token':'bad'}, {'Sec-Fetch-Site':'cross-site'}, {'Host':'bad.invalid'}):
            status, _, _ = self.call('/api/materials/documents', 'POST', {'id':str(uuid.uuid4())}, headers)
            self.assertEqual(status,403)
        for path in ('/api/materials/bootstrap', '/api/materials/export', '/api/materials/history'):
            status, _, _ = self.call(path, headers={'Sec-Fetch-Site':'cross-site'})
            self.assertEqual(status,403)
        for path in ('/api/materials/documents/'+str(uuid.uuid4()), '/api/materials/sites/'+str(uuid.uuid4())):
            self.assertEqual(self.call(path)[0],404)
        doc = self.create()
        path = '/api/materials/documents/'+doc['id']
        for payload in ({}, {'version':True}, {'version':1,'source_rows':[]}, {'version':1,'status':'approved'}):
            self.assertEqual(self.call(path, 'PATCH', payload)[0],400)
        self.assertEqual(self.call('/api/materials/import-legacy', 'POST', {'path':'D:/arbitrary'})[0],400)

    def test_links_unlink_sites_export_history(self):
        a, b = self.create(), self.create()
        path = '/api/materials/documents/'+a['id']
        for action in ('links','links','unlink','unlink'):
            status, _, raw = self.call(path+'/'+action, 'POST', {'related_id':b['id']})
            self.assertEqual(status,200,raw)
            self.assertEqual(len(json.loads(raw)['document']['related_documents']),int(action=='links'))
        self.assertEqual(self.call(path+'/links', 'POST', {'related_id':a['id']})[0],400)
        self.assertEqual(self.call(path+'/links', 'POST', {'related_id':str(uuid.uuid4())})[0],404)
        self.assertEqual(self.call(path+'/links', 'POST', {'related_id':b['id'], 'quantity':'1'})[0],400)
        site = self.store.create_site({'name':'A'})
        status, _, raw = self.call('/api/materials/sites/'+site['id'])
        self.assertEqual(status,200,raw)
        self.assertEqual(json.loads(raw)['summaries'],[])
        status, headers, raw = self.call('/api/materials/export')
        self.assertEqual(status,200,raw)
        self.assertIn('text/csv',headers['Content-Type'])
        self.assertTrue(raw.startswith(b'\xef\xbb\xbf'))
        status, _, raw = self.call('/api/materials/history')
        self.assertEqual(status,200,raw)
        self.assertEqual(json.loads(raw)['rows'],[])

    def test_partial_actual_quantity_http_round_trip_and_atomic_cap_validation(self):
        site = self.store.create_site({'name':'实际领用站点'})
        ln = test_materials.line('10', [(site['id'],'3')])
        ln['actual_quantity'] = '4'
        doc = self.create(channel='paper',mode='physical',status='received',lines=[ln])
        self.assertEqual(doc['lines'][0]['allocatable_quantity'],'4')
        self.assertEqual(doc['lines'][0]['unallocated_quantity'],'1')
        path = '/api/materials/documents/'+doc['id']
        ln['allocations'][0]['quantity'] = '4.000001'
        status, _, raw = self.call(path, 'PATCH', {'version':1,'notes':'must not save','lines':[ln]})
        self.assertEqual(status,400,raw)
        self.assertEqual(json.loads(self.call(path)[2])['document'],doc)
        summary = json.loads(self.call('/api/materials/sites/'+site['id'])[2])
        self.assertEqual(summary['summaries'][0]['physical_quantity'],'3')
        self.assertEqual(summary['summaries'][0]['writeoff_quantity'],'0')

    def test_legacy_fixed_manifest_import_http_idempotence_and_hash_conflict(self):
        manifest = test_materials.LegacyAndEdgeTests.manifest(self)
        seed = self.store.data_dir.parent / 'seed'
        seed.mkdir()
        path = seed / 'materials_legacy.json'
        path.write_text(json.dumps(manifest),encoding='utf-8')
        self.store._materials_seed_path = path
        for already in (False,True):
            status, _, raw = self.call('/api/materials/import-legacy','POST',{})
            self.assertEqual(status,200,raw)
            self.assertEqual(json.loads(raw)['already_imported'],already)
        history = json.loads(self.call('/api/materials/history')[2])
        self.assertEqual(history['rows'],manifest['raw_records'])
        manifest['source']['sha256'] = 'b'*64
        path.write_text(json.dumps(manifest),encoding='utf-8')
        self.assertEqual(self.call('/api/materials/import-legacy','POST',{})[0],409)
        self.assertEqual(self.call('/api/materials/import-legacy','POST',{'path':'D:/elsewhere'})[0],400)

    def test_busy_locked_are_503_but_other_database_errors_are_500(self):
        for code, expected in ((sqlite3.SQLITE_BUSY,503),(sqlite3.SQLITE_LOCKED | (1 << 8),503),(sqlite3.SQLITE_IOERR,500)):
            exc = sqlite3.OperationalError('simulated database error')
            exc.sqlite_errorcode = code
            with mock.patch.object(self.store,'materials_bootstrap',side_effect=exc):
                self.assertEqual(self.call('/api/materials/bootstrap')[0],expected)

    def test_new_static_allowlist_security_headers_and_health_version(self):
        # Use a fixture static directory: frontend may still be writing its bundle.
        static = self.store.data_dir.parent / 'static'
        static.mkdir()
        (static / 'materials.js').write_text('/* fixture */', encoding='utf-8')
        self.server.static_dir = static
        for path in ('/materials.js','/static/materials.js'):
            status, headers, raw = self.call(path)
            self.assertEqual(status,200,raw)
            self.assertEqual(headers['X-Content-Type-Options'],'nosniff')
            self.assertEqual(headers['X-Frame-Options'],'DENY')
            self.assertIn("script-src 'self'",headers['Content-Security-Policy'])
            self.assertNotIn('Access-Control-Allow-Origin', headers)
        self.assertEqual(json.loads(self.call('/api/health')[2])['version'],'0.2.0')


if __name__ == '__main__':
    unittest.main()
