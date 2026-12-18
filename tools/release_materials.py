"""One-shot offline upgrade. Run only after stopping the known production server.
No deletion, no seed CSV replay, no business-data writes except application migration.
"""
import hashlib
import json
import shutil
import socket
import sqlite3
from contextlib import closing
from datetime import datetime
from pathlib import Path
from uuid import uuid4

DEV = Path(__file__).resolve().parents[1]
PROD = Path(r"D:\DSH_workspace\通信工程流程管理平台").resolve()
DB = PROD / "data" / "flow.sqlite3"
FILES = ["app.py", "storage.py", "materials.py", "static/index.html", "static/app.js",
         "static/materials.js", "static/styles.css", "seed/materials_legacy.json",
         "README.md", "MATERIALS_CONTRACT.md", "物资申领使用说明.md"]


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


def fingerprint(db, tables=None):
    result = {}
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as cx:
        if tables is None:
            tables = [row[0] for row in cx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
        for name in tables:
            safe = name.replace('"', '""')
            sql = f'SELECT * FROM "{safe}"'
            if name == "meta":
                sql += " WHERE key != 'schema_version'"
            records = sorted(json.dumps(list(row), ensure_ascii=False, separators=(",", ":"), default=str) for row in cx.execute(sql))
            result[name] = {"rows": len(records), "sha256": hashlib.sha256("\n".join(records).encode("utf8")).hexdigest()}
    return result


def main():
    assert PROD == Path(r"D:\DSH_workspace\通信工程流程管理平台"), "Unexpected production target"
    assert DB.is_file() and (PROD / "启动平台.cmd").is_file()
    assert all((DEV / file).is_file() for file in FILES), "Missing release file"
    try:
        with socket.create_connection(("127.0.0.1", 8766), timeout=5):
            raise RuntimeError("Production port8766 still listens; stop the known server before upgrading")
    except ConnectionRefusedError:
        pass
    with closing(sqlite3.connect(DB.as_uri() + "?mode=ro", uri=True)) as cx:
        assert cx.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        version = cx.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()[0]
        assert str(version) == "1", f"Expected existing schema1; found {version}, inspect rather than replay"
    backup = PROD / "data" / "backups" / ("upgrade-materials-" + datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + uuid4().hex[:8])
    assert backup.is_relative_to(PROD / "data" / "backups") and not backup.exists()
    backup.mkdir(parents=True)
    source = sqlite3.connect(DB.as_uri() + "?mode=ro", uri=True)
    destination = sqlite3.connect(backup / "flow.sqlite3")
    try:
        source.backup(destination)
        assert destination.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    finally:
        destination.close()
        source.close()
    baseline = fingerprint(backup / "flow.sqlite3")
    assert baseline == fingerprint(DB), "Offline backup differs from current database"
    attachment_root = PROD / "data" / "attachments"
    if attachment_root.is_dir():
        shutil.copytree(attachment_root, backup / "attachments", symlinks=True)
    previous = {}
    for file in FILES:
        current = PROD / file
        if current.is_file():
            saved = backup / "runtime" / file
            saved.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(current, saved)
            assert digest(current) == digest(saved)
            previous[file] = digest(saved)
    record = {"created_at": datetime.now().isoformat(), "production": str(PROD), "database": str(DB),
              "backup": str(backup), "original_schema_version": str(version), "original_tables": baseline,
              "original_runtime": previous, "new_runtime": {file: digest(DEV / file) for file in FILES},
              "note": "SQLite backup API with production server stopped; attachments and previous runtime retained. Original seed CSV files and launcher are not replaced."}
    record_file = backup / "upgrade-manifest.json"
    record_file.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf8")
    for file in FILES:
        target = PROD / file
        assert target.resolve().is_relative_to(PROD)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(DEV / file, target)
        assert digest(target) == record["new_runtime"][file]
    marker = DEV / "test-artifacts" / "materials-upgrade.json"
    marker.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf8")
    print(json.dumps({"status": "runtime_installed_offline", "backup": str(backup), "baseline": baseline,
                      "installed_files": len(FILES), "next": "Start original8766 service, import review-only candidates once, then compare every original table fingerprint."}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
