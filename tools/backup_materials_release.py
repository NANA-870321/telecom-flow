"""Create and inspect the supported full post-upgrade backup, not a raw live DB copy."""
import json
import sqlite3
from contextlib import closing
from pathlib import Path
import verify_release_materials as verify

boot = verify.request('/api/bootstrap')
assert Path(boot['meta']['db_path']).resolve() == verify.DB
result = verify.request('/api/backup', 'POST', {}, boot['token'])
snapshot = Path(result['path']).resolve()
assert snapshot.is_relative_to(verify.PROD / 'data/backups')
saved = snapshot / 'flow.sqlite3'
tables = verify.fingerprint(saved)
assert tables == verify.fingerprint(verify.DB, list(tables))
with closing(sqlite3.connect(saved.as_uri() + '?mode=ro', uri=True)) as cx:
    assert cx.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
    assert cx.execute('SELECT COUNT(*) FROM material_documents').fetchone()[0] == 173
    assert cx.execute("SELECT COUNT(*) FROM material_documents WHERE status='needs_review'").fetchone()[0] == 173
report = {**result, 'schema_version': 2, 'material_documents': 173, 'all_tables_match_live_snapshot': True, 'integrity': 'ok'}
(verify.DEV / 'test-artifacts/materials-post-upgrade-backup.json').write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf8')
print(json.dumps(report, ensure_ascii=False, indent=2))
