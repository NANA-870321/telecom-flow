import sqlite3
from contextlib import closing
from pathlib import Path

BACKUP = Path('D:/DSH_workspace/通信工程流程管理平台/data/backups/20261111-154339-7d5e71b0fe5a4726b507a9191d460e07/flow.sqlite3')
LIVE = Path('D:/DSH_workspace/通信工程流程管理平台/data/flow.sqlite3')


def rows(db, table):
    with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return [dict(r) for r in cx.execute('SELECT * FROM "' + table + '"')]

before = {r['id']: r for r in rows(BACKUP, 'material_allocations')}
after = {r['id']: r for r in rows(LIVE, 'material_allocations')}
print('counts', len(before), len(after), 'same ids', set(before) == set(after))
diffs = [rid for rid in after if before.get(rid) != after[rid]]
print('changed allocations', len(diffs))
for rid in diffs[:10]:
    print(rid, 'before', before[rid], 'after', after[rid])
