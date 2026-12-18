"""Schema5 material standards: 4->5 migration, CRUD API, token and atomicity.

Every writable database lives in a temporary directory owned by this test class.
The 392-site fixture is generated locally; no production store is opened and no
listening port other than an ephemeral 127.0.0.1 fixture is used.
"""
import json
import sqlite3
import sys
import tempfile
import unittest
import uuid
from contextlib import closing
from datetime import datetime
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
TEST_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import materials
import test_api
from storage import NODE_IDS, Store, ValidationError


def snapshot(path, columns=None):
    """Read every existing table and its original columns, including raw JSON."""
    with closing(sqlite3.connect(path)) as db:
        if columns is None:
            tables = [row[0] for row in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
            columns = {table: [row[1] for row in db.execute(
                f'PRAGMA table_info("{table}")')] for table in tables}
        rows = {}
        for table, fields in columns.items():
            projection = ','.join('"' + field + '"' for field in fields)
            rows[table] = db.execute(
                f'SELECT {projection} FROM "{table}" ORDER BY rowid').fetchall()
        return columns, rows


class MaterialSpecApiTests(unittest.TestCase):
    setUp = test_api.LocalApiTests.setUp
    tearDown = test_api.LocalApiTests.tearDown
    call = test_api.LocalApiTests.call
    create_site = test_api.LocalApiTests.create_site

    def specs(self):
        status, _, raw = self.call('/api/materials/specs')
        self.assertEqual(status, 200, raw)
        return json.loads(raw)['specs']

    def count(self):
        return len(self.specs())

    def post(self, name, spec, unit):
        return self.call('/api/materials/specs', 'POST',
                         {'name': name, 'spec': spec, 'unit': unit})

    def test_get_is_seeded_sorted_trimmed_and_json_safe(self):
        status, headers, raw = self.call('/api/materials/specs')
        self.assertEqual(status, 200, raw)
        body = json.loads(raw)
        self.assertEqual(set(body), {'specs'})
        specs = body['specs']
        self.assertEqual(len(specs), 49)
        for item in specs:
            self.assertEqual(set(item), {'id', 'name', 'spec', 'unit',
                                         'created_at', 'updated_at'})
            self.assertIsInstance(item['id'], str)
            datetime.fromisoformat(item['created_at'])
            datetime.fromisoformat(item['updated_at'])
        # SQLite NOCASE is ASCII-only; lower() matches it for these names.
        order = [(item['name'].lower(), item['spec'], item['unit'], item['id'])
                 for item in specs]
        self.assertEqual(order, sorted(order))
        self.assertEqual({(item['name'], item['spec'], item['unit']) for item in specs},
                         set(materials.MATERIAL_SPEC_SEED))
        self.assertIn(('光缆接头盒', '96 芯', '个'),
                      {(item['name'], item['spec'], item['unit']) for item in specs})
        self.assertEqual({item['unit'] for item in specs},
                         {'个', '根', '公里', '台', '米', '公斤', '块'})
        # GET is a read-only local page call and needs no write token.
        self.assertEqual(headers['Cache-Control'], 'no-store')
        self.assertNotIn('Access-Control-Allow-Origin', headers)
        self.assertEqual(
            self.call('/api/materials/specs', headers={'Sec-Fetch-Site': 'cross-site'})[0],
            403)

    def test_post_create_trim_duplicate_limits_nul_and_atomicity(self):
        before = self.count()
        status, _, raw = self.post('  测试物料  ', '  规格 A | 1  ', ' 个 ')
        self.assertEqual(status, 201, raw)
        created = json.loads(raw)['spec']
        self.assertEqual((created['name'], created['spec'], created['unit']),
                         ('测试物料', '规格 A | 1', '个'))
        self.assertEqual(self.count(), before + 1)
        self.assertIn(created, self.specs())

        for duplicate in (('测试物料', '规格 A | 1', '个'),
                          (' 测试物料 ', ' 规格 A | 1 ', ' 个 ')):
            status, _, raw = self.post(*duplicate)
            self.assertEqual(status, 409, raw)
            self.assertIn('物料标准已存在', json.loads(raw)['error'])
            self.assertEqual(self.count(), before + 1)

        invalid = [
            {}, {'name': 'x'}, {'name': 'x', 'spec': 'y'},
            {'name': 'x', 'spec': 'y', 'unit': '个', 'extra': 1},
            {'name': 1, 'spec': 'y', 'unit': '个'},
            {'name': True, 'spec': 'y', 'unit': '个'},
            {'name': ['x'], 'spec': 'y', 'unit': '个'},
            {'name': None, 'spec': 'y', 'unit': '个'},
            {'name': 'x', 'spec': {'a': 1}, 'unit': '个'},
            {'name': '', 'spec': 'y', 'unit': '个'},
            {'name': '   ', 'spec': 'y', 'unit': '个'},
            {'name': 'x', 'spec': '\t\n', 'unit': '个'},
            {'name': 'a\x00b', 'spec': 'y', 'unit': '个'},
            {'name': 'x', 'spec': 'y\x00z', 'unit': '个'},
            {'name': 'x', 'spec': 'y', 'unit': '个\x00'},
            {'name': '名' * 201, 'spec': 'y', 'unit': '个'},
            {'name': 'x', 'spec': '规' * 301, 'unit': '个'},
            {'name': 'x', 'spec': 'y', 'unit': '单' * 31},
        ]
        for payload in invalid:
            with self.subTest(payload=repr(payload)[:80]):
                status, _, raw = self.call('/api/materials/specs', 'POST', payload)
                self.assertEqual(status, 400, raw)
                self.assertEqual(self.count(), before + 1)
        # Boundary values are accepted after trimming, not rejected by padding.
        status, _, raw = self.post(' ' + '名' * 200 + ' ', '规' * 300, '单' * 30)
        self.assertEqual(status, 201, raw)
        self.assertEqual(len(json.loads(raw)['spec']['unit']), 30)

    def test_patch_partial_conflict_and_atomic_rollback(self):
        first = json.loads(self.post('补丁甲', 'S1', '个')[2])['spec']
        second = json.loads(self.post('补丁乙', 'S2', '个')[2])['spec']
        path = '/api/materials/specs/' + second['id']
        status, _, raw = self.call(path, 'PATCH', {'unit': ' 台 '})
        self.assertEqual(status, 200, raw)
        changed = json.loads(raw)['spec']
        self.assertEqual((changed['name'], changed['spec'], changed['unit']),
                         ('补丁乙', 'S2', '台'))
        self.assertEqual(changed['created_at'], second['created_at'])

        status, _, raw = self.call(path, 'PATCH', {'name': first['name'],
                                                   'spec': first['spec'],
                                                   'unit': first['unit']})
        self.assertEqual(status, 409, raw)
        self.assertIn('物料标准已存在', json.loads(raw)['error'])
        self.assertEqual(next(item for item in self.specs()
                              if item['id'] == second['id']), changed)
        for payload in ({}, {'name': ''}, {'name': 'x\x00y'}, {'name': '名' * 201},
                        {'spec': 'y', 'other': 1}):
            with self.subTest(payload=payload):
                self.assertEqual(self.call(path, 'PATCH', payload)[0], 400)
                self.assertEqual(next(item for item in self.specs()
                                      if item['id'] == second['id']), changed)
        self.assertEqual(self.call('/api/materials/specs/' + str(uuid.uuid4()),
                                   'PATCH', {'unit': '个'})[0], 404)

    def test_delete_unused_used_unknown_and_token(self):
        created = json.loads(self.post('待删除', 'D1', '根')[2])['spec']
        path = '/api/materials/specs/' + created['id']
        self.assertEqual(self.call(path, 'DELETE', headers={'X-Local-Token': ''})[0], 403)
        self.assertIn(created, self.specs())
        status, _, raw = self.call(path, 'DELETE')
        self.assertEqual(status, 200, raw)
        self.assertEqual(json.loads(raw), {'deleted': True})
        self.assertNotIn(created, self.specs())
        self.assertEqual(self.call(path, 'DELETE')[0], 404)
        self.assertEqual(self.call('/api/materials/specs/' + str(uuid.uuid4()),
                                   'DELETE')[0], 404)

        used = json.loads(self.post('已用物料', 'GYTS|24芯', '公里')[2])['spec']
        site = self.create_site('物料标准使用站点')
        document = {
            'id': str(uuid.uuid4()), 'channel': 'paper', 'mode': 'physical',
            'status': 'requested', 'date': '2026-01-02', 'person': '经办人',
            'lines': [{'id': str(uuid.uuid4()), 'material_name': '已用物料',
                       'spec': 'GYTS|24芯', 'unit': '公里', 'quantity': '1',
                       'allocations': [{'id': str(uuid.uuid4()),
                                        'site_id': site['id'], 'quantity': '1'}]}],
        }
        status, _, raw = self.call('/api/materials/documents', 'POST', document)
        self.assertEqual(status, 201, raw)
        # Material lines are trimmed on write; simulate historical spacing to
        # prove the usage check compares TRIM(name/spec/unit).
        with closing(sqlite3.connect(self.store.db_path)) as db, db:
            db.execute("UPDATE material_lines SET material_name=' '||material_name||' ', "
                       "spec=' '||spec||' ', unit=' '||unit||' '")
        status, _, raw = self.call('/api/materials/specs/' + used['id'], 'DELETE')
        self.assertEqual(status, 409, raw)
        self.assertEqual(json.loads(raw)['error'], '该标准已被物料明细使用，不能删除')
        self.assertIn(used, self.specs())
        retained = self.store.get_material_document(document['id'])['lines'][0]
        self.assertEqual(retained['material_name'].strip(), '已用物料')

    def test_missing_token_cross_origin_and_bad_json_are_rejected(self):
        before = self.count()
        for headers in ({'X-Local-Token': ''}, {'X-Local-Token': 'wrong'},
                        {'Origin': 'https://bad.invalid'},
                        {'Sec-Fetch-Site': 'cross-site'}):
            status, _, raw = self.call('/api/materials/specs', 'POST',
                                       {'name': '禁止', 'spec': 'x', 'unit': '个'},
                                       headers)
            self.assertEqual(status, 403, raw)
            self.assertEqual(self.count(), before)
        status, _, raw = self.call('/api/materials/specs', 'POST',
                                   {'name': '禁止', 'spec': 'x', 'unit': '个'},
                                   {'Content-Type': 'text/plain'})
        self.assertEqual(status, 415, raw)
        self.assertEqual(self.count(), before)


class Schema5MigrationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='material-specs-', dir=TEST_DIR)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path = self.root / 'flow.sqlite3'

    def schema4_fixture(self):
        """A real v4 database shape, then remove schema5's table."""
        with closing(sqlite3.connect(self.path)) as db, db:
            Store._schema(db)
            materials.create_schema(db)
            db.execute('DROP TABLE material_specs')
            db.executemany('INSERT INTO meta VALUES(?,?)', [
                ('schema_version', '4'), ('seed_imported', 'true'),
                ('seed_info', '{"original":"keep exactly","candidate_sites":392}'),
                ('updated_at', '"old-meta-time"')])
            db.executemany('INSERT INTO projects VALUES(?,?,?,?,?)', [
                (f'project-{index}', f' P {index} ',
                 f'2024-25 项目{index}', '', 0) for index in range(21)])
            for index in range(392):
                site_id = f'site-{index}'
                db.execute('INSERT INTO sites'
                           ' (id,name,code,project_id,type,actual_completed_at,notes,issues,'
                           ' source_labels,updated_at,problem_status,resource_entry_name)'
                           ' VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', (
                    site_id, f'原始工程名{index}', f' raw code {index} ',
                    f'project-{index % 21}', '原类型',
                    ('2024-05-06', '2025-09-23')[index % 2],
                    '原备注\n保留', '["原问题"]', '["原来源"]', '旧站点时间',
                    (None, 'problem', 'normal', 'unknown')[index % 4],
                    (None, '手工资管', '')[index % 3]))
                for node_id in NODE_IDS:
                    status = ('done' if (node_id == 'materials' and index < 307)
                              else ('unknown', 'not_started', 'in_progress')[index % 3])
                    db.execute('INSERT INTO nodes VALUES(?,?,?,?,?,?)', (
                        site_id, node_id, status, '2024-02-03', '2025-03-04',
                        f'历史节点{node_id}:{index}'))
                db.execute('INSERT INTO source_records VALUES(?,?,?,?,?)', (
                    f'source-{index}', site_id, 'progress', index + 2,
                    '{"是否问题站点":"否","raw":null}'))
            db.execute("INSERT INTO source_records VALUES('orphan',NULL,'archive',2,'{\"raw\":true}')")
            db.execute('INSERT INTO attachments VALUES(?,?,?,?,?,?,?)', (
                'attachment', 'site-0', 'resources', '旧附件.txt', 3, 'old',
                'a' * 32 + '.blob'))
            for identifier in ('doc-a', 'doc-b'):
                db.execute('INSERT INTO material_documents (id,number,channel,mode,status,date,received_date,person,project_id,formal_confirmed,notes,version,created_at,updated_at,source_label,source_rows,issues) VALUES'
                           '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', (
                               identifier, '旧单号-' + identifier, 'paper', 'physical',
                               'needs_review', '2025-01-02', '', '经办人', 'project-0',
                               0, '原物资备注', 4, 'created', 'updated', '来源标签',
                               '[{"sheet":"旧表","row":1}]', '["待核对"]'))
            db.execute("INSERT INTO material_lines VALUES"
                       "('line-a','doc-a',0,'光缆','G.652D|GYTS|96芯','公里','3.200','1.200')")
            db.execute("INSERT INTO material_allocations"
                       "(id,line_id,position,site_id,quantity) "
                       "VALUES('allocation-a','line-a',0,'site-0','0.200')")
            db.execute("INSERT INTO material_owned_ids VALUES('line-a','line','doc-a')")
            db.execute("INSERT INTO material_owned_ids VALUES"
                       "('allocation-a','allocation','doc-a')")
            db.execute("INSERT INTO material_links VALUES('doc-a','doc-b')")
            db.execute("INSERT INTO material_raw_records VALUES"
                       "('raw-a','旧表',1,'[\"原值\",null,3]','[\"doc-a\"]')")
        (self.root / 'attachments').mkdir()
        (self.root / 'attachments' / ('a' * 32 + '.blob')).write_bytes(b'old')

    def test_schema4_to5_preserves_every_old_row_and_seeds_49_once(self):
        self.schema4_fixture()
        columns, before = snapshot(self.path)
        self.assertNotIn('material_specs', columns)
        expected = dict(before)
        expected['meta'] = [(key, '5' if key == 'schema_version' else value)
                            for key, value in before['meta']]
        for _ in range(3):
            store = Store(self.root)  # no seed dir: never replay CSV imports
            self.assertEqual(snapshot(self.path, columns)[1], expected)
            state = store.bootstrap()
            self.assertEqual(state['meta']['schema_version'], 5)
            self.assertEqual((len(state['sites']), len(state['projects'])), (392, 21))
            self.assertEqual({site['actual_completed_at'] for site in state['sites']},
                             {'2024-05-06', '2025-09-23'})
            self.assertTrue(any('2024-25' in project['name']
                                for project in state['projects']))
            self.assertEqual(sum(site['nodes']['materials']['status'] == 'done'
                                 for site in state['sites']), 307)
            self.assertEqual(store.get_attachment('attachment')['path'].read_bytes(),
                             b'old')
            self.assertEqual(store.materials_bootstrap()['summary']['document_count'], 2)
            line = store.get_material_document('doc-a')['lines'][0]
            self.assertEqual((line['material_name'], line['spec'], line['unit']),
                             ('光缆', 'G.652D|GYTS|96芯', '公里'))
            self.assertEqual(line['allocations'][0]['site_id'], 'site-0')
            self.assertEqual(line['allocations'][0]['quantity'], '0.200')
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM material_specs').fetchone()[0],
                             49)
            self.assertEqual(len(db.execute('SELECT name,spec,unit FROM material_specs').fetchall()),
                             49)
            self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])
            self.assertEqual(db.execute('PRAGMA integrity_check').fetchone()[0], 'ok')
        specs = Store(self.root).list_material_specs()
        self.assertEqual({(item['name'], item['spec'], item['unit']) for item in specs},
                         set(materials.MATERIAL_SPEC_SEED))
        self.assertIn(('光缆接头盒', '96 芯', '个'),
                      {(item['name'], item['spec'], item['unit']) for item in specs})

    def test_schema4_migration_failure_rolls_back_table_and_version(self):
        self.schema4_fixture()
        before = snapshot(self.path)
        with mock.patch('materials._seed_material_specs',
                        side_effect=RuntimeError('interrupted during seed')):
            with self.assertRaises(RuntimeError):
                Store(self.root)
        self.assertEqual(snapshot(self.path), before)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute('SELECT value FROM meta WHERE key=?',
                                       ('schema_version',)).fetchone()[0], '4')
            self.assertEqual(db.execute(
                "SELECT name FROM sqlite_master WHERE name='material_specs'").fetchall(), [])
        self.assertEqual(Store(self.root).bootstrap()['meta']['schema_version'], 5)
        self.assertEqual(len(Store(self.root).list_material_specs()), 49)

    def test_schema5_without_material_specs_table_is_rejected_before_ddl(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            Store._schema(db)
            db.executemany('INSERT INTO meta VALUES(?,?)', [
                ('schema_version', '5'), ('seed_imported', 'true')])
        before = snapshot(self.path)
        with mock.patch.object(Store, '_schema',
                               side_effect=AssertionError('DDL must not run')) as schema:
            with self.assertRaises(ValidationError):
                Store(self.root)
            schema.assert_not_called()
        self.assertEqual(snapshot(self.path), before)

    def test_fresh_schema5_table_constraints_seed_once_and_never_reseed(self):
        store = Store(self.root)
        self.assertEqual(store.bootstrap()['meta']['schema_version'], 5)
        self.assertEqual(len(store.list_material_specs()), 49)
        with closing(sqlite3.connect(self.path)) as db:
            info = [(row[1], row[2], row[3], row[5]) for row in
                    db.execute('PRAGMA table_info(material_specs)')]
            self.assertEqual([row[0] for row in info],
                             ['id', 'name', 'spec', 'unit', 'created_at', 'updated_at'])
            self.assertEqual([row[1] for row in info],
                             ['TEXT', 'TEXT', 'TEXT', 'TEXT', 'TEXT', 'TEXT'])
            self.assertEqual(info[0][3], 1)
            self.assertTrue(all(row[2] == 1 and row[3] == 0 for row in info[1:]))
            indexes = db.execute('PRAGMA index_list(material_specs)').fetchall()
            self.assertTrue(any(row[2] == 1 for row in indexes))
            unique = next(row for row in indexes if row[2] == 1)
            key = [row[2] for row in db.execute(
                f'PRAGMA index_info("{unique[1]}")')]
            self.assertEqual(key, ['name', 'spec', 'unit'])
        self.assertEqual(len(Store(self.root).list_material_specs()), 49)
        # Reopening must not duplicate or rewrite the seed.
        before = snapshot(self.path)
        Store(self.root)
        self.assertEqual(snapshot(self.path), before)
        # An intentionally emptied library stays empty; version 5 never reseeds.
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('DELETE FROM material_specs')
        self.assertEqual(Store(self.root).list_material_specs(), [])


if __name__ == '__main__':
    unittest.main()
