import sqlite3
from contextlib import closing
from pathlib import Path

BACKUP = Path(r'D:\DSH_workspace\通信工程流程管理平台\data\backups\20261111-161520-d72a6734b1a04384a810524933dc173c\flow.sqlite3')
LIVE = Path(r'D:\DSH_workspace\通信工程流程管理平台\data\flow.sqlite3')


def rows(db, name):
    with closing(sqlite3.connect(db.as_uri() + '?mode=ro', uri=True)) as cx:
        cx.row_factory = sqlite3.Row
        return {r['id']: dict(r) for r in cx.execute('SELECT * FROM "' + name + '"')}


before = rows(BACKUP, 'material_lines')
after = rows(LIVE, 'material_lines')
diffs = [(i, before[i], after[i]) for i in after if before.get(i) != after[i]]
print('changed lines', len(diffs))
for i, b, a in diffs[:10]:
    fields = {k: (b[k], a[k]) for k in b if b[k] != a[k]}
    print(i, fields)
