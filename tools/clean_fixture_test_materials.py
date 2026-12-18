"""Remove test-created documents and standards from the isolated fixture database.

Only used on test-artifacts/materials-e2e-20261110-final; never points at production.
"""
import sqlite3
from pathlib import Path

DB = Path(__file__).resolve().parent.parent / 'test-artifacts/materials-e2e-20261110-final/flow.sqlite3'


def main():
    cx = sqlite3.connect(DB)
    docs = [r[0] for r in cx.execute("SELECT id FROM material_documents WHERE number LIKE 'SPEC-AUTOSUM-%'")]
    print('documents to remove', len(docs))
    if docs:
        marks = ','.join('?' * len(docs))
        line_ids = [r[0] for r in cx.execute('SELECT id FROM material_lines WHERE document_id IN (%s)' % marks, docs)]
        if line_ids:
            lm = ','.join('?' * len(line_ids))
            cx.execute('DELETE FROM material_allocations WHERE line_id IN (%s)' % lm, line_ids)
        cx.execute('DELETE FROM material_lines WHERE document_id IN (%s)' % marks, docs)
        both = docs + docs
        cx.execute('DELETE FROM material_links WHERE document_id IN (%s) OR related_id IN (%s)' % (marks, marks), both)
        cx.execute('DELETE FROM material_owned_ids WHERE owner_id IN (%s)' % marks, docs)
        cx.execute('DELETE FROM material_documents WHERE id IN (%s)' % marks, docs)
    specs = [r[0] for r in cx.execute("SELECT id FROM material_specs WHERE name LIKE 'SPEC-AUTOSUM-%' OR name LIKE 'DIAG-SPEC-%'")]
    if specs:
        sm = ','.join('?' * len(specs))
        cx.execute('DELETE FROM material_specs WHERE id IN (%s)' % sm, specs)
    cx.commit()
    print('remaining documents', cx.execute('SELECT COUNT(*) FROM material_documents').fetchone()[0])
    print('remaining specs', cx.execute('SELECT COUNT(*) FROM material_specs').fetchone()[0])
    cx.close()


if __name__ == '__main__':
    main()
