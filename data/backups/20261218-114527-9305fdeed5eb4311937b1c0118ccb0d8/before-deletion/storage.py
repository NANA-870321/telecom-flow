"""Durable, local-only workflow storage. No web framework or third-party packages.

Imported rows are candidate workflow files, NOT verified physical stations. Raw
source rows and ambiguous relationships are deliberately retained as evidence.
"""
from __future__ import annotations

import base64
import csv
import hashlib
import secrets
import io
import json
import os
import re
import shutil
import sqlite3
import threading
import time
import uuid
import zipfile
from decimal import Decimal, InvalidOperation
from collections import defaultdict
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path


import materials
from materials import ConflictError, ValidationError


NODES = (
    {"id": "safety", "label": "安全交底", "short": "安全交底", "group": "main"},
    {"id": "start", "label": "开工", "short": "开工", "group": "main"},
    {"id": "supervision", "label": "数字监理", "short": "数字监理", "group": "main"},
    {"id": "completion", "label": "完工报送", "short": "完工报送", "group": "main"},
    {"id": "acceptance", "label": "验收测试（单验）", "short": "单站验收", "group": "main"},
    {"id": "settlement", "label": "结算报审", "short": "结算报审", "group": "main"},
    {"id": "materials", "label": "物资申领", "short": "物资申领", "group": "materials"},
    {"id": "installation", "label": "安装单", "short": "安装单", "group": "materials"},
    {"id": "resources", "label": "管线资源录入", "short": "资源录入", "group": "resources"},
    {"id": "archive", "label": "归档", "short": "归档", "group": "resources"},
)
NODE_IDS = tuple(node["id"] for node in NODES)
STATUSES = ("unknown", "not_started", "in_progress", "done")
MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
BASIS = "按来源任务建档，不代表核验后的物理站点数"
PROBLEM_STATUSES = ("problem", "normal", "unknown")
_PROBLEM_STATUS_SQL = """COALESCE(s.problem_status, CASE
    WHEN EXISTS (SELECT 1 FROM source_records sr WHERE sr.site_id=s.id
                 AND json_extract(sr.record,'$."是否问题站点"')='是')
     AND NOT EXISTS (SELECT 1 FROM source_records sr WHERE sr.site_id=s.id
                 AND json_extract(sr.record,'$."是否问题站点"')='否')
    THEN 'problem'
    WHEN EXISTS (SELECT 1 FROM source_records sr WHERE sr.site_id=s.id
                 AND json_extract(sr.record,'$."是否问题站点"')='否')
     AND NOT EXISTS (SELECT 1 FROM source_records sr WHERE sr.site_id=s.id
                 AND json_extract(sr.record,'$."是否问题站点"')='是')
    THEN 'normal'
    ELSE 'unknown' END)"""
# The optional design change sits beside the ten workflow nodes: it never
# creates a node, never changes node status and never affects completion stats.
DESIGN_CHANGE_STATUSES = ("na", "not_started", "in_progress", "done")
# Operator-defined reminders. site_id is validated against sites at write time
# but deliberately has no foreign key: deleting a site must never fail because
# an unrelated reminder still names it, and the reminder keeps its history.
REMINDER_STATUSES = ("open", "done")
_REMINDER_FIELDS = ("title", "site_id", "due_date", "note", "status")
_REMINDER_RULE_FIELDS = ("installation_hours", "material_days",
                         "installation_enabled", "material_enabled")
# Seeded once with INSERT OR IGNORE; operator edits must survive every restart.
REMINDER_RULE_DEFAULTS = (
    ("installation_hours", "24"),
    ("material_days", "30"),
    ("installation_enabled", "1"),
    ("material_enabled", "1"),
)
# Editable reminder rules. The legacy reminder_settings rows above stay for the
# older /api/reminders response; the table below is the operator-editable
# contract used by /api/reminder-rules. These are the only values a rule may
# name, so a typo can never create a rule that silently matches nothing.
REMINDER_RULE_KINDS = ("node", "material")
REMINDER_RULE_UNITS = ("hours", "days")
REMINDER_RULE_FIELDS = ("name", "kind", "trigger_node", "target_node", "amount",
                        "unit", "enabled")
# Installation is an active workflow node again: it can trigger later work and
# be a node-rule target. "material-receive" remains a material-only target.
REMINDER_RULE_TRIGGER_NODES = NODE_IDS
REMINDER_RULE_TARGET_NODES = NODE_IDS + ("material-receive",)
# Seeded only while the table is empty, so deleting one default rule never
# resurrects it on the next startup.
REMINDER_RULE_SEEDS = (
    {"name": "数字监理完成后 24 小时内完成安装单", "kind": "node",
     "trigger_node": "supervision", "target_node": "installation",
     "amount": 24, "unit": "hours", "enabled": 1},
    {"name": "物料申领后 30 天内领取实物", "kind": "material",
     "trigger_node": "materials", "target_node": "material-receive",
     "amount": 30, "unit": "days", "enabled": 1},
    {"name": "领回实物后 7 天内完成安装单", "kind": "material",
     "trigger_node": "materials", "target_node": "installation",
     "amount": 7, "unit": "days", "enabled": 1},
)
_SITE_FIELDS = {"name", "code", "project_id", "type", "actual_completed_at", "notes",
                "problem_status", "resource_entry_name", "dispatch_date",
                "initiation_date",
                "construction_company", "construction_manager",
                "design_change_status", "design_change_date",
                "design_change_note", "focus"}
# Fields a batch site edit may touch; every other column is out of scope.
_BULK_SITE_FIELDS = {"dispatch_date", "type", "project_id", "problem_status",
                     "construction_company"}
_NODE_FIELDS = {"status", "date", "due_date", "note", "overdue_reason", "overdue_ignored"}
# Batch import reads only these logical columns; the HTTP layer maps template
# columns onto them and never lets a workbook choose database columns.
SITE_IMPORT_FIELDS = ("name", "code", "project_name", "type", "notes",
                      "dispatch_date", "initiation_date", "actual_completed_at")
SITE_IMPORT_LIMITS = {"name": 500, "code": 200, "type": 100, "notes": 2000,
                      "project_name": 1000, "dispatch_date": 10,
                      "initiation_date": 10, "actual_completed_at": 10}
SITE_IMPORT_LABELS = {"name": "站点工程名称", "code": "来源编码", "type": "工程类型",
                      "notes": "档案备注", "project_name": "项目归属",
                      "dispatch_date": "派单日期", "initiation_date": "立项日期",
                      "actual_completed_at": "现场实际完工日期"}
SITE_IMPORT_DUPLICATE = "站点工程名称已存在，请核对后重试"
SITE_IMPORT_CODE_DUPLICATE = "该项目下站点编码已存在，请核对后重试"
_NAMESPACE = uuid.UUID("224d301e-8b3c-4384-a82d-f659d004f442")
# SQLite's journal-mode transition can return SQLITE_BUSY immediately even
# with busy_timeout set. Serialize constructors in this process; independent
# processes are handled by the bounded WAL retry below, not by hiding errors.
_INITIALIZATION_LOCK = threading.RLock()


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


_BACKUP_NAME_RE = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{32}$")
MAX_BACKUP_ZIP_BYTES = 512 * 1024 * 1024
MAX_BACKUP_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _stable(value):
    return str(uuid.uuid5(_NAMESPACE, value))


def _text(value, field, limit=100000):
    if not isinstance(value, str) or "\x00" in value or len(value) > limit:
        raise ValidationError(f"{field} 必须是有效文本（最多 {limit} 字符）")
    return value


def _comparison_key(value):
    """Whitespace- and case-insensitive key used only for duplicate detection.

    The stored text itself is never rewritten: names/编码 keep the exact value
    the user entered (outer whitespace is trimmed separately at import time).
    """
    return " ".join(value.split()).casefold()


def _site_import_text(row, field, *, required=False):
    """Validate one import cell, returning trimmed text within the field limit."""
    label, limit = SITE_IMPORT_LABELS[field], SITE_IMPORT_LIMITS[field]
    value = row.get(field, "")
    if value is None:
        value = ""
    elif isinstance(value, bool) or not isinstance(value, (str, int, float)):
        raise ValidationError(f"{label}必须是文本")
    elif not isinstance(value, str):
        # Excel may surface a numeric code as a number; keep it lossless.
        value = str(int(value)) if isinstance(value, float) and value.is_integer() else str(value)
    if "\x00" in value:
        raise ValidationError(f"{label}包含无效字符")
    value = value.strip()
    if len(value) > limit:
        raise ValidationError(f"{label}最多 {limit} 字符")
    if required and not value:
        raise ValidationError(f"{label}必填")
    return value


def _iso_date(value, field):
    _text(value, field, 10)
    if not value:
        return ""
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        raise ValidationError(f"{field} 日期格式必须是 YYYY-MM-DD")
    try:
        date.fromisoformat(value)
    except ValueError as exc:
        raise ValidationError(f"{field} 日期无效") from exc
    return value


def _source_date(value):
    """Accept the two actual export date formats, without guessing bad dates."""
    if not value:
        return ""
    value = value.strip()
    match = re.fullmatch(r"(\d{4})年(\d{1,2})月(\d{1,2})日", value)
    if match:
        try:
            return date(*(int(part) for part in match.groups())).isoformat()
        except ValueError:
            return ""
    try:
        return _iso_date(value, "来源")
    except ValidationError:
        return ""


def _blank_nodes(status="unknown"):
    return {key: {"status": status, "date": "", "due_date": "", "note": "",
                                "overdue_reason": "", "overdue_ignored": False}
            for key in NODE_IDS}


class Store(materials.MaterialsMixin):
    """SQLite store; every public operation opens and closes its own connection.

    Pass seed_dir explicitly to import archive.csv, progress.csv and tasks.csv.
    Import and schema creation are atomic and serialized by SQLite, including
    when separate Store instances initialize the same directory concurrently.
    """

    def __init__(self, data_dir: Path, seed_dir: Path | None = None):
        self.data_dir = Path(data_dir).resolve()
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / "flow.sqlite3"
        self._lock = threading.RLock()
        # Fixed trusted manifest location; HTTP bodies can never choose a path.
        self._materials_seed_path = ((Path(seed_dir).resolve() if seed_dir is not None
                                      else Path(__file__).resolve().parent / "seed")
                                     / "materials_legacy.json")
        self._attachments_dir = self.data_dir / "attachments"
        if (self._attachments_dir.is_symlink() or
                self._attachments_dir.resolve() != self._attachments_dir):
            raise ValidationError("附件目录不能是符号链接或目录联接")
        self._attachments_dir.mkdir(exist_ok=True)
        self._memo_assets_dir = self.data_dir / "memo-assets"
        if (self._memo_assets_dir.is_symlink() or
                self._memo_assets_dir.resolve() != self._memo_assets_dir):
            raise ValidationError("备忘图片目录不能是符号链接或目录联接")
        self._memo_assets_dir.mkdir(exist_ok=True)
        with _INITIALIZATION_LOCK, self._connect() as connection:
            self._enable_wal(connection)
            connection.execute("BEGIN IMMEDIATE")
            try:
                # Check the version before ANY schema DDL, including CREATE IF
                # NOT EXISTS: an unknown future database must remain untouched.
                has_meta = connection.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").fetchone()
                try:
                    version = self._meta(connection, "schema_version") if has_meta else None
                except (ValueError, TypeError) as exc:
                    raise ValidationError("不支持的数据库版本") from exc
                # None is only an uninitialized database when meta does not yet
                # exist. An existing meta table with null/missing version is not
                # a known migration source and must not be silently upgraded.
                if has_meta and (type(version) is not int or version not in (1, 2, 3, 4, 5)):
                    raise ValidationError("不支持的数据库版本")
                site_columns = {row["name"] for row in connection.execute("PRAGMA table_info(sites)")}
                if version in (3, 4, 5) and "problem_status" not in site_columns:
                    raise ValidationError(f"数据库版本 {version} 缺少问题站点字段")
                if version in (4, 5) and "resource_entry_name" not in site_columns:
                    raise ValidationError(f"数据库版本 {version} 缺少资管录入名称字段")
                if version == 5 and not connection.execute(
                        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_specs'").fetchone():
                    raise ValidationError("数据库版本 5 缺少物料标准表")
                self._schema(connection)
                if version in (None, 1):
                    materials.create_schema(connection)
                if version in (1, 2) and site_columns and "problem_status" not in site_columns:
                    # NULL means no manual override. Never replay source imports
                    # or backfill business rows while upgrading existing data.
                    connection.execute("ALTER TABLE sites ADD COLUMN problem_status TEXT "
                                       "CHECK(problem_status IN ('problem','normal','unknown'))")
                if version in (1, 2, 3) and site_columns and "resource_entry_name" not in site_columns:
                    # NULL is a live reference to sites.name, not a copied value.
                    # Preserve all historical workflow/source/material data as-is;
                    # even an explicitly empty manual name must never be backfilled.
                    connection.execute("ALTER TABLE sites ADD COLUMN resource_entry_name TEXT")
                # Schema5 stays 5. Databases created before the editable dispatch
                # date existed gain the column in place; no row is rewritten and
                # repeated startups are no-ops.
                self._ensure_dispatch_date_column(connection)
                self._ensure_initiation_date_column(connection)
                # Schema5 stays 5. Manual construction company is stored beside
                # the site; old databases gain it in place and restarts no-op.
                self._ensure_construction_company_column(connection)
                # Schema5 stays 5. The optional design-change fields are added
                # in place for older databases; repeated startups no-op and no
                # workflow node or statistic ever includes them.
                self._ensure_design_change_columns(connection)
                self._ensure_project_owner_column(connection)
                self._ensure_focus_columns(connection)
                self._ensure_credential_recovery_columns(connection)
                self._ensure_credential_category_column(connection)
                # Reminder tables are additive and their four rule rows are
                # seeded by _schema with INSERT OR IGNORE, so an older database
                # gains them in place and later startups preserve operator edits.
                if version is None or version < 5:
                    # Schema5 only adds material_specs and seeds it when empty.
                    # No existing row in sites/nodes/source/materials is rewritten.
                    materials.ensure_material_specs(connection)
                # Schema5 stays 5. Databases created by an earlier schema5 build
                # lack the nullable external-site allocation columns; add only the
                # missing ones (idempotent, no row rewrite, no new table).
                materials._ensure_external_allocation_columns(connection)
                materials._ensure_material_received_date_column(connection)
                materials._ensure_material_transfer_source_column(connection)
                self._set_meta(connection, "schema_version", 5)
                if self._meta(connection, "seed_info") is None:
                    self._set_meta(connection, "seed_info", {
                        "task_records": 0, "unassigned_records": 0,
                        "candidate_sites": 0, "projects": 0, "note": BASIS, "basis": BASIS,
                        "archive_records": 0, "orphan_archive_count": 0, "orphan_archive_records": [],
                        "import_issues": [],
                    })
                if seed_dir is not None and not self._meta(connection, "seed_imported"):
                    self._import_seed(connection, Path(seed_dir))
                    self._set_meta(connection, "seed_imported", True)
                if self._meta(connection, "updated_at") is None:
                    self._touch(connection)
                connection.commit()
            except BaseException:
                connection.rollback()
                raise

    @staticmethod
    def _enable_wal(connection, wait_seconds=30):
        """Switch journal mode safely during concurrent first initialization.

        Only genuine BUSY/LOCKED errors are retried, including extended SQLite
        codes. A short per-attempt busy timeout keeps the overall retry bounded;
        the normal operation timeout is restored on success AND failure.
        """
        deadline = time.monotonic() + wait_seconds
        connection.execute("PRAGMA busy_timeout=250")
        try:
            while True:
                try:
                    mode = connection.execute("PRAGMA journal_mode=WAL").fetchone()[0]
                    if mode.lower() != "wal":
                        raise sqlite3.OperationalError("SQLite did not enable WAL journal mode")
                    return
                except sqlite3.OperationalError as exc:
                    code = getattr(exc, "sqlite_errorcode", 0) & 0xff
                    remaining = deadline - time.monotonic()
                    if code not in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED) or remaining <= 0:
                        raise
                    time.sleep(min(0.05, remaining))
        finally:
            connection.execute("PRAGMA busy_timeout=30000")

    @contextmanager
    def _connect(self):
        connection = sqlite3.connect(str(self.db_path), timeout=30)
        connection.row_factory = sqlite3.Row
        try:
            connection.execute("PRAGMA foreign_keys=ON")
            connection.execute("PRAGMA synchronous=FULL")
            connection.execute("PRAGMA busy_timeout=30000")
            yield connection
        finally:
            connection.close()

    @contextmanager
    def _write(self):
        with self._lock, self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            try:
                yield connection
                connection.commit()
            except BaseException:
                connection.rollback()
                raise

    @staticmethod
    def _schema(connection):
        statements = (
            "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            """CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY, code TEXT NOT NULL, name TEXT NOT NULL,
                owner TEXT NOT NULL DEFAULT '',
                focus INTEGER NOT NULL DEFAULT 0)""",
            """CREATE TABLE IF NOT EXISTS design_change_tickets(
                site_id TEXT PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
                owner TEXT NOT NULL DEFAULT '',
                due_date TEXT NOT NULL DEFAULT '',
                cost TEXT NOT NULL DEFAULT '',
                ticket_no TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL)""",

            """CREATE TABLE IF NOT EXISTS sites (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL,
                project_id TEXT REFERENCES projects(id), type TEXT NOT NULL,
                actual_completed_at TEXT NOT NULL, notes TEXT NOT NULL,
                issues TEXT NOT NULL, source_labels TEXT NOT NULL, updated_at TEXT NOT NULL,
                problem_status TEXT CHECK(problem_status IN ('problem','normal','unknown')),
                resource_entry_name TEXT,
                dispatch_date TEXT NOT NULL DEFAULT '',
                initiation_date TEXT NOT NULL DEFAULT '',
                construction_company TEXT NOT NULL DEFAULT '',
                construction_manager TEXT NOT NULL DEFAULT '',
                design_change_status TEXT NOT NULL DEFAULT 'na'
                    CHECK(design_change_status IN ('na','not_started','in_progress','done')),
                design_change_date TEXT NOT NULL DEFAULT '',
                design_change_note TEXT NOT NULL DEFAULT '',
                focus INTEGER NOT NULL DEFAULT 0)""",
            """CREATE TABLE IF NOT EXISTS nodes (
                site_id TEXT NOT NULL REFERENCES sites(id), node_id TEXT NOT NULL
                    CHECK(node_id IN ('safety','start','supervision','completion','acceptance',
                        'settlement','materials','installation','resources','archive')),
                status TEXT NOT NULL CHECK(status IN ('unknown','not_started','in_progress','done')),
                date TEXT NOT NULL, due_date TEXT NOT NULL, note TEXT NOT NULL,
                PRIMARY KEY(site_id,node_id))""",
            """CREATE TABLE IF NOT EXISTS site_material_usages (
                id TEXT PRIMARY KEY, site_id TEXT NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
                usage_date TEXT NOT NULL, material_name TEXT NOT NULL, spec TEXT NOT NULL,
                unit TEXT NOT NULL, quantity TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('draft','confirmed')),
                source TEXT NOT NULL DEFAULT 'manual', note TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL)""",
            "CREATE INDEX IF NOT EXISTS site_material_usages_site_idx ON site_material_usages(site_id,usage_date)",
            """CREATE TABLE IF NOT EXISTS node_overdue_meta (
                site_id TEXT NOT NULL, node_id TEXT NOT NULL,
                reason TEXT NOT NULL DEFAULT '', ignored INTEGER NOT NULL DEFAULT 0,
                ignored_at TEXT NOT NULL DEFAULT '',
                PRIMARY KEY(site_id, node_id),
                FOREIGN KEY(site_id, node_id) REFERENCES nodes(site_id, node_id) ON DELETE CASCADE)""",
            """CREATE TABLE IF NOT EXISTS source_records (
                id TEXT PRIMARY KEY, site_id TEXT REFERENCES sites(id),
                source TEXT NOT NULL, row_number INTEGER NOT NULL, record TEXT NOT NULL,
                UNIQUE(source,row_number))""",
            """CREATE TABLE IF NOT EXISTS activity_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
                action TEXT NOT NULL, entity TEXT NOT NULL, entity_id TEXT NOT NULL,
                summary TEXT NOT NULL, details TEXT NOT NULL)""",
            """CREATE INDEX IF NOT EXISTS activity_log_entity ON activity_log(entity_id, id DESC)""",
            """CREATE TABLE IF NOT EXISTS attachments (
                id TEXT PRIMARY KEY, site_id TEXT NOT NULL, node_id TEXT NOT NULL,
                filename TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL,
                storage_name TEXT NOT NULL UNIQUE,
                FOREIGN KEY(site_id,node_id) REFERENCES nodes(site_id,node_id))""",
            "CREATE INDEX IF NOT EXISTS source_site_idx ON source_records(site_id)",
            "CREATE INDEX IF NOT EXISTS attachments_site_idx ON attachments(site_id)",
            "CREATE INDEX IF NOT EXISTS site_project_idx ON sites(project_id)",
            "CREATE INDEX IF NOT EXISTS sites_updated_idx ON sites(updated_at,id)",
            "CREATE INDEX IF NOT EXISTS sites_name_idx ON sites(name,id)",
            "CREATE INDEX IF NOT EXISTS sites_code_idx ON sites(code,id)",
            "CREATE INDEX IF NOT EXISTS sites_type_idx ON sites(type,id)",
            "CREATE INDEX IF NOT EXISTS nodes_status_due_idx ON nodes(status,due_date,site_id)",
            "CREATE INDEX IF NOT EXISTS nodes_site_status_idx ON nodes(site_id,status)",
        "CREATE INDEX IF NOT EXISTS nodes_node_status_idx ON nodes(node_id,status,site_id)",
        "CREATE INDEX IF NOT EXISTS nodes_lookup_idx ON nodes(node_id,site_id,status)",
            "CREATE INDEX IF NOT EXISTS source_site_source_idx ON source_records(site_id,source)",
            """CREATE TABLE IF NOT EXISTS reminders (
                id TEXT PRIMARY KEY, title TEXT NOT NULL, site_id TEXT,
                due_date TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL)""",
            "CREATE TABLE IF NOT EXISTS reminder_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            """CREATE TABLE IF NOT EXISTS reminder_rules (
                id TEXT PRIMARY KEY, name TEXT NOT NULL,
                kind TEXT NOT NULL CHECK(kind IN ('node','material')),
                trigger_node TEXT NOT NULL, target_node TEXT NOT NULL,
                amount INTEGER NOT NULL,
                unit TEXT NOT NULL CHECK(unit IN ('hours','days')),
                enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL)""",
            "CREATE INDEX IF NOT EXISTS reminders_due_date_idx ON reminders(due_date)",
            """CREATE TABLE IF NOT EXISTS credential_vault (
                id INTEGER PRIMARY KEY CHECK(id=1),
                salt TEXT NOT NULL, iterations INTEGER NOT NULL,
                key_iv TEXT NOT NULL DEFAULT '', key_cipher TEXT NOT NULL DEFAULT '',
                check_iv TEXT NOT NULL, check_cipher TEXT NOT NULL,
                recovery_salt TEXT NOT NULL DEFAULT '', recovery_iv TEXT NOT NULL DEFAULT '',
                recovery_cipher TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL)""",
            """CREATE TABLE IF NOT EXISTS credential_entries (
                id TEXT PRIMARY KEY, title TEXT NOT NULL,
                category TEXT NOT NULL DEFAULT '其他',
                url TEXT NOT NULL DEFAULT '', person TEXT NOT NULL DEFAULT '',
                account TEXT NOT NULL,
                password_iv TEXT NOT NULL, password_cipher TEXT NOT NULL,
                notes_iv TEXT NOT NULL DEFAULT '', notes_cipher TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL)""",
            "CREATE INDEX IF NOT EXISTS credential_entries_updated ON credential_entries(updated_at DESC)",
            """CREATE TABLE IF NOT EXISTS credential_categories (
                name TEXT PRIMARY KEY, created_at TEXT NOT NULL)""",
            """CREATE TABLE IF NOT EXISTS memos (
                id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '',
                blocks TEXT NOT NULL DEFAULT '[]', tags TEXT NOT NULL DEFAULT '',
                memo_date TEXT NOT NULL, review_date TEXT NOT NULL DEFAULT '',
                project_id TEXT, site_id TEXT,
                status TEXT NOT NULL DEFAULT 'pending'
                    CHECK(status IN ('pending','done','archived')),
                deleted_at TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                version INTEGER NOT NULL DEFAULT 1)""",
            "CREATE INDEX IF NOT EXISTS memos_status_idx ON memos(status,deleted_at,memo_date DESC)",
            """CREATE TABLE IF NOT EXISTS memo_versions (
                id TEXT PRIMARY KEY, memo_id TEXT NOT NULL,
                version_no INTEGER NOT NULL, snapshot TEXT NOT NULL,
                created_at TEXT NOT NULL)""",
            "CREATE INDEX IF NOT EXISTS memo_versions_memo_idx ON memo_versions(memo_id,version_no DESC)",
            """CREATE TABLE IF NOT EXISTS memo_assets (
                id TEXT PRIMARY KEY, memo_id TEXT NOT NULL,
                filename TEXT NOT NULL, storage_name TEXT NOT NULL UNIQUE,
                mime TEXT NOT NULL DEFAULT '', size INTEGER NOT NULL DEFAULT 0,
                caption TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)""",
            "CREATE INDEX IF NOT EXISTS memo_assets_memo_idx ON memo_assets(memo_id)",
            """CREATE TABLE IF NOT EXISTS ai_clients (
                id TEXT PRIMARY KEY, name TEXT NOT NULL,
                token_hash TEXT NOT NULL UNIQUE, token_hint TEXT NOT NULL DEFAULT '',
                permissions TEXT NOT NULL DEFAULT 'read,write',
                created_at TEXT NOT NULL, last_used_at TEXT NOT NULL DEFAULT '',
                revoked_at TEXT NOT NULL DEFAULT '')""",
            "CREATE INDEX IF NOT EXISTS ai_clients_active_idx ON ai_clients(revoked_at,created_at)",
            """CREATE TABLE IF NOT EXISTS ai_audit (
                id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
                client_id TEXT NOT NULL, client_name TEXT NOT NULL,
                method TEXT NOT NULL, path TEXT NOT NULL, action TEXT NOT NULL,
                entity TEXT NOT NULL DEFAULT '', entity_id TEXT NOT NULL DEFAULT '',
                before_json TEXT NOT NULL DEFAULT '', after_json TEXT NOT NULL DEFAULT '',
                status INTEGER NOT NULL, ip TEXT NOT NULL DEFAULT '',
                user_agent TEXT NOT NULL DEFAULT '')""",
            "CREATE INDEX IF NOT EXISTS ai_audit_at_idx ON ai_audit(id DESC)",
            "CREATE INDEX IF NOT EXISTS ai_audit_client_idx ON ai_audit(client_id,id DESC)",
        )
        for statement in statements:
            connection.execute(statement)
        # Seed the four legacy rule rows whenever the schema is laid down. INSERT
        # OR IGNORE makes every startup after the first a no-op that preserves
        # the operator's chosen periods and switches.
        Store._ensure_reminder_settings(connection)
        # The editable rules are additive and independent of the legacy rows.
        Store._ensure_reminder_rules(connection)

    @staticmethod
    def _ensure_dispatch_date_column(connection):
        """Add the editable dispatch date to older databases, schema stays 5.

        Must run after _schema so a brand-new database already has the column.
        A constant '' default makes the ALTER a metadata-only change for existing
        rows; absence of the column is the only trigger, so restarts are no-ops.
        """
        columns = {row["name"] for row in connection.execute("PRAGMA table_info(sites)")}
        if "dispatch_date" not in columns:
            connection.execute("ALTER TABLE sites ADD COLUMN dispatch_date TEXT NOT NULL DEFAULT ''")

        # Indexes that depend on migrated columns are created here, after the
        # ALTERs, so legacy schema3 fixtures that call _schema() directly stay valid.
        for statement in (
            "CREATE INDEX IF NOT EXISTS sites_dispatch_idx ON sites(dispatch_date,id)",
            "CREATE INDEX IF NOT EXISTS sites_actual_idx ON sites(actual_completed_at,id)",
            "CREATE INDEX IF NOT EXISTS sites_type_updated_idx ON sites(type,updated_at)",
        ):
            try:
                connection.execute(statement)
            except sqlite3.OperationalError:
                pass

    @staticmethod
    def _ensure_initiation_date_column(connection):
        """Add 立项日期 in place and backfill planned sites once, schema stays 5.

        Existing sites whose effective project name exists and is not 未立项
        receive the dispatch date only when that date is present. Unassigned /
        未立项 sites stay blank. The missing-column check runs the backfill once,
        so a later operator-cleared value is never overwritten on restart.
        """
        columns = {row["name"] for row in connection.execute("PRAGMA table_info(sites)")}
        added = "initiation_date" not in columns
        if added:
            connection.execute("ALTER TABLE sites ADD COLUMN initiation_date TEXT NOT NULL DEFAULT ''")
        if added:
            connection.execute(
                """UPDATE sites SET initiation_date=dispatch_date
                   WHERE TRIM(COALESCE(dispatch_date,''))<>''
                     AND TRIM(COALESCE(initiation_date,''))=''
                     AND project_id IN (SELECT id FROM projects
                                        WHERE TRIM(COALESCE(name,''))<>'' AND TRIM(name)<>'未立项')""")
        try:
            connection.execute("CREATE INDEX IF NOT EXISTS sites_initiation_idx ON sites(initiation_date,id)")
        except sqlite3.OperationalError:
            pass

    @staticmethod
    def _ensure_construction_company_column(connection):
        """Add the manual construction company to older databases, schema stays 5.

        The constant '' default makes the ALTER metadata-only for existing rows;
        the missing column is the only trigger, so every later startup no-ops.
        """
        columns = {row["name"] for row in connection.execute("PRAGMA table_info(sites)")}
        if "construction_company" not in columns:
            connection.execute("ALTER TABLE sites ADD COLUMN construction_company "
                               "TEXT NOT NULL DEFAULT ''")
        if "construction_manager" not in columns:
            connection.execute("ALTER TABLE sites ADD COLUMN construction_manager "
                               "TEXT NOT NULL DEFAULT ''")

    @staticmethod
    def _ensure_design_change_columns(connection):
        """Add the optional design-change fields in place, schema stays 5.

        Each column is added only when PRAGMA proves it missing, so repeated
        startups are no-ops. Constant defaults ('na' and '') make the ALTER a
        metadata-only change: no existing row is rewritten, and an older
        database keeps every prior column value byte-for-byte. The three new
        fields deliberately live on sites, not nodes, so workflow progress,
        reminders and materials never see them.
        """
        columns = {row["name"] for row in connection.execute("PRAGMA table_info(sites)")}
        if "design_change_status" not in columns:
            connection.execute(
                "ALTER TABLE sites ADD COLUMN design_change_status TEXT NOT NULL "
                "DEFAULT 'na' CHECK(design_change_status IN "
                "('na','not_started','in_progress','done'))")
        if "design_change_date" not in columns:
            connection.execute("ALTER TABLE sites ADD COLUMN design_change_date "
                               "TEXT NOT NULL DEFAULT ''")
        if "design_change_note" not in columns:
            connection.execute("ALTER TABLE sites ADD COLUMN design_change_note "
                               "TEXT NOT NULL DEFAULT ''")

    @staticmethod
    def _ensure_project_owner_column(connection):
        """Add the optional project owner in place; schema stays 5.

        The column is metadata-only with a constant empty default, so older
        databases keep every existing project row untouched.
        """
        columns = {row["name"] for row in connection.execute("PRAGMA table_info(projects)")}
        if "owner" not in columns:
            connection.execute("ALTER TABLE projects ADD COLUMN owner TEXT NOT NULL DEFAULT ''")

    @staticmethod
    def _ensure_credential_recovery_columns(connection):
        """Add wrapped-key and recovery-code columns to older schema5 vaults.

        The credential vault is additive; existing rows are preserved. A vault
        created before recovery codes existed keeps its next-password path and
        can be upgraded in place by re-keying from the unlocked UI.
        """
        columns = {row["name"] for row in connection.execute("PRAGMA table_info(credential_vault)")}
        for name in ("key_iv", "key_cipher", "recovery_salt", "recovery_iv", "recovery_cipher"):
            if name not in columns:
                connection.execute(f"ALTER TABLE credential_vault ADD COLUMN {name} TEXT NOT NULL DEFAULT ''")

    @staticmethod
    def _credential_category_from_title(title: str) -> str:
        head = re.split(r"\s*[·｜|]\s*", str(title or ""), maxsplit=1)[0].strip()
        return (head or "其他")[:40]

    @staticmethod
    def _normalize_credential_category(value, *, required=False) -> str:
        name = str(value or "").strip()
        if not name:
            if required:
                raise ValidationError("分类名称必填")
            return "其他"
        if len(name) > 40:
            raise ValidationError("分类名称不能超过 40 个字符")
        if any(char in name for char in "/?#"):
            raise ValidationError("分类名称不能包含 / ? #")
        return name

    @staticmethod
    def _ensure_credential_category_column(connection):
        """Add a plaintext category to older schema5 credential entries.

        The column is additive and metadata-only. New rows get a category from
        the platform title prefix; existing rows are backfilled once, then the
        distinct categories are copied into the editable category table. Later
        startups never rewrite an operator's category choices.
        """
        columns = {row["name"] for row in connection.execute("PRAGMA table_info(credential_entries)")}
        if "category" not in columns:
            connection.execute(
                "ALTER TABLE credential_entries ADD COLUMN category TEXT NOT NULL DEFAULT '其他'")
            rows = connection.execute("SELECT id,title FROM credential_entries").fetchall()
            for row in rows:
                connection.execute(
                    "UPDATE credential_entries SET category=? WHERE id=?",
                    (Store._credential_category_from_title(row["title"]), row["id"]))
        for row in connection.execute("SELECT DISTINCT category FROM credential_entries"):
            name = str(row["category"] or "").strip()
            if name:
                connection.execute(
                    "INSERT OR IGNORE INTO credential_categories(name,created_at) VALUES(?,?)",
                    (name, _now()))
        connection.execute(
            "CREATE INDEX IF NOT EXISTS credential_entries_category ON credential_entries(category)")

    @staticmethod
    def _ensure_focus_columns(connection):
        """Add attention flags to projects and sites in place; schema stays 5."""
        project_columns = {row["name"] for row in connection.execute("PRAGMA table_info(projects)")}
        if "focus" not in project_columns:
            connection.execute("ALTER TABLE projects ADD COLUMN focus INTEGER NOT NULL DEFAULT 0")
        site_columns = {row["name"] for row in connection.execute("PRAGMA table_info(sites)")}
        if "focus" not in site_columns:
            connection.execute("ALTER TABLE sites ADD COLUMN focus INTEGER NOT NULL DEFAULT 0")

    @staticmethod
    def _ensure_reminder_settings(connection):
        """Seed the four rule rows exactly once; existing values are untouched."""
        for key, value in REMINDER_RULE_DEFAULTS:
            connection.execute("INSERT OR IGNORE INTO reminder_settings(key,value) "
                               "VALUES(?,?)", (key, value))

    @staticmethod
    def _ensure_reminder_rules(connection):
        """Seed the two defaults only while the editable rule table is empty.

        The table itself is created with IF NOT EXISTS in _schema, so an older
        database gains it in place and schema stays 5. A non-empty table is
        never touched: operator edits and deletions survive every startup.
        """
        seeded = connection.execute(
            "SELECT value FROM meta WHERE key='reminder_rule_installation_seed'"
        ).fetchone()
        if connection.execute("SELECT 1 FROM reminder_rules LIMIT 1").fetchone():
            # Older builds created the receipt-to-installation default as a node
            # rule with the materials trigger. Normalize that known legacy row.
            connection.execute(
                """UPDATE reminder_rules
                   SET kind='material', amount=7, unit='days'
                   WHERE name=? AND trigger_node='materials'
                     AND target_node='installation' AND kind<>'material'""",
                (REMINDER_RULE_SEEDS[-1]["name"],))
            # Existing databases gain the new default exactly once. Deleting it
            # later must not resurrect it on the next startup.
            if seeded:
                return
            rule = REMINDER_RULE_SEEDS[-1]
            if not connection.execute(
                    "SELECT 1 FROM reminder_rules WHERE kind='material' "
                    "AND target_node='installation'").fetchone():
                created_at = datetime.now(timezone.utc).isoformat(
                    timespec="microseconds")
                connection.execute(
                    """INSERT INTO reminder_rules
                       (id,name,kind,trigger_node,target_node,amount,unit,enabled,
                        created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)""",
                    (str(uuid.uuid4()), rule["name"], rule["kind"],
                     rule["trigger_node"], rule["target_node"], rule["amount"],
                     rule["unit"], rule["enabled"], created_at, created_at))
            connection.execute(
                "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
                ("reminder_rule_installation_seed", "1"))
            return
        # A tiny offset keeps the seeds in their documented order even though
        # created_at has microsecond resolution.
        base = datetime.now(timezone.utc)
        for offset, rule in enumerate(REMINDER_RULE_SEEDS):
            created_at = (base + timedelta(microseconds=offset)).isoformat(
                timespec="microseconds")
            connection.execute(
                """INSERT INTO reminder_rules
                   (id,name,kind,trigger_node,target_node,amount,unit,enabled,
                    created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)""",
                (str(uuid.uuid4()), rule["name"], rule["kind"],
                 rule["trigger_node"], rule["target_node"], rule["amount"],
                 rule["unit"], rule["enabled"], created_at, created_at))
        connection.execute(
            "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
            ("reminder_rule_installation_seed", "1"))

    @staticmethod
    def _meta(connection, key):
        row = connection.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
        return json.loads(row["value"]) if row else None

    @staticmethod
    def _set_meta(connection, key, value):
        connection.execute("INSERT INTO meta(key,value) VALUES(?,?) "
                           "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                           (key, _json(value)))

    def _touch(self, connection):
        value = _now()
        self._set_meta(connection, "updated_at", value)
        return value

    @staticmethod
    def _require_site(connection, site_id):
        _text(site_id, "站点ID", 200)
        if not connection.execute("SELECT 1 FROM sites WHERE id=?", (site_id,)).fetchone():
            raise KeyError(site_id)

    @staticmethod
    def _validate_keys(payload, allowed):
        if not isinstance(payload, dict) or any(key not in allowed for key in payload):
            raise ValidationError("对象包含未知字段或不是 JSON 对象")

    def _validate_site(self, connection, payload, *, creating=False):
        self._validate_keys(payload, _SITE_FIELDS if creating else _SITE_FIELDS | {"nodes"})
        if creating and "name" not in payload:
            raise ValidationError("站点名称必填")
        result = {}
        for field in _SITE_FIELDS & payload.keys():
            value = payload[field]
            if field == "project_id":
                if value is not None:
                    _text(value, field, 200)
                    if not connection.execute("SELECT 1 FROM projects WHERE id=?", (value,)).fetchone():
                        raise ValidationError("项目不存在")
            elif field == "resource_entry_name":
                # Explicit null resets the live default; '' is a manual blank.
                if value is not None:
                    value = _text(value, field, 1000)
            elif field == "actual_completed_at":
                value = _iso_date(value, field)
            elif field == "dispatch_date":
                # Blank or a real calendar date only; never a guessed date.
                value = _iso_date(value, "派单日期")
            elif field == "initiation_date":
                value = _iso_date(value, "立项日期")
            elif field == "construction_company":
                # Manual override text; null clears it like an empty string.
                value = "" if value is None else _text(value, "施工单位", 200)
            elif field == "construction_manager":
                # Manual override text; null clears it like an empty string.
                value = "" if value is None else _text(value, "施工队长", 100)
            elif field == "design_change_status":
                # Default 'na' (不涉及); only the four explicit stages are legal.
                if not isinstance(value, str) or value not in DESIGN_CHANGE_STATUSES:
                    raise ValidationError("未知设计变更状态")
            elif field == "design_change_date":
                # Design changes happen after 开工 and before 完工; the date is
                # strict YYYY-MM-DD or blank, never guessed.
                value = _iso_date(value, "设计变更日期")
            elif field == "design_change_note":
                # Manual explanation; null clears it like an empty string.
                value = "" if value is None else _text(value, "设计变更说明", 500)
            elif field == "focus":
                if isinstance(value, bool):
                    value = 1 if value else 0
                if value not in (0, 1):
                    raise ValidationError("关注标记无效")
                value = int(value)
            elif field == "problem_status":
                if not isinstance(value, str) or value not in PROBLEM_STATUSES:
                    raise ValidationError("未知问题站点状态")
            else:
                value = _text(value, field, 100000 if field == "notes" else 1000)
                if field == "name" and not value.strip():
                    raise ValidationError("站点名称必填")
            result[field] = value
        if "nodes" in payload:
            nodes = payload["nodes"]
            self._validate_keys(nodes, set(NODE_IDS))
            result["nodes"] = {}
            for node_id, values in nodes.items():
                self._validate_keys(values, _NODE_FIELDS)
                result["nodes"][node_id] = {}
                for key, value in values.items():
                    if key == "status":
                        if not isinstance(value, str) or value not in STATUSES:
                            raise ValidationError("未知节点状态")
                    elif key in ("date", "due_date"):
                        value = _iso_date(value, key)
                    elif key == "overdue_ignored":
                        if isinstance(value, bool):
                            value = 1 if value else 0
                        elif value not in (0, 1):
                            raise ValidationError("忽略标记无效")
                    elif key == "overdue_reason":
                        value = _text(value, key, 500)
                    else:
                        value = _text(value, key)
                    result["nodes"][node_id][key] = value
        return result

    @staticmethod
    def _insert_site(connection, site, nodes):
        connection.execute("""INSERT INTO sites
            (id,name,code,project_id,type,actual_completed_at,notes,issues,source_labels,updated_at,
             problem_status,resource_entry_name,dispatch_date,initiation_date,construction_company,construction_manager,
             design_change_status,design_change_date,design_change_note,focus)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (
                site["id"], site["name"], site["code"], site["project_id"], site["type"],
                site["actual_completed_at"], site["notes"], _json(site["issues"]),
                _json(site["source_labels"]), site["updated_at"], site.get("problem_status"),
                site.get("resource_entry_name"), site.get("dispatch_date", ""),
                site.get("initiation_date", ""),
                site.get("construction_company", ""), site.get("construction_manager", ""),
                site.get("design_change_status", "na"), site.get("design_change_date", ""),
                site.get("design_change_note", ""), site.get("focus", 0)))
        connection.executemany("""INSERT INTO nodes
            (site_id,node_id,status,date,due_date,note) VALUES(?,?,?,?,?,?)""",
            [(site["id"], key, item["status"], item["date"], item["due_date"], item["note"])
             for key, item in nodes.items()])

    @staticmethod
    def _attachment_dict(row):
        return {key: row[key] for key in
                ("id", "site_id", "node_id", "filename", "size", "created_at")}

    def _site(self, connection, site_id):
        self._require_site(connection, site_id)
        row = connection.execute("SELECT * FROM sites WHERE id=?", (site_id,)).fetchone()
        result = dict(row)
        result["resource_entry_name_is_default"] = row["resource_entry_name"] is None
        if result["resource_entry_name_is_default"]:
            result["resource_entry_name"] = row["name"]
        result["issues"] = json.loads(row["issues"])
        result["source_labels"] = json.loads(row["source_labels"])
        meta_by_id = {item["node_id"]: item for item in connection.execute(
            "SELECT * FROM node_overdue_meta WHERE site_id=?", (site_id,))}
        by_id = {item["node_id"]: {
            "status": item["status"], "date": item["date"],
            "due_date": item["due_date"], "note": item["note"],
        } for item in connection.execute("SELECT * FROM nodes WHERE site_id=?", (site_id,))}
        result["nodes"] = {key: by_id[key] for key in NODE_IDS}
        result["material_usages"] = [dict(item) for item in connection.execute(
            "SELECT * FROM site_material_usages WHERE site_id=? ORDER BY usage_date,created_at,id",
            (site_id,))]
        ticket = connection.execute(
            "SELECT site_id,owner,due_date,cost,ticket_no,updated_at FROM design_change_tickets WHERE site_id=?",
            (site_id,)).fetchone()
        result["design_ticket"] = dict(ticket) if ticket else {
            "site_id": site_id, "owner": "", "due_date": "", "cost": "",
            "ticket_no": "", "updated_at": ""}
        result["overdue_meta"] = {key: {
            "reason": meta_by_id[key]["reason"] if key in meta_by_id else "",
            "ignored": bool(meta_by_id[key]["ignored"]) if key in meta_by_id else False,
            "ignored_at": meta_by_id[key]["ignored_at"] if key in meta_by_id else "",
        } for key in NODE_IDS}
        result["source_records"] = [
            {"id": item["id"], "source": item["source"], "row_number": item["row_number"],
             "record": json.loads(item["record"])}
            for item in connection.execute("SELECT * FROM source_records WHERE site_id=? "
                                           "ORDER BY source,row_number", (site_id,))]
        if result["problem_status"] is None:
            # Only explicit engineering flags are evidence. Import/data-QA
            # issues, notes and workflow progress do not indicate problem sites.
            flags = set()
            for source in result["source_records"]:
                value = source["record"].get("是否问题站点")
                if isinstance(value, str) and value.strip() in ("是", "否"):
                    flags.add(value.strip())
            result["problem_status"] = ("problem" if flags == {"是"} else
                                        "normal" if flags == {"否"} else "unknown")
        result["attachments"] = [self._attachment_dict(item) for item in connection.execute(
            "SELECT * FROM attachments WHERE site_id=? ORDER BY created_at,id", (site_id,))]
        return result

    def update_design_ticket(self, site_id: str, payload: dict) -> dict:
        """Update owner/SLA/cost/ticket for a site's design-change record."""
        payload = payload or {}
        self._validate_keys(payload, {"owner", "due_date", "cost", "ticket_no"})
        with self._write() as connection:
            before = self._site(connection, site_id)
            old = before.get("design_ticket") or {}
            # Missing keys keep their existing values so the UI can PATCH
            # a single field without wiping the rest of the ticket.
            owner = _text(payload["owner"], "负责人", 100).strip() if "owner" in payload else str(old.get("owner", ""))
            ticket_no = (_text(payload["ticket_no"], "变更单号", 100).strip()
                         if "ticket_no" in payload else str(old.get("ticket_no", "")))
            cost = _text(payload["cost"], "预计费用", 40).strip() if "cost" in payload else str(old.get("cost", ""))
            due_date = (_text(payload["due_date"], "完成时限", 20).strip()
                        if "due_date" in payload else str(old.get("due_date", "")))
            if due_date:
                _iso_date(due_date, "完成时限")
            if cost:
                try:
                    value = float(cost)
                except ValueError:
                    raise ValidationError("预计费用必须是数字。")
                if value < 0 or value > 1_000_000_000_000:
                    raise ValidationError("预计费用超出有效范围。")
            now = _now()
            connection.execute(
                """INSERT INTO design_change_tickets(site_id,owner,due_date,cost,ticket_no,updated_at)
                   VALUES(?,?,?,?,?,?)
                   ON CONFLICT(site_id) DO UPDATE SET owner=excluded.owner,due_date=excluded.due_date,
                   cost=excluded.cost,ticket_no=excluded.ticket_no,updated_at=excluded.updated_at""",
                (site_id, owner, due_date, cost, ticket_no, now))
            connection.execute("UPDATE sites SET updated_at=? WHERE id=?",
                               (now, site_id))
            changes = {key: {"before": old.get(key, ""), "after": new}
                       for key, new in (("owner", owner), ("due_date", due_date),
                                        ("cost", cost), ("ticket_no", ticket_no))
                       if old.get(key, "") != new}
            if changes:
                labels = {"owner": "设计变更负责人", "due_date": "设计变更时限",
                          "cost": "设计变更预计费用", "ticket_no": "设计变更单号"}
                connection.execute(
                    "INSERT INTO activity_log(at,action,entity,entity_id,summary,details) VALUES(?,?,?,?,?,?)",
                    (now, "update", "site", site_id,
                     "更新设计变更：" + "、".join(labels[key] for key in changes),
                     json.dumps({"design_ticket": changes}, ensure_ascii=False)))
        return self.get_site(site_id)["design_ticket"]

    def get_site(self, site_id: str) -> dict:
        with self._connect() as connection:
            connection.execute("BEGIN")
            return self._site(connection, site_id)

    def bootstrap(self) -> dict:
        with self._connect() as connection:
            connection.execute("BEGIN")
            return {
                "nodes": [dict(node) for node in NODES],
                "projects": [dict(row) for row in connection.execute(
                    "SELECT * FROM projects ORDER BY name,code,id")],
                "sites": [self._site(connection, row["id"]) for row in connection.execute(
                    "SELECT id FROM sites ORDER BY rowid")],
                "meta": {"schema_version": self._meta(connection, "schema_version"), "server_date": date.today().isoformat(),
                         "db_path": str(self.db_path),
                         "seed_info": self._meta(connection, "seed_info"),
                         "updated_at": self._meta(connection, "updated_at")},
            }


    # ---- Read model: shell + paginated ledger query ---------------------
    # The legacy /api/bootstrap response is kept for compatibility. These
    # additive reads avoid N+1 hydration and never include source/attachment
    # blobs in a ledger page.
    _QUERY_SORTS = {
        "default": ("s.rowid", "int"),
        "updated": ("s.updated_at", "text"),
        "dispatch": ("s.dispatch_date", "text"),
        "initiation": ("s.initiation_date", "text"),
        "name": ("s.name", "text"),
        "code": ("s.code", "text"),
        "type": ("s.type", "text"),
        "actual": ("s.actual_completed_at", "text"),
        "problem": (f"CASE ({_PROBLEM_STATUS_SQL}) "
                    "WHEN 'problem' THEN 0 WHEN 'unknown' THEN 1 "
                    "WHEN 'normal' THEN 2 ELSE 3 END", "int"),
        "manager": ("s.construction_manager", "text"),
        "notes": ("s.notes", "text"),
        "company": ("s.construction_company", "text"),
        "project": ("COALESCE(p.name,'')", "text"),
        "taskcode": ("s.code", "text"),
    }

    @staticmethod
    def _query_list(payload, key, limit=2000):
        value = payload.get(key)
        if value is None:
            return None
        if not isinstance(value, list) or len(value) > limit:
            raise ValidationError(f"{key} 必须是数组且不超过 {limit} 项")
        result = []
        for item in value:
            if not isinstance(item, str):
                raise ValidationError(f"{key} 只能包含字符串")
            result.append(item)
        return result

    @staticmethod
    def _like_escape(value: str) -> str:
        return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")

    def shell(self) -> dict:
        """Small first-paint payload: no site rows and no per-site queries."""
        with self._connect() as connection:
            connection.execute("BEGIN")
            projects = [dict(row) for row in connection.execute(
                "SELECT * FROM projects ORDER BY name,code,id")]
            counts = connection.execute(
                """SELECT COUNT(*),
                          COALESCE(SUM(CASE WHEN project_id IS NULL THEN 1 ELSE 0 END),0),
                          COALESCE(SUM(CASE WHEN TRIM(dispatch_date)='' THEN 1 ELSE 0 END),0),
                          COALESCE(SUM(CASE WHEN TRIM(actual_completed_at)='' THEN 1 ELSE 0 END),0),
                          COALESCE(SUM(CASE WHEN TRIM(code)='' THEN 1 ELSE 0 END),0)
                   FROM sites""").fetchone()
            return {
                "nodes": [dict(node) for node in NODES],
                "projects": projects,
                "counts": {
                    "sites": counts[0],
                    "unassigned": counts[1],
                    "completion": {
                        "dispatch": counts[2],
                        "actual": counts[3],
                        "project": counts[1],
                        "code": counts[4],
                    },
                },
                "meta": {
                    "schema_version": self._meta(connection, "schema_version"),
                    "server_date": date.today().isoformat(),
                    "db_path": str(self.db_path),
                    "seed_info": self._meta(connection, "seed_info"),
                    "updated_at": self._meta(connection, "updated_at"),
                },
            }

    def _query_cursor(self, cursor, sort: str, direction: str):
        if not cursor:
            return None
        if not isinstance(cursor, str) or len(cursor) > 4096:
            raise ValidationError("分页游标无效")
        try:
            raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
            value = json.loads(raw.decode("utf-8"))
        except Exception:
            raise ValidationError("分页游标无效")
        if not isinstance(value, dict) or value.get("s") != sort or value.get("d") != direction:
            raise ValidationError("分页游标与排序条件不匹配")
        if "v" not in value or "id" not in value:
            raise ValidationError("分页游标无效")
        return value

    def query_sites(self, payload: dict) -> dict:
        payload = payload or {}
        self._validate_keys(payload, {
            "view", "project_ids", "keyword", "types", "companies",
            "problem_status", "actual_mode", "actual_date", "actual_from",
            "actual_to", "initiation_mode", "initiation_date", "initiation_from",
            "initiation_to", "completion", "node_id", "status",
            "node_date_from", "node_date_to",
            "sort", "dir", "cursor", "offset", "limit",
        })
        view = payload.get("view", "all")
        if view not in ("all", "unassigned"):
            raise ValidationError("视图参数无效")
        try:
            limit = int(payload.get("limit", 50))
        except (TypeError, ValueError):
            raise ValidationError("每页数量无效")
        if limit < 1 or limit > 100:
            raise ValidationError("每页数量必须在 1 到 100 之间")
        try:
            offset = int(payload.get("offset", 0) or 0)
        except (TypeError, ValueError):
            raise ValidationError("分页偏移无效")
        if offset < 0 or offset > 10000000:
            raise ValidationError("分页偏移无效")
        if payload.get("cursor") and offset:
            raise ValidationError("游标和偏移不能同时使用")
        sort = payload.get("sort", "default")
        if not isinstance(sort, str) or sort not in self._QUERY_SORTS:
            raise ValidationError("不支持该排序字段")
        direction = payload.get("dir", "asc")
        if direction not in ("asc", "desc"):
            raise ValidationError("排序方向无效")
        status = payload.get("status", "all")
        if status not in ("all", "done", "pending", "unknown", "in_progress", "not_started"):
            raise ValidationError("节点状态参数无效")
        problem = payload.get("problem_status", "all")
        if problem not in ("all",) + PROBLEM_STATUSES:
            raise ValidationError("问题站点参数无效")
        completion = payload.get("completion", "all")
        if completion not in ("all", "dispatch", "actual", "project", "code"):
            raise ValidationError("补全筛选参数无效")

        where = []
        params = []
        if view == "unassigned":
            where.append("s.project_id IS NULL")
        project_ids = self._query_list(payload, "project_ids")
        if project_ids is not None and project_ids != ["all"]:
            if not project_ids:
                where.append("0=1")
            else:
                real = [item for item in project_ids if item != "unassigned"]
                clauses = []
                if "unassigned" in project_ids:
                    clauses.append("s.project_id IS NULL")
                if real:
                    clauses.append("s.project_id IN (%s)" % ",".join("?" * len(real)))
                    params.extend(real)
                where.append("(" + " OR ".join(clauses) + ")")

        keyword = payload.get("keyword", "")
        if not isinstance(keyword, str):
            raise ValidationError("搜索关键词无效")
        keyword = keyword.strip()
        if keyword:
            escaped = f"%{self._like_escape(keyword)}%"
            where.append("""(
                s.name LIKE ? ESCAPE '\\' OR s.code LIKE ? ESCAPE '\\' OR s.id LIKE ? ESCAPE '\\'
                OR s.type LIKE ? ESCAPE '\\' OR s.notes LIKE ? ESCAPE '\\'
                OR s.construction_company LIKE ? ESCAPE '\\'
                OR s.construction_manager LIKE ? ESCAPE '\\'
                OR COALESCE(p.name,'') LIKE ? ESCAPE '\\'
            )""")
            params.extend([escaped] * 8)

        types = self._query_list(payload, "types")
        if types:
            where.append("s.type IN (%s)" % ",".join("?" * len(types)))
            params.extend(types)

        companies = self._query_list(payload, "companies")
        if companies:
            named = [value for value in companies if value]
            clauses = []
            if named:
                clauses.append("TRIM(s.construction_company) IN (%s)" % ",".join("?" * len(named)))
                params.extend(named)
                clauses.append("""(TRIM(COALESCE(s.construction_company,''))='' AND EXISTS (
                    SELECT 1 FROM source_records sr WHERE sr.site_id=s.id AND sr.source='tasks'
                    AND TRIM(COALESCE(json_extract(sr.record,'$."施工单位"'),'')) IN (%s)))""" % ",".join("?" * len(named)))
                params.extend(named)
            if "" in companies:
                clauses.append("""(TRIM(COALESCE(s.construction_company,''))='' AND NOT EXISTS (
                    SELECT 1 FROM source_records sr WHERE sr.site_id=s.id AND sr.source='tasks'
                    AND TRIM(COALESCE(json_extract(sr.record,'$."施工单位"'),''))<>''))""")
            where.append("(" + " OR ".join(clauses) + ")" if clauses else "0=1")

        if problem != "all":
            where.append(f"({_PROBLEM_STATUS_SQL})=?")
            params.append(problem)

        actual_mode = payload.get("actual_mode", "all")
        if actual_mode not in ("all", "empty", "notempty", "on", "range"):
            raise ValidationError("现场完工筛选参数无效")
        actual_date = payload.get("actual_date", "")
        actual_from = payload.get("actual_from", "")
        actual_to = payload.get("actual_to", "")
        for label, value in (("实际完工日期", actual_date), ("实际完工起始", actual_from), ("实际完工结束", actual_to)):
            if value and not isinstance(value, str):
                raise ValidationError(f"{label}无效")
            if value:
                _iso_date(value, label)
        if actual_mode == "empty":
            where.append("TRIM(s.actual_completed_at)=''")
        elif actual_mode == "notempty":
            where.append("TRIM(s.actual_completed_at)<>''")
        elif actual_mode == "on":
            if actual_date:
                where.append("substr(s.actual_completed_at,1,10)=?")
                params.append(actual_date)
            else:
                where.append("TRIM(s.actual_completed_at)<>''")
        elif actual_mode == "range":
            if actual_from:
                where.append("substr(s.actual_completed_at,1,10)>=?")
                params.append(actual_from)
            if actual_to:
                where.append("substr(s.actual_completed_at,1,10)<=?")
                params.append(actual_to)

        initiation_mode = payload.get("initiation_mode", "all")
        if initiation_mode not in ("all", "empty", "notempty", "on", "range"):
            raise ValidationError("立项日期筛选参数无效")
        initiation_date = payload.get("initiation_date", "")
        initiation_from = payload.get("initiation_from", "")
        initiation_to = payload.get("initiation_to", "")
        for label, value in (("立项日期", initiation_date), ("立项起始", initiation_from), ("立项结束", initiation_to)):
            if value and not isinstance(value, str):
                raise ValidationError(f"{label}无效")
            if value:
                _iso_date(value, label)
        if initiation_mode == "empty":
            where.append("TRIM(s.initiation_date)=''")
        elif initiation_mode == "notempty":
            where.append("TRIM(s.initiation_date)<>''")
        elif initiation_mode == "on":
            if initiation_date:
                where.append("substr(s.initiation_date,1,10)=?")
                params.append(initiation_date)
            else:
                where.append("TRIM(s.initiation_date)<>''")
        elif initiation_mode == "range":
            if initiation_from:
                where.append("substr(s.initiation_date,1,10)>=?")
                params.append(initiation_from)
            if initiation_to:
                where.append("substr(s.initiation_date,1,10)<=?")
                params.append(initiation_to)

        if completion == "dispatch":
            where.append("TRIM(s.dispatch_date)=''")
        elif completion == "actual":
            where.append("TRIM(s.actual_completed_at)=''")
        elif completion == "project":
            where.append("s.project_id IS NULL")
        elif completion == "code":
            where.append("TRIM(s.code)=''")

        node_date_from = payload.get("node_date_from", "")
        node_date_to = payload.get("node_date_to", "")
        for label, value in (("节点日期起始", node_date_from), ("节点日期结束", node_date_to)):
            if value and not isinstance(value, str):
                raise ValidationError(f"{label}无效")
            if value:
                _iso_date(value, label)
        node_date_active = bool(node_date_from or node_date_to)

        def node_date_clause(alias="n"):
            parts = [f"TRIM(COALESCE({alias}.date,''))<>''"]
            values = []
            if node_date_from:
                parts.append(f"substr({alias}.date,1,10)>=?")
                values.append(node_date_from)
            if node_date_to:
                parts.append(f"substr({alias}.date,1,10)<=?")
                values.append(node_date_to)
            return " AND ".join(parts), values

        base_where = list(where)
        base_params = list(params)
        node_id = payload.get("node_id")
        if node_id:
            if node_id not in NODE_IDS:
                raise ValidationError("节点参数无效")
            node_exists = "EXISTS (SELECT 1 FROM nodes n WHERE n.node_id=? AND n.site_id=s.id AND n.status IN (%s))"
            if status == "pending":
                where.append(node_exists % "'not_started','in_progress'")
                params.append(node_id)
            elif status == "unknown":
                where.append("NOT EXISTS (SELECT 1 FROM nodes n WHERE n.node_id=? AND n.site_id=s.id AND n.status<>'unknown')")
                params.append(node_id)
            elif status != "all":
                where.append(node_exists % "?")
                params.extend([node_id, status])
            if node_date_active:
                date_clause, date_params = node_date_clause()
                where.append(f"EXISTS (SELECT 1 FROM nodes n WHERE n.node_id=? AND n.site_id=s.id AND {date_clause})")
                params.append(node_id)
                params.extend(date_params)
        elif node_date_active:
            date_clause, date_params = node_date_clause()
            date_exists = f"EXISTS (SELECT 1 FROM nodes n WHERE n.site_id=s.id AND {date_clause})"
            if status == "pending":
                where.append(f"EXISTS (SELECT 1 FROM nodes n WHERE n.site_id=s.id AND n.status IN ('not_started','in_progress') AND {date_clause})")
                params.extend(date_params)
            elif status == "done":
                where.append("NOT EXISTS (SELECT 1 FROM nodes n WHERE n.site_id=s.id AND n.status<>'done')")
                where.append(date_exists)
                params.extend(date_params)
            elif status != "all":
                where.append(f"EXISTS (SELECT 1 FROM nodes n WHERE n.site_id=s.id AND n.status=? AND {date_clause})")
                params.append(status)
                params.extend(date_params)
            else:
                where.append(date_exists)
                params.extend(date_params)
        elif status == "pending":
            where.append("EXISTS (SELECT 1 FROM nodes n WHERE n.site_id=s.id AND n.status IN ('not_started','in_progress'))")
        elif status == "done":
            where.append("NOT EXISTS (SELECT 1 FROM nodes n WHERE n.site_id=s.id AND n.status<>'done')")
        elif status != "all":
            where.append("EXISTS (SELECT 1 FROM nodes n WHERE n.site_id=s.id AND n.status=?)")
            params.append(status)

        base = " FROM sites s LEFT JOIN projects p ON p.id=s.project_id"
        clause = (" WHERE " + " AND ".join(where)) if where else ""
        with self._connect() as connection:
            connection.execute("BEGIN")
            total_count = connection.execute("SELECT COUNT(*)" + base + clause, params).fetchone()[0]

            # Counts are intentionally independent of the selected node/status:
            # they show how many sites (within the other filters) fall into each
            # node's date range, and power the node-date summary buttons.
            node_date_counts = {item: 0 for item in NODE_IDS}
            node_status_counts = None
            base_clause = (" WHERE " + " AND ".join(base_where)) if base_where else ""
            if node_date_active:
                count_date_clause, count_date_params = node_date_clause()
                count_sql = (
                    "SELECT n.node_id, COUNT(DISTINCT s.id) AS c"
                    " FROM sites s LEFT JOIN projects p ON p.id=s.project_id"
                    " JOIN nodes n ON n.site_id=s.id"
                    " WHERE " + " AND ".join(base_where + [count_date_clause]) +
                    " GROUP BY n.node_id"
                )
                for item in connection.execute(count_sql, base_params + count_date_params):
                    if item["node_id"] in node_date_counts:
                        node_date_counts[item["node_id"]] = item["c"]
            else:
                base_total = connection.execute("SELECT COUNT(*)" + base + base_clause, base_params).fetchone()[0]
                for key in node_date_counts:
                    node_date_counts[key] = base_total
            if node_id:
                if node_date_active:
                    count_date_clause, count_date_params = node_date_clause()
                    status_sql = (
                        "SELECT COALESCE(NULLIF(n.status,''),'unknown') AS status, COUNT(DISTINCT s.id) AS c"
                        " FROM sites s LEFT JOIN projects p ON p.id=s.project_id"
                        " JOIN nodes n ON n.site_id=s.id AND n.node_id=?"
                        " WHERE " + " AND ".join(base_where + [count_date_clause]) +
                        " GROUP BY status"
                    )
                    status_params = [node_id] + base_params + count_date_params
                else:
                    status_sql = (
                        "SELECT COALESCE(NULLIF(n.status,''),'unknown') AS status, COUNT(DISTINCT s.id) AS c"
                        " FROM sites s LEFT JOIN projects p ON p.id=s.project_id"
                        " LEFT JOIN nodes n ON n.site_id=s.id AND n.node_id=?" + base_clause +
                        " GROUP BY status"
                    )
                    status_params = [node_id] + base_params
                node_status_counts = {key: 0 for key in (
                    "all", "done", "pending", "unknown", "in_progress", "not_started")}
                for item in connection.execute(status_sql, status_params):
                    raw = item["status"]
                    state = raw if raw in ("unknown", "not_started", "in_progress", "done") else "unknown"
                    node_status_counts["all"] += item["c"]
                    node_status_counts[state] += item["c"]
                    if state in ("not_started", "in_progress"):
                        node_status_counts["pending"] += item["c"]

            expr, kind = self._QUERY_SORTS[sort]
            value_expr = expr if kind == "int" else f"COALESCE({expr},'')"
            page_params = list(params)
            cursor = self._query_cursor(payload.get("cursor"), sort, direction)
            if cursor is not None:
                if sort == "default":
                    where_cursor = "s.rowid > ?" if direction == "asc" else "s.rowid < ?"
                    page_clause = clause + (" AND " if where else " WHERE ") + where_cursor
                    page_params.append(cursor["id"])
                else:
                    op = ">" if direction == "asc" else "<"
                    page_clause = clause + (" AND " if where else " WHERE ") + (
                        f"({value_expr} {op} ? OR ({value_expr} = ? AND s.rowid {op} ?))")
                    page_params.extend([cursor["v"], cursor["v"], cursor["id"]])
            else:
                page_clause = clause
            rows = connection.execute(
                f"SELECT s.rowid AS _rowid, s.*, COALESCE(p.name,'') AS project_name, {value_expr} AS _sort_value"
                f"{base}{page_clause} ORDER BY {value_expr} {direction.upper()}, s.rowid {direction.upper()}"
                + (" LIMIT ? OFFSET ?" if offset else " LIMIT ?"),
                page_params + ([limit + 1, offset] if offset else [limit + 1])).fetchall()
            has_more = len(rows) > limit
            rows = rows[:limit]
            site_ids = [row["id"] for row in rows]
            by_id = {row["id"]: row["problem_status"] for row in rows}
            nodes = {site_id: {node_id: {"status": "unknown", "date": "", "due_date": ""}
                               for node_id in NODE_IDS} for site_id in site_ids}
            if site_ids:
                placeholders = ",".join("?" * len(site_ids))
                for item in connection.execute(
                        f"SELECT site_id,node_id,status,date,due_date FROM nodes WHERE site_id IN ({placeholders})",
                        site_ids):
                    if item["site_id"] in nodes and item["node_id"] in nodes[item["site_id"]]:
                        nodes[item["site_id"]][item["node_id"]] = {
                            "status": item["status"], "date": item["date"], "due_date": item["due_date"]}
            legacy = [row["id"] for row in rows if row["problem_status"] is None]
            if legacy:
                flags_by_site = {site_id: set() for site_id in legacy}
                placeholders = ",".join("?" * len(legacy))
                for item in connection.execute(
                        f"SELECT site_id,record FROM source_records WHERE site_id IN ({placeholders})",
                        legacy):
                    try:
                        record = json.loads(item["record"])
                    except Exception:
                        continue
                    value = record.get("是否问题站点")
                    if isinstance(value, str) and value.strip() in ("是", "否"):
                        flags_by_site[item["site_id"]].add(value.strip())
                for site_id, flags in flags_by_site.items():
                    if flags == {"是"}:
                        by_id[site_id] = "problem"
                    elif flags == {"否"}:
                        by_id[site_id] = "normal"
            received = {}
            if site_ids:
                placeholders = ",".join("?" * len(site_ids))
                try:
                    for item in connection.execute(
                            f"""SELECT a.site_id, MAX(d.received_date) AS received
                                FROM material_allocations a
                                JOIN material_lines l ON l.id=a.line_id
                                JOIN material_documents d ON d.id=l.document_id
                                WHERE a.site_id IN ({placeholders}) AND TRIM(d.received_date)<>''
                                GROUP BY a.site_id""", site_ids):
                        received[item["site_id"]] = item["received"]
                except sqlite3.Error:
                    received = {}

        result = []
        for row in rows:
            if row["problem_status"] is None:
                row = dict(row)
                row["problem_status"] = by_id.get(row["id"], "unknown")
            item = dict(row)
            rowid = item.pop("_rowid")
            sort_value = item.pop("_sort_value", None)
            item["issues"] = json.loads(item.get("issues") or "[]")
            item["source_labels"] = json.loads(item.get("source_labels") or "[]")
            item["resource_entry_name_is_default"] = item.get("resource_entry_name") is None
            if item["resource_entry_name_is_default"]:
                item["resource_entry_name"] = item["name"]
            item["project_name"] = item.pop("project_name", "") or ""
            item["problem_status"] = item.get("problem_status") or "unknown"
            item["nodes"] = nodes.get(item["id"], {})
            item["material_received_date"] = received.get(item["id"], "")
            result.append(item)
        next_cursor = ""
        if has_more and rows:
            last = rows[-1]
            if sort == "default":
                value = last["_rowid"]
            else:
                value = last["_sort_value"]
            next_cursor = base64.urlsafe_b64encode(json.dumps(
                {"s": sort, "d": direction, "v": value, "id": last["_rowid"]},
                ensure_ascii=False).encode("utf-8")).decode("ascii").rstrip("=")
        return {
            "rows": result,
            "total": total_count,
            "next_cursor": next_cursor,
            "limit": limit,
            "sort": sort,
            "dir": direction,
            "node_date_counts": node_date_counts,
            "node_status_counts": node_status_counts,
        }

    def create_project(self, payload: dict) -> dict:
        self._validate_keys(payload, {"name", "code", "owner", "focus"})
        name = _text(payload.get("name", ""), "项目名称", 1000)
        code = _text(payload.get("code", ""), "项目编码", 1000)
        owner = _text(payload.get("owner", ""), "负责人", 100)
        focus = payload.get("focus", 0)
        if isinstance(focus, bool):
            focus = 1 if focus else 0
        if focus not in (0, 1):
            raise ValidationError("关注标记无效")
        if not name.strip():
            raise ValidationError("项目名称必填")
        project = {"id": str(uuid.uuid4()), "code": code, "name": name, "owner": owner,
                   "focus": int(focus)}
        with self._write() as connection:
            connection.execute("INSERT INTO projects(id,code,name,owner,focus) VALUES(?,?,?,?,?)",
                               (project["id"], code, name, owner, project["focus"]))
            self._touch(connection)
        return project

    def update_project(self, project_id: str, payload: dict) -> dict:
        self._validate_keys(payload, {"owner", "focus"})
        if not payload:
            raise ValidationError("没有可更新的字段")
        changes = {}
        if "owner" in payload:
            changes["owner"] = _text(payload.get("owner", ""), "负责人", 100)
        if "focus" in payload:
            focus = payload.get("focus")
            if isinstance(focus, bool):
                focus = 1 if focus else 0
            if focus not in (0, 1):
                raise ValidationError("关注标记无效")
            changes["focus"] = int(focus)
        with self._write() as connection:
            row = connection.execute("SELECT * FROM projects WHERE id=?", (project_id,)).fetchone()
            if row is None:
                raise ValidationError("项目不存在")
            assignments = ",".join(f"{key}=?" for key in changes)
            connection.execute(f"UPDATE projects SET {assignments} WHERE id=?",
                               (*changes.values(), project_id))
            self._touch(connection)
            updated = connection.execute("SELECT * FROM projects WHERE id=?", (project_id,)).fetchone()
        return dict(updated)

    @staticmethod
    def _b64_field(value, label, min_bytes=1, max_bytes=65536):
        if not isinstance(value, str) or not value.strip():
            raise ValidationError(f"{label}不能为空")
        try:
            raw = base64.b64decode(value, validate=True)
        except Exception:
            raise ValidationError(f"{label}不是有效的加密数据")
        if not (min_bytes <= len(raw) <= max_bytes):
            raise ValidationError(f"{label}长度无效")
        return value

    def credential_vault_status(self) -> dict:
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM credential_vault WHERE id=1").fetchone()
        if row is None:
            return {"configured": False}
        return {"configured": True, "salt": row["salt"], "iterations": row["iterations"],
                "key_iv": row["key_iv"], "key_cipher": row["key_cipher"],
                "check_iv": row["check_iv"], "check_cipher": row["check_cipher"],
                "recovery_salt": row["recovery_salt"], "recovery_iv": row["recovery_iv"],
                "recovery_cipher": row["recovery_cipher"],
                "recovery_configured": bool(row["recovery_salt"] and row["recovery_iv"] and row["recovery_cipher"]),
                "updated_at": row["updated_at"]}

    def setup_credential_vault(self, payload: dict) -> dict:
        self._validate_keys(payload, {"salt", "iterations", "key_iv", "key_cipher",
                                      "check_iv", "check_cipher", "recovery_salt",
                                      "recovery_iv", "recovery_cipher"})
        salt = self._b64_field(payload.get("salt"), "盐值", 16, 64)
        key_iv = self._b64_field(payload.get("key_iv"), "密钥向量", 12, 12)
        key_cipher = self._b64_field(payload.get("key_cipher"), "密钥密文", 32, 256)
        check_iv = self._b64_field(payload.get("check_iv"), "校验向量", 12, 12)
        check_cipher = self._b64_field(payload.get("check_cipher"), "校验密文", 16, 256)
        recovery_salt = self._b64_field(payload.get("recovery_salt"), "安全码盐值", 16, 64)
        recovery_iv = self._b64_field(payload.get("recovery_iv"), "安全码向量", 12, 12)
        recovery_cipher = self._b64_field(payload.get("recovery_cipher"), "安全码密文", 32, 256)
        iterations = payload.get("iterations")
        if isinstance(iterations, bool) or not isinstance(iterations, int) or not 100000 <= iterations <= 1000000:
            raise ValidationError("密钥迭代次数无效")
        now = _now()
        with self._write() as connection:
            if connection.execute("SELECT 1 FROM credential_vault WHERE id=1").fetchone():
                raise ValidationError("密码库已初始化，请直接解锁")
            connection.execute(
                "INSERT INTO credential_vault(id,salt,iterations,key_iv,key_cipher,check_iv,check_cipher,"
                "recovery_salt,recovery_iv,recovery_cipher,created_at,updated_at) "
                "VALUES(1,?,?,?,?,?,?,?,?,?,?,?)",
                (salt, iterations, key_iv, key_cipher, check_iv, check_cipher,
                 recovery_salt, recovery_iv, recovery_cipher, now, now))
        return {"configured": True, "salt": salt, "iterations": iterations,
                "key_iv": key_iv, "key_cipher": key_cipher,
                "check_iv": check_iv, "check_cipher": check_cipher,
                "recovery_salt": recovery_salt, "recovery_iv": recovery_iv,
                "recovery_cipher": recovery_cipher, "recovery_configured": True,
                "updated_at": now}

    def rekey_credential_vault(self, payload: dict) -> dict:
        """Replace the password wrapper while preserving entries and master key."""
        self._validate_keys(payload, {"salt", "iterations", "key_iv", "key_cipher",
                                      "check_iv", "check_cipher", "recovery_salt",
                                      "recovery_iv", "recovery_cipher"})
        salt = self._b64_field(payload.get("salt"), "盐值", 16, 64)
        key_iv = self._b64_field(payload.get("key_iv"), "密钥向量", 12, 12)
        key_cipher = self._b64_field(payload.get("key_cipher"), "密钥密文", 32, 256)
        check_iv = self._b64_field(payload.get("check_iv"), "校验向量", 12, 12)
        check_cipher = self._b64_field(payload.get("check_cipher"), "校验密文", 16, 256)
        recovery_salt = self._b64_field(payload.get("recovery_salt"), "安全码盐值", 16, 64)
        recovery_iv = self._b64_field(payload.get("recovery_iv"), "安全码向量", 12, 12)
        recovery_cipher = self._b64_field(payload.get("recovery_cipher"), "安全码密文", 32, 256)
        iterations = payload.get("iterations")
        if isinstance(iterations, bool) or not isinstance(iterations, int) or not 100000 <= iterations <= 1000000:
            raise ValidationError("密钥迭代次数无效")
        now = _now()
        with self._write() as connection:
            if not connection.execute("SELECT 1 FROM credential_vault WHERE id=1").fetchone():
                raise ValidationError("密码库尚未初始化")
            connection.execute(
                "UPDATE credential_vault SET salt=?,iterations=?,key_iv=?,key_cipher=?,check_iv=?,"
                "check_cipher=?,recovery_salt=?,recovery_iv=?,recovery_cipher=?,updated_at=? WHERE id=1",
                (salt, iterations, key_iv, key_cipher, check_iv, check_cipher,
                 recovery_salt, recovery_iv, recovery_cipher, now))
        return {"configured": True, "salt": salt, "iterations": iterations,
                "key_iv": key_iv, "key_cipher": key_cipher,
                "check_iv": check_iv, "check_cipher": check_cipher,
                "recovery_salt": recovery_salt, "recovery_iv": recovery_iv,
                "recovery_cipher": recovery_cipher, "recovery_configured": True,
                "updated_at": now}

    def set_credential_recovery(self, payload: dict) -> dict:
        """Rotate the recovery wrapper without changing the password/key."""
        self._validate_keys(payload, {"recovery_salt", "recovery_iv", "recovery_cipher"})
        recovery_salt = self._b64_field(payload.get("recovery_salt"), "安全码盐值", 16, 64)
        recovery_iv = self._b64_field(payload.get("recovery_iv"), "安全码向量", 12, 12)
        recovery_cipher = self._b64_field(payload.get("recovery_cipher"), "安全码密文", 32, 256)
        now = _now()
        with self._write() as connection:
            if not connection.execute("SELECT 1 FROM credential_vault WHERE id=1").fetchone():
                raise ValidationError("密码库尚未初始化")
            connection.execute(
                "UPDATE credential_vault SET recovery_salt=?,recovery_iv=?,recovery_cipher=?,updated_at=? WHERE id=1",
                (recovery_salt, recovery_iv, recovery_cipher, now))
        return {"recovery_configured": True, "updated_at": now}

    @staticmethod
    def _credential_row(row) -> dict:
        return {key: row[key] for key in (
            "id", "title", "category", "url", "person", "account", "password_iv", "password_cipher",
            "notes_iv", "notes_cipher", "created_at", "updated_at")}

    @staticmethod
    def _ensure_credential_category_row(connection, name: str):
        connection.execute(
            "INSERT OR IGNORE INTO credential_categories(name,created_at) VALUES(?,?)",
            (name, _now()))

    def list_credential_categories(self) -> list:
        with self._connect() as connection:
            self._ensure_credential_category_column(connection)
            rows = connection.execute(
                "SELECT c.name, c.created_at, COUNT(e.id) AS count "
                "FROM credential_categories c LEFT JOIN credential_entries e ON e.category=c.name "
                "GROUP BY c.name ORDER BY c.name COLLATE NOCASE").fetchall()
        categories = [{"name": row["name"], "count": row["count"], "created_at": row["created_at"]}
                      for row in rows]
        if not any(row["name"] == "其他" for row in categories):
            categories.append({"name": "其他", "count": 0, "created_at": ""})
        return categories

    def create_credential_category(self, payload: dict) -> dict:
        self._validate_keys(payload, {"name"})
        name = self._normalize_credential_category(payload.get("name"), required=True)
        with self._write() as connection:
            self._ensure_credential_category_row(connection, name)
        return {"name": name}

    def rename_credential_category(self, old_name: str, payload: dict) -> dict:
        self._validate_keys(payload, {"name"})
        old = self._normalize_credential_category(old_name, required=True)
        new = self._normalize_credential_category(payload.get("name"), required=True)
        if old == new:
            return {"name": new, "renamed": 0}
        with self._write() as connection:
            if not connection.execute(
                    "SELECT 1 FROM credential_categories WHERE name=?", (old,)).fetchone():
                raise KeyError(old)
            if connection.execute(
                    "SELECT 1 FROM credential_categories WHERE name=?", (new,)).fetchone():
                raise ConflictError("分类名称已存在")
            cursor = connection.execute(
                "UPDATE credential_entries SET category=?, updated_at=? WHERE category=?",
                (new, _now(), old))
            connection.execute(
                "INSERT INTO credential_categories(name,created_at) VALUES(?,?)", (new, _now()))
            connection.execute("DELETE FROM credential_categories WHERE name=?", (old,))
        return {"name": new, "renamed": cursor.rowcount}

    def delete_credential_category(self, name: str) -> dict:
        category = self._normalize_credential_category(name, required=True)
        if category == "其他":
            raise ValidationError("“其他”分类不能删除")
        with self._write() as connection:
            if not connection.execute(
                    "SELECT 1 FROM credential_categories WHERE name=?", (category,)).fetchone():
                raise KeyError(category)
            count = connection.execute(
                "SELECT COUNT(*) AS n FROM credential_entries WHERE category=?", (category,)).fetchone()["n"]
            if count:
                raise ConflictError(f"该分类下还有 {count} 条账号，请先批量调整")
            connection.execute("DELETE FROM credential_categories WHERE name=?", (category,))
        return {"deleted": category}

    def assign_credentials_category(self, payload: dict) -> dict:
        self._validate_keys(payload, {"ids", "category"})
        ids = payload.get("ids")
        if not isinstance(ids, list) or not ids:
            raise ValidationError("请选择要调整的账号")
        if len(ids) > 1000:
            raise ValidationError("一次最多调整 1000 条账号")
        category = self._normalize_credential_category(payload.get("category"), required=True)
        updated = 0
        with self._write() as connection:
            self._ensure_credential_category_row(connection, category)
            for entry_id in ids:
                cursor = connection.execute(
                    "UPDATE credential_entries SET category=?, updated_at=? WHERE id=?",
                    (category, _now(), str(entry_id)))
                updated += cursor.rowcount
        return {"updated": updated, "category": category}

    def list_credentials(self) -> list:
        with self._connect() as connection:
            rows = connection.execute("SELECT * FROM credential_entries ORDER BY updated_at DESC, title COLLATE NOCASE").fetchall()
        return [self._credential_row(row) for row in rows]

    def create_credential(self, payload: dict) -> dict:
        self._validate_keys(payload, {"title", "category", "url", "person", "account", "password_iv",
                                     "password_cipher", "notes_iv", "notes_cipher"})
        title = _text(payload.get("title", ""), "平台名称", 200)
        category = self._normalize_credential_category(
            payload.get("category") or self._credential_category_from_title(title))
        url = _text(payload.get("url", ""), "网址", 1000)
        person = _text(payload.get("person", ""), "使用人", 200)
        account = _text(payload.get("account", ""), "账号", 300)
        if not title.strip():
            raise ValidationError("平台名称必填")
        if not account.strip():
            raise ValidationError("账号必填")
        password_iv = self._b64_field(payload.get("password_iv"), "密码向量", 12, 12)
        password_cipher = self._b64_field(payload.get("password_cipher"), "密码密文", 16, 65536)
        notes_iv = payload.get("notes_iv", "")
        notes_cipher = payload.get("notes_cipher", "")
        if notes_cipher:
            notes_iv = self._b64_field(notes_iv, "备注向量", 12, 12)
            notes_cipher = self._b64_field(notes_cipher, "备注密文", 16, 65536)
        else:
            notes_iv, notes_cipher = "", ""
        now = _now()
        entry = {"id": str(uuid.uuid4()), "title": title, "category": category, "url": url,
                 "person": person, "account": account, "password_iv": password_iv,
                 "password_cipher": password_cipher,
                 "notes_iv": notes_iv, "notes_cipher": notes_cipher,
                 "created_at": now, "updated_at": now}
        with self._write() as connection:
            if not connection.execute("SELECT 1 FROM credential_vault WHERE id=1").fetchone():
                raise ValidationError("请先初始化密码库")
            self._ensure_credential_category_row(connection, category)
            connection.execute(
                "INSERT INTO credential_entries(id,title,category,url,person,account,password_iv,password_cipher,notes_iv,notes_cipher,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (entry["id"], title, category, url, person, account, password_iv, password_cipher,
                 notes_iv, notes_cipher, now, now))
        return entry

    def update_credential(self, entry_id: str, payload: dict) -> dict:
        self._validate_keys(payload, {"title", "category", "url", "person", "account", "password_iv",
                                     "password_cipher", "notes_iv", "notes_cipher"})
        if not payload:
            raise ValidationError("没有可更新的字段")
        changes = {}
        for field, label, limit in (("title", "平台名称", 200), ("url", "网址", 1000),
                                     ("person", "使用人", 200), ("account", "账号", 300)):
            if field in payload:
                changes[field] = _text(payload.get(field, ""), label, limit)
        if "category" in payload:
            changes["category"] = self._normalize_credential_category(
                payload.get("category"), required=True)
        if "title" in changes and not changes["title"].strip():
            raise ValidationError("平台名称必填")
        if "account" in changes and not changes["account"].strip():
            raise ValidationError("账号必填")
        if "password_cipher" in payload:
            changes["password_iv"] = self._b64_field(payload.get("password_iv"), "密码向量", 12, 12)
            changes["password_cipher"] = self._b64_field(payload.get("password_cipher"), "密码密文", 16, 65536)
        if "notes_cipher" in payload:
            if payload.get("notes_cipher"):
                changes["notes_iv"] = self._b64_field(payload.get("notes_iv"), "备注向量", 12, 12)
                changes["notes_cipher"] = self._b64_field(payload.get("notes_cipher"), "备注密文", 16, 65536)
            else:
                changes["notes_iv"], changes["notes_cipher"] = "", ""
        changes["updated_at"] = _now()
        with self._write() as connection:
            if not connection.execute("SELECT 1 FROM credential_entries WHERE id=?", (entry_id,)).fetchone():
                raise KeyError(entry_id)
            if "category" in changes:
                self._ensure_credential_category_row(connection, changes["category"])
            assignments = ",".join(f"{key}=?" for key in changes)
            connection.execute(f"UPDATE credential_entries SET {assignments} WHERE id=?",
                               (*changes.values(), entry_id))
            row = connection.execute("SELECT * FROM credential_entries WHERE id=?", (entry_id,)).fetchone()
        return self._credential_row(row)

    def delete_credential(self, entry_id: str) -> dict:
        with self._write() as connection:
            row = connection.execute("SELECT id FROM credential_entries WHERE id=?", (entry_id,)).fetchone()
            if row is None:
                raise KeyError(entry_id)
            connection.execute("DELETE FROM credential_entries WHERE id=?", (entry_id,))
        return {"deleted": entry_id}

    def reset_credential_vault(self) -> dict:
        with self._write() as connection:
            connection.execute("DELETE FROM credential_entries")
            connection.execute("DELETE FROM credential_vault")
            connection.execute("DELETE FROM credential_categories")
        return {"configured": False}

    def create_site(self, payload: dict) -> dict:
        with self._write() as connection:
            values = self._validate_site(connection, payload, creating=True)
            name_key = _comparison_key(values.get("name", ""))
            for row in connection.execute("SELECT name FROM sites"):
                if _comparison_key(row["name"] or "") == name_key:
                    raise ConflictError(SITE_IMPORT_DUPLICATE)
            code_key = _comparison_key(values.get("code", ""))
            project_id = values.get("project_id")
            if code_key:
                for row in connection.execute(
                        "SELECT code FROM sites WHERE project_id IS ?", (project_id,)):
                    if _comparison_key(row["code"] or "") == code_key:
                        raise ConflictError(SITE_IMPORT_CODE_DUPLICATE)
            if not values.get("initiation_date", "").strip():
                project_row = connection.execute(
                    "SELECT name FROM projects WHERE id=?", (project_id,)).fetchone()
                project_name = (project_row["name"] or "").strip() if project_row else ""
                if project_name and project_name != "未立项" and values.get("dispatch_date", "").strip():
                    values["initiation_date"] = values["dispatch_date"]
            site = {"id": str(uuid.uuid4()), "name": "", "code": "", "project_id": None,
                    "type": "", "actual_completed_at": "", "notes": "", "issues": [],
                    "problem_status": None, "resource_entry_name": None,
                    "dispatch_date": "", "initiation_date": "", "construction_company": "",
                    "construction_manager": "",
                    "design_change_status": "na", "design_change_date": "",
                    "design_change_note": "", "focus": 0,
                    "source_labels": ["手工新增"], "updated_at": self._touch(connection)}
            site.update(values)
            self._insert_site(connection, site, _blank_nodes("not_started"))
            result = self._site(connection, site["id"])
        return result

    def resolve_project_by_name(self, name: str):
        """Resolve one project by whitespace/case-insensitive exact name.

        Returns the project dict, None when no project matches, and raises
        ConflictError when the same normalized name belongs to several projects
        (silently picking one would mis-attribute imported sites).
        """
        _text(name, "项目名称", 1000)
        key = _comparison_key(name)
        if not key:
            return None
        with self._connect() as connection:
            connection.execute("BEGIN")
            projects = [dict(row) for row in connection.execute(
                "SELECT id,code,name,owner,focus FROM projects ORDER BY rowid")]
        matches = [project for project in projects
                   if _comparison_key(project["name"]) == key]
        if len(matches) > 1:
            raise ConflictError("项目名称重复，无法唯一确定")
        return matches[0] if matches else None

    def import_sites(self, rows: list[dict]) -> dict:
        """Create sites from spreadsheet rows, one independently-failing row at a time.

        Duplicate (name, code) pairs -- against existing sites or earlier rows of
        the same batch -- are skipped, never overwritten. Valid rows use the same
        defaults as POST /api/sites (ten blank nodes, 手工新增 source label).
        """
        if not isinstance(rows, list):
            raise ValidationError("导入数据必须是行数组")
        with self._connect() as connection:
            connection.execute("BEGIN")
            projects = [dict(row) for row in connection.execute(
                "SELECT id,code,name,owner FROM projects ORDER BY rowid")]
            existing_names = {_comparison_key(row["name"] or "")
                              for row in connection.execute("SELECT name FROM sites")}
            existing_codes = {((row["project_id"] or ""), _comparison_key(row["code"] or ""))
                              for row in connection.execute("SELECT project_id,code FROM sites")
                              if (row["code"] or "").strip()}
        projects_by_key = defaultdict(list)
        for project in projects:
            projects_by_key[_comparison_key(project["name"])].append(project)
        skipped, pending, batch_names, batch_codes = [], [], set(), set()
        for number, row in enumerate(rows, 1):
            if not isinstance(row, dict):
                skipped.append({"row": number, "name": "", "reason": "数据行必须是对象"})
                continue
            raw_name = row.get("name")
            display_name = raw_name.strip() if isinstance(raw_name, str) else ""
            try:
                name = _site_import_text(row, "name", required=True)
                code = _site_import_text(row, "code")
                site_type = _site_import_text(row, "type")
                notes = _site_import_text(row, "notes")
                project_name = _site_import_text(row, "project_name")
                dispatch_date = _iso_date(_site_import_text(row, "dispatch_date"), "派单日期")
                initiation_date = _iso_date(_site_import_text(row, "initiation_date"), "立项日期")
                actual_completed_at = _iso_date(
                    _site_import_text(row, "actual_completed_at"), "现场实际完工日期")
                project = None
                if project_name:
                    matches = projects_by_key.get(_comparison_key(project_name), [])
                    if not matches:
                        raise ValidationError(f"项目名称不存在：{project_name}")
                    if len(matches) > 1:
                        raise ConflictError("项目名称重复，无法唯一确定")
                    project = matches[0]
            except (ValidationError, ConflictError) as exc:
                skipped.append({"row": number, "name": display_name, "reason": str(exc)})
                continue
            name_key = _comparison_key(name)
            code_key = _comparison_key(code)
            project_id = project["id"] if project else None
            if name_key in existing_names or name_key in batch_names:
                skipped.append({"row": number, "name": name,
                                "reason": SITE_IMPORT_DUPLICATE})
                continue
            code_pair = ((project_id or ""), code_key)
            if code_key and (code_pair in existing_codes or code_pair in batch_codes):
                skipped.append({"row": number, "name": name,
                                "reason": SITE_IMPORT_CODE_DUPLICATE})
                continue
            batch_names.add(name_key)
            if code_key:
                batch_codes.add(code_pair)
            if not initiation_date and project and (project["name"] or "").strip() != "未立项" and dispatch_date:
                initiation_date = dispatch_date
            pending.append((number, name, code, site_type, notes, project,
                            dispatch_date, initiation_date, actual_completed_at))
        created_ids = []
        if pending:
            with self._write() as connection:
                updated_at = self._touch(connection)
                for (number, name, code, site_type, notes, project,
                     dispatch_date, initiation_date, actual_completed_at) in pending:
                    site = {"id": str(uuid.uuid4()), "name": name, "code": code,
                            "project_id": project["id"] if project else None,
                            "type": site_type, "actual_completed_at": actual_completed_at, "notes": notes,
                            "issues": [], "problem_status": None,
                            "resource_entry_name": None, "dispatch_date": dispatch_date,
                            "initiation_date": initiation_date,
                            "construction_company": "", "construction_manager": "",
                            "design_change_status": "na", "design_change_date": "",
                            "design_change_note": "",
                            "source_labels": ["手工新增"],
                            "updated_at": updated_at}
                    connection.execute("SAVEPOINT site_import_row")
                    try:
                        self._insert_site(connection, site, _blank_nodes("not_started"))
                    except sqlite3.Error:
                        connection.execute("ROLLBACK TO site_import_row")
                        skipped.append({"row": number, "name": name,
                                        "reason": "站点写入本地数据库失败，请重试"})
                    else:
                        created_ids.append(site["id"])
                    finally:
                        connection.execute("RELEASE site_import_row")
                created = [self._site(connection, site_id) for site_id in created_ids]
        else:
            created = []
        skipped.sort(key=lambda item: item["row"])
        return {"created": created, "skipped": skipped, "total": len(rows)}

    @staticmethod
    def _validate_material_usage(payload: dict) -> dict:
        if not isinstance(payload, dict):
            raise ValidationError("用料数据格式无效")
        allowed = {"usage_date", "material_name", "spec", "unit", "quantity", "status", "note"}
        unknown = set(payload) - allowed
        if unknown:
            raise ValidationError("用料字段无效：" + "、".join(sorted(unknown)))
        result = {}
        if "usage_date" in payload:
            result["usage_date"] = _iso_date(payload["usage_date"], "usage_date")
            if result["usage_date"] and date.fromisoformat(result["usage_date"]) > date.today():
                raise ValidationError("使用日期不能晚于今天")
        if "material_name" in payload:
            result["material_name"] = _text(payload["material_name"], "material_name", 200)
            if not result["material_name"].strip():
                raise ValidationError("物料名称必填")
        if "spec" in payload:
            result["spec"] = _text(payload["spec"], "spec", 300)
        if "unit" in payload:
            result["unit"] = _text(payload["unit"], "unit", 40)
            if not result["unit"].strip():
                raise ValidationError("物料单位必填")
        if "quantity" in payload:
            value = str(payload["quantity"]).strip()
            try:
                number = Decimal(value)
            except (InvalidOperation, ValueError):
                raise ValidationError("实际数量必须是数字")
            if number <= 0:
                raise ValidationError("实际数量必须大于0")
            result["quantity"] = value
        if "status" in payload:
            if payload["status"] not in ("draft", "confirmed"):
                raise ValidationError("用料状态无效")
            result["status"] = payload["status"]
        if "note" in payload:
            result["note"] = _text(payload["note"], "note", 1000)
        return result

    def list_site_material_usages(self, site_id: str) -> list:
        with self._connect() as connection:
            self._require_site(connection, site_id)
            return [dict(item) for item in connection.execute(
                "SELECT * FROM site_material_usages WHERE site_id=? ORDER BY usage_date,created_at,id",
                (site_id,))]

    def create_site_material_usage(self, site_id: str, payload: dict) -> dict:
        values = self._validate_material_usage(payload)
        for field in ("usage_date", "material_name", "unit", "quantity"):
            if field not in values:
                raise ValidationError("实际用料缺少必填字段")
        now = _now()
        usage_id = str(uuid.uuid4())
        with self._write() as connection:
            self._require_site(connection, site_id)
            connection.execute("""INSERT INTO site_material_usages
                (id,site_id,usage_date,material_name,spec,unit,quantity,status,source,note,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                (usage_id, site_id, values["usage_date"], values["material_name"],
                 values.get("spec", ""), values["unit"], values["quantity"],
                 values.get("status", "confirmed"), "manual", values.get("note", ""), now, now))
            connection.execute("UPDATE sites SET updated_at=? WHERE id=?", (now, site_id))
            row = connection.execute("SELECT * FROM site_material_usages WHERE id=?", (usage_id,)).fetchone()
        return dict(row)

    def update_site_material_usage(self, usage_id: str, payload: dict) -> dict:
        values = self._validate_material_usage(payload)
        if not values:
            raise ValidationError("没有可更新的用料字段")
        with self._write() as connection:
            row = connection.execute("SELECT * FROM site_material_usages WHERE id=?", (usage_id,)).fetchone()
            if not row:
                raise ValidationError("实际用料记录不存在")
            values["updated_at"] = _now()
            assignments = ", ".join(f"{key}=?" for key in values)
            connection.execute(f"UPDATE site_material_usages SET {assignments} WHERE id=?",
                               (*values.values(), usage_id))
            connection.execute("UPDATE sites SET updated_at=? WHERE id=?",
                               (values["updated_at"], row["site_id"]))
            updated = connection.execute("SELECT * FROM site_material_usages WHERE id=?", (usage_id,)).fetchone()
        return dict(updated)

    def delete_site_material_usage(self, usage_id: str) -> dict:
        with self._write() as connection:
            row = connection.execute("SELECT * FROM site_material_usages WHERE id=?", (usage_id,)).fetchone()
            if not row:
                raise ValidationError("实际用料记录不存在")
            connection.execute("DELETE FROM site_material_usages WHERE id=?", (usage_id,))
            connection.execute("UPDATE sites SET updated_at=? WHERE id=?", (_now(), row["site_id"]))
        return {"deleted": usage_id}

    def update_site(self, site_id: str, patch: dict) -> dict:
        with self._write() as connection:
            self._require_site(connection, site_id)
            before = self._site(connection, site_id)
            values = self._validate_site(connection, patch)
            for key in _SITE_FIELDS & values.keys():
                # Column identifiers only ever come from the hard-coded whitelist.
                connection.execute(f"UPDATE sites SET {key}=? WHERE id=?", (values[key], site_id))
            for node_id, node_patch in values.get("nodes", {}).items():
                for key, value in node_patch.items():
                    if key in ("overdue_reason", "overdue_ignored"):
                        continue
                    connection.execute(f"UPDATE nodes SET {key}=? WHERE site_id=? AND node_id=?",
                                       (value, site_id, node_id))
                if "overdue_reason" in node_patch or "overdue_ignored" in node_patch:
                    existing = connection.execute(
                        "SELECT * FROM node_overdue_meta WHERE site_id=? AND node_id=?",
                        (site_id, node_id)).fetchone()
                    reason = node_patch.get("overdue_reason", existing["reason"] if existing else "")
                    ignored = int(node_patch.get("overdue_ignored", existing["ignored"] if existing else 0))
                    ignored_at = existing["ignored_at"] if existing else ""
                    if "overdue_ignored" in node_patch:
                        ignored_at = _now() if ignored else ""
                    connection.execute("""INSERT INTO node_overdue_meta
                        (site_id,node_id,reason,ignored,ignored_at) VALUES(?,?,?,?,?)
                        ON CONFLICT(site_id,node_id) DO UPDATE SET
                        reason=excluded.reason,ignored=excluded.ignored,ignored_at=excluded.ignored_at""",
                        (site_id, node_id, reason, ignored, ignored_at))
            connection.execute("UPDATE sites SET updated_at=? WHERE id=?",
                               (self._touch(connection), site_id))
            result = self._site(connection, site_id)
            self._record_site_changes(connection, before, result)
        return result

    @staticmethod
    def _record_site_changes(connection, before: dict, after: dict) -> None:
        site_fields = ("name", "code", "project_id", "type", "dispatch_date", "initiation_date",
                       "actual_completed_at", "problem_type", "problem_note",
                       "notes", "design_change_status", "design_change_date",
                       "design_change_note", "version")
        changes = {}
        for key in site_fields:
            if before.get(key) != after.get(key):
                changes[key] = {"before": before.get(key), "after": after.get(key)}
        before_nodes = before.get("nodes") or {}
        after_nodes = after.get("nodes") or {}
        node_changes = {}
        for node_id, node in after_nodes.items():
            old = before_nodes.get(node_id) or {}
            diff = {key: {"before": old.get(key), "after": node.get(key)}
                    for key in ("status", "date", "due_date", "note")
                    if old.get(key) != node.get(key)}
            if diff:
                node_changes[node_id] = diff
        if not changes and not node_changes:
            return
        labels = {"dispatch_date": "派单日期", "initiation_date": "立项日期",
                  "actual_completed_at": "现场实际完工",
                  "project_id": "项目归属", "problem_type": "问题站点", "notes": "备注",
                  "design_change_status": "设计变更状态", "design_change_date": "设计变更日期",
                  "design_change_note": "设计变更备注", "name": "站点名称", "code": "站点编码",
                  "type": "工程类型", "problem_note": "问题说明", "version": "版本"}
        parts = [labels.get(key, key) for key in changes]
        parts += [f"{next((n['label'] for n in NODES if n['id'] == node_id), node_id)}：" + "、".join(diff)
                  for node_id, diff in node_changes.items()]
        summary = "更新站点：" + "；".join(parts[:6]) + ("…" if len(parts) > 6 else "")
        connection.execute(
            "INSERT INTO activity_log(at,action,entity,entity_id,summary,details) VALUES(?,?,?,?,?,?)",
            (_now(), "update", "site", after.get("id", ""), summary,
             json.dumps({"fields": changes, "nodes": node_changes}, ensure_ascii=False)))

    def restore_node_from_activity(self, site_id: str, entry_id: int) -> dict:
        """Restore one node status/date from a previous activity entry.

        Only the single node recorded in that entry is touched; the restore
        itself is written as a new activity entry, so it remains auditable.
        """
        with self._connect() as connection:
            row = connection.execute(
                "SELECT * FROM activity_log WHERE id=? AND entity_id=? AND entity='site'",
                (int(entry_id), site_id)).fetchone()
        if not row:
            raise ValidationError("变更记录不存在")
        try:
            details = json.loads(row["details"] or "{}")
        except (TypeError, ValueError):
            details = {}
        nodes = details.get("nodes") if isinstance(details, dict) else None
        if not isinstance(nodes, dict) or len(nodes) != 1:
            raise ValidationError("该记录只能回退一个节点")
        node_id, diff = next(iter(nodes.items()))
        if not isinstance(diff, dict):
            raise ValidationError("变更记录格式不正确")
        before = {}
        for key in ("status", "date"):
            change = diff.get(key)
            if isinstance(change, dict) and "before" in change:
                before[key] = change.get("before")
        if not before:
            raise ValidationError("该记录没有可回退的节点状态或日期")
        return self.update_site(site_id, {"nodes": {node_id: before}})

    def list_activity(self, limit: int = 50, site_id: str = ""):
        limit = max(1, min(int(limit), 200))
        with self._connect() as connection:
            if site_id:
                rows = connection.execute(
                    "SELECT * FROM activity_log WHERE entity_id=? ORDER BY id DESC LIMIT ?",
                    (site_id, limit)).fetchall()
            else:
                rows = connection.execute(
                    "SELECT * FROM activity_log ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        result = []
        for row in rows:
            item = dict(row)
            try:
                item["details"] = json.loads(item.get("details") or "{}")
            except (TypeError, ValueError):
                item["details"] = {}
            result.append(item)
        return result

    @staticmethod
    def _bulk_site_ids(site_ids):
        """Deduplicate a batch of site ids while preserving caller order."""
        if not isinstance(site_ids, list) or not site_ids:
            raise ValidationError("请选择要批量修改的站点")
        if len(site_ids) > materials.MAX_ITEMS:
            raise ValidationError("一次最多修改10000个站点")
        unique = []
        for site_id in site_ids:
            _text(site_id, "站点ID", 200)
            if site_id not in unique:
                unique.append(site_id)
        return unique

    @staticmethod
    def _validate_bulk_node_statuses(nodes):
        """Validate a bulk node-status map before any row is written.

        The batch contract is deliberately narrow: a non-empty object whose keys
        are real workflow nodes (installation included) and whose values are the
        four legal statuses. It can never touch date/due_date/note.
        """
        if not isinstance(nodes, dict) or not nodes:
            raise ValidationError("批量修改节点状态必须是非空对象")
        statuses = {}
        for node_id, status in nodes.items():
            if not isinstance(node_id, str) or node_id not in NODE_IDS:
                raise ValidationError("批量修改包含未知节点")
            if not isinstance(status, str) or status not in STATUSES:
                raise ValidationError("未知节点状态")
            statuses[node_id] = status
        return statuses

    @staticmethod
    def _validate_bulk_site_updates(connection, updates):
        """Validate every requested batch field before the first write happens.

        Returns (site_column_values, node_statuses). "nodes" is separated because
        it targets the nodes table and shares no column with the site row.
        """
        if not isinstance(updates, dict) or not updates:
            raise ValidationError("请至少提供一个要修改的字段")
        if any(key not in _BULK_SITE_FIELDS | {"nodes"} for key in updates):
            raise ValidationError("批量修改包含未知字段")
        node_statuses = (Store._validate_bulk_node_statuses(updates["nodes"])
                         if "nodes" in updates else {})
        values = {}
        for field, value in updates.items():
            if field == "nodes":
                continue
            if field == "dispatch_date":
                # Strict blank-or-calendar-date, exactly like a single PATCH.
                values[field] = _iso_date(value, "派单日期")
            elif field == "type":
                values[field] = "" if value is None else _text(value, "工程类型", 200)
            elif field == "construction_company":
                values[field] = "" if value is None else _text(value, "施工单位", 200)
            elif field == "project_id":
                if value is not None:
                    _text(value, "项目ID", 200)
                    if not connection.execute("SELECT 1 FROM projects WHERE id=?",
                                              (value,)).fetchone():
                        raise ValidationError("项目不存在")
                values[field] = value
            elif field == "problem_status":
                if not isinstance(value, str) or value not in PROBLEM_STATUSES:
                    raise ValidationError("未知问题站点状态")
                values[field] = value
        return values, node_statuses

    def bulk_update_sites(self, site_ids, updates) -> list:
        """Apply one validated update set to many sites in a single transaction.

        Every id and every update is validated before the first row is written,
        so a rejected batch never changes any site. Returns the deduplicated ids.
        """
        unique = self._bulk_site_ids(site_ids)
        with self._write() as connection:
            placeholders = ",".join("?" for _ in unique)
            found = {row[0] for row in connection.execute(
                f"SELECT id FROM sites WHERE id IN ({placeholders})", unique)}
            if len(found) != len(unique):
                raise ValidationError("站点不存在")
            values, node_statuses = self._validate_bulk_site_updates(connection, updates)
            columns = list(values)
            assignments = ", ".join([f"{key}=?" for key in columns] + ["updated_at=?"])
            updated_at = self._touch(connection)
            for site_id in unique:
                connection.execute(
                    f"UPDATE sites SET {assignments} WHERE id=?",
                    (*(values[key] for key in columns), updated_at, site_id))
                for node_id, status in node_statuses.items():
                    # Status is the only node column this batch may write. A
                    # historical site without that row gets a blank node row
                    # instead of failing the whole batch.
                    cursor = connection.execute(
                        "UPDATE nodes SET status=? WHERE site_id=? AND node_id=?",
                        (status, site_id, node_id))
                    if cursor.rowcount == 0:
                        connection.execute(
                            """INSERT INTO nodes(site_id,node_id,status,date,due_date,note)
                               VALUES(?,?,?,'','','')""",
                            (site_id, node_id, status))
        return unique

    @staticmethod
    def _delete_site_ids(site_ids):
        if not isinstance(site_ids, list) or not site_ids:
            raise ValidationError("请选择要删除的站点")
        if len(site_ids) > materials.MAX_ITEMS:
            raise ValidationError("一次最多删除10000个站点")
        unique = []
        for site_id in site_ids:
            try:
                materials._uuid(site_id, "站点ID")
            except ValidationError:
                raise ValidationError("站点不存在") from None
            if site_id not in unique:
                unique.append(site_id)
        return unique

    @staticmethod
    def _check_delete_sites(connection, site_ids):
        placeholders = ",".join("?" for _ in site_ids)
        found = {row[0] for row in connection.execute(
            f"SELECT id FROM sites WHERE id IN ({placeholders})", site_ids)}
        if len(found) != len(site_ids):
            raise ValidationError("站点不存在")
        # A site referenced by an allocation cannot be removed implicitly: the
        # material document is the authority for that assignment.
        if connection.execute(
                f"SELECT 1 FROM material_allocations WHERE site_id IN ({placeholders}) LIMIT 1",
                site_ids).fetchone():
            raise ConflictError("站点已关联物资分配，请先在物资单据中移除分配后再删除")

    def check_delete_sites(self, site_ids):
        """Validate a site deletion without writing or creating a backup."""
        unique = self._delete_site_ids(site_ids)
        with self._connect() as connection:
            connection.execute("BEGIN")
            self._check_delete_sites(connection, unique)
        return unique

    def delete_sites(self, site_ids):
        """Delete sites and their owned workflow/attachment rows atomically.

        Attachment files are unlinked only after the transaction commits. A
        missing or unremovable file never rolls back the committed data.
        """
        unique = self._delete_site_ids(site_ids)
        storage_names = []
        with self._write() as connection:
            self._check_delete_sites(connection, unique)
            placeholders = ",".join("?" for _ in unique)
            storage_names = [row[0] for row in connection.execute(
                f"SELECT storage_name FROM attachments WHERE site_id IN ({placeholders})",
                unique)]
            # Child rows go first so foreign keys stay satisfied at every step.
            connection.execute(f"DELETE FROM attachments WHERE site_id IN ({placeholders})",
                               unique)
            connection.execute(f"DELETE FROM nodes WHERE site_id IN ({placeholders})", unique)
            connection.execute(f"DELETE FROM source_records WHERE site_id IN ({placeholders})",
                               unique)
            connection.execute(f"DELETE FROM sites WHERE id IN ({placeholders})", unique)
            self._touch(connection)
        for storage_name in storage_names:
            try:
                self._attachment_path(storage_name).unlink(missing_ok=True)
            except (OSError, ValueError):
                # The database deletion is authoritative; a stale file is not
                # a reason to report a failed deletion or to resurrect rows.
                pass
        return {"deleted": unique, "attachments_removed": len(storage_names)}

    @staticmethod
    def _reminder_row(row):
        return {key: row[key] for key in
                ("id", "title", "site_id", "due_date", "note", "status",
                 "created_at", "updated_at")}

    @staticmethod
    def _reminder_rules(connection):
        """Read the four stored settings as typed values for the JSON contract."""
        stored = {row["key"]: row["value"] for row in connection.execute(
            "SELECT key,value FROM reminder_settings")}
        rules = {"installation_hours": 24, "material_days": 30,
                 "installation_enabled": True, "material_enabled": True}
        for key in ("installation_hours", "material_days"):
            try:
                rules[key] = int(stored.get(key, ""))
            except (TypeError, ValueError):
                pass  # A missing/corrupt row falls back to the safe default.
        for key in ("installation_enabled", "material_enabled"):
            if key in stored:
                rules[key] = stored[key] == "1"
        return rules

    @staticmethod
    def _validate_reminder(connection, payload, *, creating=False):
        """Validate one reminder body; partial patches return only supplied keys."""
        Store._validate_keys(payload, set(_REMINDER_FIELDS))
        if creating:
            for field, message in (("title", "提醒标题必填"),
                                   ("due_date", "到期日期必填")):
                if field not in payload:
                    raise ValidationError(message)
        values = {}
        if "title" in payload:
            title = _text(payload["title"], "提醒标题", 200).strip()
            if not title:
                raise ValidationError("提醒标题必填")
            values["title"] = title
        if "site_id" in payload:
            site_id = payload["site_id"]
            if site_id is None or site_id == "":
                values["site_id"] = None
            else:
                _text(site_id, "站点ID", 200)
                # No foreign key on purpose; existence is a write-time rule so a
                # later site deletion can never be blocked by a reminder.
                if not connection.execute("SELECT 1 FROM sites WHERE id=?",
                                          (site_id,)).fetchone():
                    raise ValidationError("所选站点不存在")
                values["site_id"] = site_id
        if "due_date" in payload:
            due_date = _iso_date(payload["due_date"], "到期日期")
            if not due_date:
                raise ValidationError("到期日期必填")
            values["due_date"] = due_date
        if "note" in payload:
            note = payload["note"]
            values["note"] = "" if note is None else _text(note, "提醒备注", 1000)
        if "status" in payload:
            status = payload["status"]
            if not isinstance(status, str) or status not in REMINDER_STATUSES:
                raise ValidationError("提醒状态只能是 open 或 done")
            values["status"] = status
        return values

    def list_reminders(self):
        with self._connect() as connection:
            connection.execute("BEGIN")
            return {
                "reminders": [self._reminder_row(row) for row in connection.execute(
                    "SELECT id,title,site_id,due_date,note,status,created_at,updated_at "
                    "FROM reminders ORDER BY due_date, created_at, id")],
                "rules": self._reminder_rules(connection),
            }

    def create_reminder(self, payload):
        identifier, now = str(uuid.uuid4()), _now()
        with self._write() as connection:
            values = self._validate_reminder(connection, payload, creating=True)
            reminder = {"id": identifier, "site_id": None, "note": "", "status": "open",
                        "created_at": now, "updated_at": now}
            reminder.update(values)
            connection.execute("""INSERT INTO reminders
                (id,title,site_id,due_date,note,status,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?)""", (
                    reminder["id"], reminder["title"], reminder["site_id"],
                    reminder["due_date"], reminder["note"], reminder["status"],
                    reminder["created_at"], reminder["updated_at"]))
            self._touch(connection)
        return reminder

    def update_reminder(self, identifier, payload):
        _text(identifier, "提醒ID", 200)
        with self._write() as connection:
            row = connection.execute("SELECT * FROM reminders WHERE id=?",
                                     (identifier,)).fetchone()
            if row is None:
                raise KeyError(identifier)
            values = self._validate_reminder(connection, payload)
            if not values:
                raise ValidationError("至少提供一个可修改字段")
            merged = {key: values.get(key, row[key]) for key in _REMINDER_FIELDS}
            connection.execute("""UPDATE reminders SET title=?,site_id=?,due_date=?,
                note=?,status=?,updated_at=? WHERE id=?""", (
                    merged["title"], merged["site_id"], merged["due_date"],
                    merged["note"], merged["status"], _now(), identifier))
            self._touch(connection)
            updated = self._reminder_row(connection.execute(
                "SELECT id,title,site_id,due_date,note,status,created_at,updated_at "
                "FROM reminders WHERE id=?", (identifier,)).fetchone())
        return updated

    def delete_reminder(self, identifier):
        _text(identifier, "提醒ID", 200)
        with self._write() as connection:
            if not connection.execute("SELECT 1 FROM reminders WHERE id=?",
                                      (identifier,)).fetchone():
                raise KeyError(identifier)
            connection.execute("DELETE FROM reminders WHERE id=?", (identifier,))
            self._touch(connection)
        return {"deleted": True}

    @staticmethod
    def _reminder_rule_row(row):
        return {"id": row["id"], "name": row["name"], "kind": row["kind"],
                "trigger_node": row["trigger_node"],
                "target_node": row["target_node"], "amount": row["amount"],
                "unit": row["unit"], "enabled": bool(row["enabled"]),
                "created_at": row["created_at"], "updated_at": row["updated_at"]}

    @staticmethod
    def _validate_reminder_rule(rule):
        """Validate a complete rule and return its normalized column values.

        Partial PATCH bodies are merged with the stored row before this runs, so
        a change of unit or kind is checked against the values it will coexist
        with rather than only against the fields the caller supplied.
        """
        name = _text(rule["name"], "规则名称", 100).strip()
        if not name:
            raise ValidationError("规则名称必填")
        kind = rule["kind"]
        if not isinstance(kind, str) or kind not in REMINDER_RULE_KINDS:
            raise ValidationError("规则类型只能是 node 或 material")
        trigger = rule["trigger_node"]
        if not isinstance(trigger, str) or trigger not in REMINDER_RULE_TRIGGER_NODES:
            raise ValidationError("触发节点只能是现有流程节点之一")
        target = rule["target_node"]
        if not isinstance(target, str) or target not in REMINDER_RULE_TARGET_NODES:
            raise ValidationError("目标节点不在允许范围内")
        unit = rule["unit"]
        if not isinstance(unit, str) or unit not in REMINDER_RULE_UNITS:
            raise ValidationError("时间单位只能是 hours 或 days")
        amount = rule["amount"]
        high, label = (720, "小时") if unit == "hours" else (365, "天")
        if isinstance(amount, bool) or not isinstance(amount, int) or not 1 <= amount <= high:
            raise ValidationError(f"期限必须是 1 到 {high} 之间的整数（{label}）")
        enabled = rule["enabled"]
        if not isinstance(enabled, bool):
            raise ValidationError("启用状态必须是 true 或 false")
        if kind == "material":
            if trigger != "materials" or target not in ("material-receive", "installation"):
                raise ValidationError("物资规则只能使用 materials → material-receive 或 materials → installation")
        elif trigger == target:
            raise ValidationError("节点规则的目标节点不能与触发节点相同")
        return {"name": name, "kind": kind, "trigger_node": trigger,
                "target_node": target, "amount": amount, "unit": unit,
                "enabled": 1 if enabled else 0}

    def list_reminder_rules(self):
        with self._connect() as connection:
            connection.execute("BEGIN")
            return {"rules": [self._reminder_rule_row(row) for row in connection.execute(
                "SELECT id,name,kind,trigger_node,target_node,amount,unit,enabled,"
                "created_at,updated_at FROM reminder_rules "
                "ORDER BY created_at, id")]}

    def create_reminder_rule(self, payload):
        Store._validate_keys(payload, set(REMINDER_RULE_FIELDS))
        for field, message in (("name", "规则名称必填"), ("kind", "规则类型必填"),
                               ("trigger_node", "触发节点必填"),
                               ("target_node", "目标节点必填"),
                               ("amount", "期限必填"), ("unit", "时间单位必填")):
            if field not in payload:
                raise ValidationError(message)
        candidate = {key: payload[key] for key in REMINDER_RULE_FIELDS
                     if key in payload}
        candidate["enabled"] = payload.get("enabled", True)
        values = self._validate_reminder_rule(candidate)
        identifier, now = str(uuid.uuid4()), _now()
        with self._write() as connection:
            connection.execute(
                """INSERT INTO reminder_rules
                   (id,name,kind,trigger_node,target_node,amount,unit,enabled,
                    created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)""",
                (identifier, values["name"], values["kind"], values["trigger_node"],
                 values["target_node"], values["amount"], values["unit"],
                 values["enabled"], now, now))
            self._touch(connection)
            stored = connection.execute(
                "SELECT id,name,kind,trigger_node,target_node,amount,unit,enabled,"
                "created_at,updated_at FROM reminder_rules WHERE id=?",
                (identifier,)).fetchone()
        return self._reminder_rule_row(stored)

    def update_reminder_rule(self, identifier, payload):
        _text(identifier, "规则ID", 200)
        with self._write() as connection:
            row = connection.execute("SELECT * FROM reminder_rules WHERE id=?",
                                     (identifier,)).fetchone()
            if row is None:
                raise KeyError(identifier)
            Store._validate_keys(payload, set(REMINDER_RULE_FIELDS))
            if not payload:
                raise ValidationError("至少提供一个可修改字段")
            merged = {key: row[key] for key in REMINDER_RULE_FIELDS}
            merged["enabled"] = bool(row["enabled"])
            merged.update(payload)
            values = self._validate_reminder_rule(merged)
            connection.execute(
                """UPDATE reminder_rules SET name=?,kind=?,trigger_node=?,
                   target_node=?,amount=?,unit=?,enabled=?,updated_at=? WHERE id=?""",
                (values["name"], values["kind"], values["trigger_node"],
                 values["target_node"], values["amount"], values["unit"],
                 values["enabled"], _now(), identifier))
            self._touch(connection)
            updated = connection.execute(
                "SELECT id,name,kind,trigger_node,target_node,amount,unit,enabled,"
                "created_at,updated_at FROM reminder_rules WHERE id=?",
                (identifier,)).fetchone()
        return self._reminder_rule_row(updated)

    def delete_reminder_rule(self, identifier):
        _text(identifier, "规则ID", 200)
        with self._write() as connection:
            if not connection.execute("SELECT 1 FROM reminder_rules WHERE id=?",
                                      (identifier,)).fetchone():
                raise KeyError(identifier)
            connection.execute("DELETE FROM reminder_rules WHERE id=?", (identifier,))
            self._touch(connection)
        return {"deleted": True}

    def update_reminder_rules(self, payload):
        """Persist a partial rule update; the frontend keeps doing the maths."""
        Store._validate_keys(payload, set(_REMINDER_RULE_FIELDS))
        if not payload:
            raise ValidationError("至少提供一个可修改的规则")
        values = {}
        for key, low, high, label in (("installation_hours", 1, 720, "安装提醒小时数"),
                                      ("material_days", 1, 365, "物料提醒天数")):
            if key in payload:
                value = payload[key]
                if (isinstance(value, bool) or not isinstance(value, int)
                        or not low <= value <= high):
                    raise ValidationError(f"{label}必须是 {low} 到 {high} 之间的整数")
                values[key] = str(value)
        for key, label in (("installation_enabled", "安装提醒开关"),
                           ("material_enabled", "物料提醒开关")):
            if key in payload:
                value = payload[key]
                if not isinstance(value, bool):
                    raise ValidationError(f"{label}必须是 true 或 false")
                values[key] = "1" if value else "0"
        with self._write() as connection:
            for key, value in values.items():
                connection.execute("INSERT INTO reminder_settings(key,value) VALUES(?,?) "
                                   "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                                   (key, value))
            self._touch(connection)
            return self._reminder_rules(connection)

    def summary(self) -> dict:
        today = date.today().isoformat()
        with self._connect() as connection:
            connection.execute("BEGIN")
            counts = {key: {status: 0 for status in STATUSES} for key in NODE_IDS}
            for row in connection.execute("SELECT node_id,status,COUNT(*) AS n FROM nodes "
                                          "GROUP BY node_id,status"):
                counts[row["node_id"]][row["status"]] = row["n"]
            for item in counts.values():
                item["pending"] = item["not_started"] + item["in_progress"]
            total = connection.execute("SELECT COUNT(*) FROM sites").fetchone()[0]
            return {
                "total_sites": total,
                "total_projects": connection.execute("SELECT COUNT(*) FROM projects").fetchone()[0],
                "actual_completed": connection.execute("SELECT COUNT(*) FROM sites "
                    "WHERE actual_completed_at<>''").fetchone()[0],
                "nodes": counts,
                "pending": sum(item["pending"] for item in counts.values()),
                "unknown": sum(item["unknown"] for item in counts.values()),
                "overdue": connection.execute("SELECT COUNT(*) FROM nodes WHERE due_date<>'' "
                    "AND due_date<? AND status IN ('not_started','in_progress')", (today,)).fetchone()[0],
                "issues": connection.execute("SELECT COUNT(*) FROM sites WHERE issues<>'[]'").fetchone()[0],
                "design_pending": connection.execute(
                    "SELECT COUNT(*) FROM sites WHERE COALESCE(design_change_status,'') NOT IN ('','na','done')"
                ).fetchone()[0],
                "material_documents": connection.execute("SELECT COUNT(*) FROM material_documents").fetchone()[0],
                "basis": BASIS, "server_date": today,
            }

    def _attachment_path(self, storage_name):
        # Refuse corrupt metadata and symlink escapes, not merely upload names.
        if not re.fullmatch(r"[0-9a-f]{32}\.blob", storage_name):
            raise ValidationError("附件存储路径无效")
        target = self._attachments_dir / storage_name
        if (self._attachments_dir.is_symlink() or target.is_symlink() or
                self._attachments_dir.resolve() != self._attachments_dir):
            raise ValidationError("附件路径不能是符号链接或目录联接")
        if target.resolve().parent != self._attachments_dir.resolve():
            raise ValidationError("附件路径越界")
        return target

    def add_attachment(self, site_id: str, node_id: str, filename: str, content: bytes) -> dict:
        if not isinstance(node_id, str) or node_id not in NODE_IDS:
            raise ValidationError("未知节点")
        _text(filename, "文件名", 255)
        if (not filename.strip() or filename in (".", "..") or
                any(char in filename for char in '/\\:') or
                any(ord(char) < 32 or ord(char) == 127 for char in filename)):
            raise ValidationError("附件文件名不安全")
        if not isinstance(content, bytes) or len(content) > MAX_ATTACHMENT_BYTES:
            raise ValidationError("附件必须是字节内容且不超过 10MiB")
        identifier = uuid.uuid4()
        storage_name = identifier.hex + ".blob"
        target = self._attachment_path(storage_name)
        attachment = {"id": str(identifier), "site_id": site_id, "node_id": node_id,
                      "filename": filename, "size": len(content), "created_at": _now()}
        created = False
        try:
            with self._write() as connection:
                self._require_site(connection, site_id)
                with target.open("xb") as stream:
                    created = True
                    stream.write(content)
                    stream.flush()
                    os.fsync(stream.fileno())
                connection.execute("""INSERT INTO attachments
                    (id,site_id,node_id,filename,size,created_at,storage_name) VALUES(?,?,?,?,?,?,?)""",
                    (attachment["id"], site_id, node_id, filename, len(content),
                     attachment["created_at"], storage_name))
                connection.execute("UPDATE sites SET updated_at=? WHERE id=?",
                                   (self._touch(connection), site_id))
        except BaseException:
            if created:
                target.unlink(missing_ok=True)
            raise
        return attachment

    def get_attachment(self, attachment_id: str) -> dict:
        _text(attachment_id, "附件ID", 200)
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM attachments WHERE id=?", (attachment_id,)).fetchone()
            if row is None:
                raise KeyError(attachment_id)
            result = self._attachment_dict(row)
            result["path"] = self._attachment_path(row["storage_name"])
            if not result["path"].is_file():
                raise KeyError(attachment_id)
            return result


    # ------------------------------------------------------------------
    # Memos (personal notes; deliberately outside workflow/reminder stats)
    # ------------------------------------------------------------------
    MEMO_STATUSES = ("pending", "done", "archived")
    MAX_MEMO_ASSET_BYTES = 10 * 1024 * 1024
    MAX_MEMO_BLOCKS = 100
    MAX_MEMO_ROWS = 2000

    @staticmethod
    def _memo_clean_text(value, field, limit, required=False):
        if value is None:
            value = ""
        if not isinstance(value, str):
            raise ValidationError(f"{field}格式不正确")
        value = value.strip() if required else value
        if required and not value:
            raise ValidationError(f"请填写{field}")
        if len(value) > limit:
            raise ValidationError(f"{field}不能超过 {limit} 个字符")
        return value

    @staticmethod
    def _memo_iso(value, field, default=""):
        value = (value or "").strip() if isinstance(value, str) else ""
        if not value:
            return default
        try:
            date.fromisoformat(value)
        except ValueError as exc:
            raise ValidationError(f"{field}格式应为 YYYY-MM-DD") from exc
        return value

    @staticmethod
    def _memo_tags(value):
        if isinstance(value, list):
            parts = value
        else:
            parts = re.split(r"[,，、]", value or "")
        seen = []
        for part in parts:
            text = str(part).strip()
            if text and text not in seen:
                seen.append(text[:30])
        return ",".join(seen[:20])

    def _memo_blocks(self, value, memo_id=""):
        if not isinstance(value, list):
            raise ValidationError("正文内容格式不正确")
        if len(value) > self.MAX_MEMO_BLOCKS:
            raise ValidationError(f"正文内容块不能超过 {self.MAX_MEMO_BLOCKS} 个")
        normalized = []
        for index, block in enumerate(value, 1):
            if not isinstance(block, dict):
                raise ValidationError(f"第 {index} 个内容块格式不正确")
            kind = block.get("type")
            item = {"id": str(block.get("id") or uuid.uuid4())}
            if kind == "text":
                item["type"] = "text"
                item["text"] = self._memo_clean_text(block.get("text", ""), "文字内容", 20000)
            elif kind == "image":
                asset_id = str(block.get("asset_id") or "")
                if not asset_id:
                    raise ValidationError("图片块缺少图片")
                if memo_id:
                    with self._connect() as connection:
                        found = connection.execute(
                            "SELECT 1 FROM memo_assets WHERE id=? AND memo_id=?",
                            (asset_id, memo_id)).fetchone()
                    if not found:
                        raise ValidationError("图片不属于当前备忘")
                item["type"] = "image"
                item["asset_id"] = asset_id
                item["caption"] = self._memo_clean_text(block.get("caption", ""), "图片说明", 300)
            elif kind == "table":
                columns = block.get("columns")
                rows = block.get("rows")
                if not isinstance(columns, list) or not 1 <= len(columns) <= 30:
                    raise ValidationError("表格列数应为 1 到 30 列")
                clean_columns = [self._memo_clean_text(col, "列名", 80, True) for col in columns]
                if not isinstance(rows, list) or len(rows) > self.MAX_MEMO_ROWS:
                    raise ValidationError(f"表格行数不能超过 {self.MAX_MEMO_ROWS} 行")
                clean_rows = []
                width = len(clean_columns)
                for row in rows:
                    if not isinstance(row, list):
                        raise ValidationError("表格行格式不正确")
                    cells = [self._memo_clean_text(cell, "单元格", 2000) for cell in row[:width]]
                    cells += [""] * (width - len(cells))
                    clean_rows.append(cells)
                item["type"] = "table"
                item["columns"] = clean_columns
                item["rows"] = clean_rows
            else:
                raise ValidationError("正文只支持文字、图片、表格")
            normalized.append(item)
        raw = json.dumps(normalized, ensure_ascii=False)
        if len(raw.encode("utf-8")) > 2 * 1024 * 1024:
            raise ValidationError("备忘正文过大，请拆分为多条备忘")
        return normalized

    @staticmethod
    def _memo_preview(blocks):
        for block in blocks or []:
            if block.get("type") == "text" and block.get("text", "").strip():
                return re.sub(r"\s+", " ", block["text"]).strip()[:120]
            if block.get("type") == "image" and block.get("caption", "").strip():
                return "图片：" + block["caption"].strip()[:110]
            if block.get("type") == "table" and block.get("rows"):
                cells = [cell for row in block["rows"][:3] for cell in row if cell]
                if cells:
                    return "表格：" + " / ".join(cells)[:110]
        return "空备忘"

    def _memo_payload(self, data, existing=None):
        if not isinstance(data, dict):
            raise ValidationError("备忘数据格式不正确")
        title = self._memo_clean_text(data.get("title", existing and existing.get("title", "") or ""),
                                      "标题", 120)
        if not title:
            title = "未命名备忘"
        memo_date = self._memo_iso(
            data.get("memo_date", existing and existing.get("memo_date", "") or date.today().isoformat()),
            "备忘日期", date.today().isoformat())
        review_date = self._memo_iso(
            data.get("review_date", existing and existing.get("review_date", "") or ""),
            "回顾日期")
        status = data.get("status", existing and existing.get("status", "") or "pending")
        if status not in self.MEMO_STATUSES:
            raise ValidationError("备忘状态不正确")
        tags = self._memo_tags(data.get("tags", existing and existing.get("tags", "") or ""))

        site_id = str(data.get("site_id", existing and existing.get("site_id", "") or "") or "").strip()
        project_id = str(data.get("project_id", existing and existing.get("project_id", "") or "") or "").strip()
        with self._connect() as connection:
            if site_id:
                site = connection.execute(
                    "SELECT project_id FROM sites WHERE id=?", (site_id,)).fetchone()
                if not site:
                    raise ValidationError("关联站点不存在")
                # A site always wins and brings its project to avoid inconsistency.
                project_id = site["project_id"] or ""
            elif project_id:
                if not connection.execute("SELECT 1 FROM projects WHERE id=?", (project_id,)).fetchone():
                    raise ValidationError("关联项目不存在")

        blocks_value = data.get("blocks", existing and existing.get("blocks", []) or [])
        memo_id = existing.get("id", "") if existing else ""
        blocks = self._memo_blocks(blocks_value, memo_id)
        return {
            "title": title, "tags": tags, "memo_date": memo_date,
            "review_date": review_date, "project_id": project_id,
            "site_id": site_id, "status": status, "blocks": blocks,
        }

    def _memo_row(self, row, connection=None):
        item = dict(row)
        try:
            blocks = json.loads(item.get("blocks") or "[]")
        except (TypeError, ValueError):
            blocks = []
        item["blocks"] = blocks
        item["preview"] = self._memo_preview(blocks)
        item["deleted"] = bool(item.get("deleted_at"))
        if connection is not None:
            item["assets"] = [dict(asset) for asset in connection.execute(
                "SELECT id,filename,mime,size,caption,created_at FROM memo_assets WHERE memo_id=? ORDER BY created_at,id",
                (item["id"],))]
        return item

    def list_memos(self, status="all", q="", trash=False):
        if status not in (*self.MEMO_STATUSES, "all", ""):
            raise ValidationError("备忘筛选状态不正确")
        clauses = ["m.deleted_at " + ("<> ''" if trash else "= ''")]
        params = []
        if status and status != "all":
            clauses.append("m.status=?")
            params.append(status)
        if q:
            needle = "%" + q.strip() + "%"
            clauses.append("(m.title LIKE ? OR m.tags LIKE ? OR m.blocks LIKE ? "
                           "OR EXISTS(SELECT 1 FROM memo_assets a WHERE a.memo_id=m.id AND a.caption LIKE ?))")
            params.extend([needle] * 4)
        sql = ("SELECT m.*, p.name AS project_name, s.name AS site_name "
               "FROM memos m LEFT JOIN projects p ON p.id=m.project_id "
               "LEFT JOIN sites s ON s.id=m.site_id WHERE " + " AND ".join(clauses) +
               " ORDER BY CASE WHEN m.review_date<>'' THEN 0 ELSE 1 END, "
               "m.review_date, m.memo_date DESC, m.updated_at DESC")
        with self._connect() as connection:
            rows = connection.execute(sql, params).fetchall()
            return [self._memo_row(row) for row in rows]

    def get_memo(self, memo_id):
        with self._connect() as connection:
            row = connection.execute(
                "SELECT m.*, p.name AS project_name, s.name AS site_name "
                "FROM memos m LEFT JOIN projects p ON p.id=m.project_id "
                "LEFT JOIN sites s ON s.id=m.site_id WHERE m.id=?", (memo_id,)).fetchone()
            if not row:
                raise KeyError(memo_id)
            item = self._memo_row(row, connection)
            item["versions"] = [dict(version) for version in connection.execute(
                "SELECT id,version_no,created_at FROM memo_versions WHERE memo_id=? "
                "ORDER BY version_no DESC, created_at DESC LIMIT 30", (memo_id,))]
            return item

    def create_memo(self, data):
        payload = self._memo_payload(data)
        memo_id = str(uuid.uuid4())
        now = _now()
        with self._connect() as connection:
            connection.execute(
                "INSERT INTO memos (id,title,blocks,tags,memo_date,review_date,project_id,site_id,status,deleted_at,created_at,updated_at,version) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1)",
                (memo_id, payload["title"], json.dumps(payload["blocks"], ensure_ascii=False),
                 payload["tags"], payload["memo_date"], payload["review_date"],
                 payload["project_id"] or None, payload["site_id"] or None,
                 payload["status"], "", now, now))
            connection.commit()
        return self.get_memo(memo_id)

    def update_memo(self, memo_id, data):
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM memos WHERE id=?", (memo_id,)).fetchone()
            if not row:
                raise KeyError(memo_id)
            existing = self._memo_row(row)
        payload = self._memo_payload(data, existing)
        old_snapshot = {key: existing[key] for key in (
            "title", "tags", "memo_date", "review_date", "project_id", "site_id", "status", "blocks")}
        new_snapshot = payload
        if old_snapshot == new_snapshot:
            return self.get_memo(memo_id)
        now = _now()
        with self._connect() as connection:
            connection.execute(
                "INSERT INTO memo_versions (id,memo_id,version_no,snapshot,created_at) VALUES (?,?,?,?,?)",
                (str(uuid.uuid4()), memo_id, int(row["version"]),
                 json.dumps(old_snapshot, ensure_ascii=False), now))
            connection.execute(
                "UPDATE memos SET title=?,blocks=?,tags=?,memo_date=?,review_date=?,project_id=?,site_id=?,status=?,updated_at=?,version=? WHERE id=?",
                (payload["title"], json.dumps(payload["blocks"], ensure_ascii=False),
                 payload["tags"], payload["memo_date"], payload["review_date"],
                 payload["project_id"] or None, payload["site_id"] or None,
                 payload["status"], now, int(row["version"]) + 1, memo_id))
            connection.execute(
                "DELETE FROM memo_versions WHERE memo_id=? AND id NOT IN ("
                "SELECT id FROM memo_versions WHERE memo_id=? ORDER BY version_no DESC, created_at DESC LIMIT 30)",
                (memo_id, memo_id))
            connection.commit()
        return self.get_memo(memo_id)

    def delete_memo(self, memo_id, permanent=False):
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM memos WHERE id=?", (memo_id,)).fetchone()
            if not row:
                raise KeyError(memo_id)
            if not permanent:
                connection.execute("UPDATE memos SET deleted_at=? WHERE id=?", (_now(), memo_id))
                connection.commit()
                return {"deleted": True, "permanent": False, "id": memo_id}
            assets = connection.execute(
                "SELECT storage_name FROM memo_assets WHERE memo_id=?", (memo_id,)).fetchall()
            connection.execute("DELETE FROM memo_versions WHERE memo_id=?", (memo_id,))
            connection.execute("DELETE FROM memo_assets WHERE memo_id=?", (memo_id,))
            connection.execute("DELETE FROM memos WHERE id=?", (memo_id,))
            connection.commit()
        for asset in assets:
            target = self._memo_asset_path(asset["storage_name"])
            try:
                if target.is_file():
                    target.unlink()
            except OSError:
                pass
        return {"deleted": True, "permanent": True, "id": memo_id}

    def restore_memo(self, memo_id):
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM memos WHERE id=?", (memo_id,)).fetchone()
            if not row:
                raise KeyError(memo_id)
            connection.execute("UPDATE memos SET deleted_at='' WHERE id=?", (memo_id,))
            connection.commit()
        return self.get_memo(memo_id)

    def get_memo_version(self, memo_id, version_id):
        with self._connect() as connection:
            row = connection.execute(
                "SELECT id,memo_id,version_no,snapshot,created_at FROM memo_versions "
                "WHERE id=? AND memo_id=?", (version_id, memo_id)).fetchone()
        if not row:
            raise KeyError(version_id)
        item = dict(row)
        try:
            item["snapshot"] = json.loads(item.get("snapshot") or "{}")
        except (TypeError, ValueError):
            item["snapshot"] = {}
        return item

    def restore_memo_version(self, memo_id, version_id):
        with self._connect() as connection:
            version = connection.execute(
                "SELECT snapshot FROM memo_versions WHERE id=? AND memo_id=?",
                (version_id, memo_id)).fetchone()
            if not version:
                raise KeyError(version_id)
        try:
            snapshot = json.loads(version["snapshot"])
        except (TypeError, ValueError) as exc:
            raise ValidationError("历史版本内容无法读取") from exc
        return self.update_memo(memo_id, snapshot)

    def add_memo_asset(self, memo_id, filename, content):
        with self._connect() as connection:
            memo = connection.execute("SELECT 1 FROM memos WHERE id=?", (memo_id,)).fetchone()
            if not memo:
                raise KeyError(memo_id)
        if not filename or not isinstance(filename, str):
            raise ValidationError("请选择图片文件")
        if not content or len(content) > self.MAX_MEMO_ASSET_BYTES:
            raise ValidationError("图片不能为空，且不能超过10MB")
        if content.startswith(b"\x89PNG\r\n\x1a\n"):
            mime, ext = "image/png", ".png"
        elif content.startswith(b"\xff\xd8\xff"):
            mime, ext = "image/jpeg", ".jpg"
        elif content.startswith(b"GIF87a") or content.startswith(b"GIF89a"):
            mime, ext = "image/gif", ".gif"
        elif content[:4] == b"RIFF" and content[8:12] == b"WEBP":
            mime, ext = "image/webp", ".webp"
        else:
            raise ValidationError("只支持 PNG、JPG、GIF、WebP 图片")
        storage_name = uuid.uuid4().hex + ext
        target = self._memo_assets_dir / storage_name
        target.write_bytes(content)
        asset_id = str(uuid.uuid4())
        now = _now()
        with self._connect() as connection:
            connection.execute(
                "INSERT INTO memo_assets (id,memo_id,filename,storage_name,mime,size,caption,created_at) VALUES (?,?,?,?,?,?,?,?)",
                (asset_id, memo_id, filename[:200], storage_name, mime, len(content), "", now))
            connection.commit()
        return {"id": asset_id, "memo_id": memo_id, "filename": filename[:200],
                "mime": mime, "size": len(content), "caption": "", "created_at": now,
                "url": f"/api/memo-assets/{asset_id}"}

    def _memo_asset_path(self, storage_name):
        target = self._memo_assets_dir / storage_name
        if target.is_symlink() or target.resolve().parent != self._memo_assets_dir.resolve():
            raise ValidationError("图片路径不合法")
        return target

    def get_memo_asset(self, asset_id):
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM memo_assets WHERE id=?", (asset_id,)).fetchone()
        if not row:
            raise KeyError(asset_id)
        item = dict(row)
        item["path"] = self._memo_asset_path(row["storage_name"])
        if not item["path"].is_file():
            raise KeyError(asset_id)
        return item

    def import_backup_zip(self, archive: Path, filename: str = "") -> dict:
        """Import one complete backup ZIP, verify it, then restore it with a safety copy."""
        archive = Path(archive)
        if archive.is_symlink() or not archive.is_file():
            raise ValidationError("备份 ZIP 不存在")
        try:
            archive_size = archive.stat().st_size
        except OSError as exc:
            raise ValidationError("备份 ZIP 无法读取") from exc
        if archive_size <= 0 or archive_size > MAX_BACKUP_ZIP_BYTES:
            raise ValidationError("备份 ZIP 不能为空，且不能超过 512MB")
        backup_root = self._backup_root()
        backup_root.mkdir(exist_ok=True)
        backup_name = datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex
        staging = backup_root / (".import-" + backup_name)
        destination = backup_root / backup_name
        staging.mkdir()
        try:
            with zipfile.ZipFile(str(archive)) as bundle:
                entries = []
                total_size = 0
                for info in bundle.infolist():
                    if info.is_dir():
                        continue
                    if info.flag_bits & 0x1:
                        raise ValidationError("不支持加密的备份 ZIP")
                    raw = info.filename.replace("\\", "/")
                    if ("\x00" in raw or raw.startswith("/")
                            or re.match(r"^[A-Za-z]:", raw)):
                        raise ValidationError("备份 ZIP 包含不安全的路径")
                    parts = [part for part in raw.split("/") if part not in ("", ".")]
                    if not parts or any(part == ".." for part in parts):
                        raise ValidationError("备份 ZIP 包含不安全的路径")
                    if parts[0] == "__MACOSX" or parts[-1] in (".DS_Store", "Thumbs.db"):
                        continue
                    total_size += max(0, int(info.file_size))
                    if total_size > MAX_BACKUP_UNCOMPRESSED_BYTES:
                        raise ValidationError("备份 ZIP 解压后过大，不能超过 2GB")
                    entries.append((info, tuple(parts)))
                if not entries:
                    raise ValidationError("备份 ZIP 是空的")
                databases = [entry for entry in entries if entry[1][-1] == "flow.sqlite3"]
                if len(databases) != 1:
                    raise ValidationError("备份 ZIP 必须包含且只包含一个 flow.sqlite3")
                database_parts = databases[0][1]
                root_parts = database_parts[:-1]
                extracted = set()
                for info, parts in entries:
                    if parts[:len(root_parts)] != root_parts:
                        raise ValidationError("备份 ZIP 的文件目录结构不完整")
                    relative = parts[len(root_parts):]
                    if relative == ("flow.sqlite3",):
                        pass
                    elif (len(relative) == 2 and relative[0] in ("attachments", "memo-assets")
                          and relative[1] not in (".", "..")):
                        pass
                    else:
                        raise ValidationError("备份 ZIP 包含不支持的目录或文件")
                    if relative in extracted:
                        raise ValidationError("备份 ZIP 包含重复文件")
                    extracted.add(relative)
                    target = staging.joinpath(*relative)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with bundle.open(info) as source, target.open("wb") as output:
                        shutil.copyfileobj(source, output, 1024 * 1024)
            database = staging / "flow.sqlite3"
            if database.is_symlink() or not database.is_file():
                raise ValidationError("备份数据库不存在")
            try:
                check = sqlite3.connect(f"file:{database.as_posix()}?mode=ro", uri=True)
                try:
                    integrity = check.execute("PRAGMA integrity_check").fetchone()
                    if not integrity or integrity[0] != "ok":
                        raise ValidationError("备份数据库完整性校验失败")
                    row = check.execute(
                        "SELECT value FROM meta WHERE key='schema_version'").fetchone()
                    if row is None or str(row[0]) != "5":
                        raise ValidationError("只支持恢复 schema 5 的备份")
                finally:
                    check.close()
            except sqlite3.Error as exc:
                raise ValidationError("备份数据库无法读取") from exc
            staging.rename(destination)
        except zipfile.BadZipFile as exc:
            raise ValidationError("备份 ZIP 无法读取") from exc
        except BaseException:
            if staging.parent == backup_root and staging.is_dir():
                shutil.rmtree(staging)
            raise
        try:
            restored = self.restore_backup(backup_name)
        except BaseException:
            if destination.parent == backup_root and destination.is_dir():
                shutil.rmtree(destination)
            raise
        return {
            "source_filename": Path(filename).name if filename else archive.name,
            "backup": backup_name,
            "restore": restored,
        }

    # ---- Local AI access -------------------------------------------------
    @staticmethod
    def _ai_client_row(row) -> dict:
        return {
            "id": row["id"], "name": row["name"],
            "token_hint": row["token_hint"],
            "permissions": [item for item in str(row["permissions"] or "").split(",") if item],
            "created_at": row["created_at"], "last_used_at": row["last_used_at"],
            "revoked_at": row["revoked_at"],
        }

    def list_ai_clients(self) -> list:
        with self._connect() as connection:
            rows = connection.execute("SELECT * FROM ai_clients ORDER BY created_at DESC").fetchall()
            return [self._ai_client_row(row) for row in rows]

    def create_ai_client(self, payload: dict) -> dict:
        name = str((payload or {}).get("name") or "").strip()
        if not name:
            raise ValidationError("请填写 AI 客户端名称。")
        if len(name) > 80:
            raise ValidationError("AI 客户端名称不能超过 80 个字符。")
        permissions = str((payload or {}).get("permissions") or "read,write")
        allowed = [item for item in permissions.split(",") if item in ("read", "write")]
        if not allowed:
            raise ValidationError("AI 客户端至少需要 read 权限。")
        token = "ai_" + secrets.token_urlsafe(32)
        digest = hashlib.sha256(token.encode("utf-8")).hexdigest()
        now = _now()
        with self._write() as connection:
            connection.execute(
                "INSERT INTO ai_clients(id,name,token_hash,token_hint,permissions,created_at) VALUES(?,?,?,?,?,?)",
                (str(uuid.uuid4()), name, digest, token[:10] + "…" + token[-4:], ",".join(allowed), now))
        client = {"id": str(uuid.uuid4()), "token": token}
        with self._connect() as connection:
            row = connection.execute("SELECT * FROM ai_clients WHERE token_hash=?", (digest,)).fetchone()
            client = self._ai_client_row(row)
        return {"token": token, "client": client}

    def revoke_ai_client(self, client_id: str) -> dict:
        with self._write() as connection:
            row = connection.execute("SELECT * FROM ai_clients WHERE id=?", (client_id,)).fetchone()
            if not row:
                raise KeyError(client_id)
            connection.execute("UPDATE ai_clients SET revoked_at=? WHERE id=?", (_now(), client_id))
        return {"revoked": True, "id": client_id}

    def authenticate_ai_token(self, token: str):
        token = str(token or "").strip()
        if not token.startswith("ai_"):
            return None
        digest = hashlib.sha256(token.encode("utf-8")).hexdigest()
        with self._write() as connection:
            row = connection.execute(
                "SELECT * FROM ai_clients WHERE token_hash=? AND revoked_at=''", (digest,)).fetchone()
            if not row:
                return None
            connection.execute("UPDATE ai_clients SET last_used_at=? WHERE id=?", (_now(), row["id"]))
            return self._ai_client_row(row)

    def log_ai_call(self, client: dict, method: str, path: str, action: str,
                    status: int, entity: str = "", entity_id: str = "",
                    before=None, after=None, ip: str = "", user_agent: str = "") -> None:
        def dump(value):
            if value is None:
                return ""
            return json.dumps(value, ensure_ascii=False, separators=(",", ":"))[:200000]
        with self._write() as connection:
            connection.execute(
                """INSERT INTO ai_audit(at,client_id,client_name,method,path,action,entity,
                   entity_id,before_json,after_json,status,ip,user_agent)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (_now(), client.get("id", ""), client.get("name", ""), method, path,
                 action, entity, entity_id, dump(before), dump(after), int(status), ip, user_agent[:300]))
            connection.execute(
                "DELETE FROM ai_audit WHERE id NOT IN (SELECT id FROM ai_audit ORDER BY id DESC LIMIT 5000)")

    def list_ai_audit(self, limit: int = 50) -> list:
        limit = max(1, min(int(limit), 200))
        with self._connect() as connection:
            rows = connection.execute("SELECT * FROM ai_audit ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
            out = []
            for row in rows:
                item = dict(row)
                for key in ("before_json", "after_json"):
                    raw = item.pop(key, "")
                    item[key.replace("_json", "")] = json.loads(raw) if raw else None
                out.append(item)
            return out

    @staticmethod
    def _ai_site_payload(site: dict, project_name: str = "") -> dict:
        out = {key: site.get(key) for key in (
            "id", "name", "code", "project_id", "type", "dispatch_date",
            "actual_completed_at", "problem_status", "problem_note", "notes",
            "design_change_status", "design_change_date", "design_change_note",
            "focus", "created_at", "updated_at", "version")}
        out["project_name"] = project_name
        out["nodes"] = {node_id: {key: item.get(key) for key in ("status", "date", "due_date", "note")}
                        for node_id, item in (site.get("nodes") or {}).items()}
        out["material_usages"] = [{key: item.get(key) for key in (
            "id", "usage_date", "material_name", "spec", "unit", "quantity", "status", "note")}
            for item in (site.get("material_usages") or [])]
        out["source_record_count"] = len(site.get("source_records") or [])
        out["attachment_count"] = len(site.get("attachments") or [])
        return out

    def ai_list_sites(self, q: str = "", project_id: str = "", limit: int = 50, offset: int = 0) -> dict:
        limit = max(1, min(int(limit), 200))
        offset = max(0, int(offset))
        clauses = []
        params = []
        if q.strip():
            like = "%" + q.strip() + "%"
            clauses.append("(s.name LIKE ? OR s.code LIKE ? OR s.notes LIKE ?)")
            params.extend([like, like, like])
        if project_id.strip():
            clauses.append("s.project_id=?")
            params.append(project_id.strip())
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        with self._connect() as connection:
            total = connection.execute(f"SELECT COUNT(*) FROM sites s{where}", params).fetchone()[0]
            rows = connection.execute(
                f"SELECT s.id, COALESCE(p.name,'未归属') project_name FROM sites s "
                f"LEFT JOIN projects p ON p.id=s.project_id{where} "
                f"ORDER BY s.updated_at DESC, s.name COLLATE NOCASE LIMIT ? OFFSET ?", (*params, limit, offset)).fetchall()
            sites = [self._ai_site_payload(self._site(connection, row["id"]), row["project_name"]) for row in rows]
        return {"sites": sites, "total": total, "limit": limit, "offset": offset}

    def ai_get_site(self, site_id: str) -> dict:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT COALESCE(p.name,'未归属') project_name FROM sites s "
                "LEFT JOIN projects p ON p.id=s.project_id WHERE s.id=?", (site_id,)).fetchone()
            if not row:
                raise KeyError(site_id)
            return self._ai_site_payload(self._site(connection, site_id), row["project_name"])

    def ai_overview(self) -> dict:
        with self._connect() as connection:
            site_rows = connection.execute(
                "SELECT s.id,s.project_id,COALESCE(p.name,'未归属') project_name FROM sites s "
                "LEFT JOIN projects p ON p.id=s.project_id").fetchall()
            node_rows = connection.execute("SELECT site_id,node_id,status FROM nodes").fetchall()
            node_status = {}
            for row in node_rows:
                node_status.setdefault(row["site_id"], {})[row["node_id"]] = row["status"]
        projects = {}
        total = effective = unassigned = 0
        for site in site_rows:
            total += 1
            pid = site["project_id"]
            if not pid:
                unassigned += 1
            name = site["project_name"]
            if name.strip() != "未立项":
                effective += 1
            entry = projects.setdefault(pid or "", {"project_id": pid or "", "project_name": name,
                                                     "sites": 0, "is_placeholder": name.strip() == "未立项",
                                                     "gaps": {node["id"]: 0 for node in NODES}})
            entry["sites"] += 1
            statuses = node_status.get(site["id"], {})
            for node in NODES:
                if statuses.get(node["id"]) != "done":
                    entry["gaps"][node["id"]] += 1
        return {"generated_at": _now(), "total_sites": total, "effective_sites": effective,
                "unassigned_sites": unassigned,
                "projects": sorted(projects.values(), key=lambda item: (-item["sites"], item["project_name"]))}

    def ai_catalog(self) -> dict:
        with self._connect() as connection:
            projects = [dict(row) for row in connection.execute(
                "SELECT id,name,code,owner,focus FROM projects ORDER BY name COLLATE NOCASE")]
        with self._connect() as connection:
            schema_version = int(self._meta(connection, "schema_version") or 0)
        return {"schema_version": schema_version, "nodes": [dict(node) for node in NODES],
                "projects": projects,
                "site_fields": sorted(_SITE_FIELDS),
                "limits": {"sites_limit": 200, "memos_limit": 200, "audit_limit": 200},
                "credentials_excluded": True, "delete_excluded": True}

    def backup(self) -> dict:
        backup_root = self.data_dir / "backups"
        if backup_root.is_symlink() or backup_root.resolve() != backup_root:
            raise ValidationError("备份目录不能是符号链接或目录联接")
        backup_root.mkdir(exist_ok=True)
        backup_name = datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex
        staging = backup_root / (".partial-" + backup_name)
        destination = backup_root / backup_name
        created_at = _now()
        with self._lock:
            staging.mkdir()
            try:
                with self._connect() as source:
                    # A pinned read snapshot makes database and attachment list agree
                    # even with another Store instance writing concurrently.
                    source.execute("BEGIN")
                    rows = source.execute("SELECT storage_name FROM attachments").fetchall()
                    memo_rows = source.execute("SELECT storage_name FROM memo_assets").fetchall()
                    target_connection = sqlite3.connect(str(staging / "flow.sqlite3"))
                    try:
                        target_connection.execute("PRAGMA synchronous=FULL")
                        source.backup(target_connection)
                    finally:
                        target_connection.close()
                    if rows:
                        (staging / "attachments").mkdir()
                        for row in rows:
                            path = self._attachment_path(row["storage_name"])
                            shutil.copy2(path, staging / "attachments" / path.name)
                    if memo_rows:
                        (staging / "memo-assets").mkdir()
                        for row in memo_rows:
                            path = self._memo_asset_path(row["storage_name"])
                            shutil.copy2(path, staging / "memo-assets" / path.name)
                staging.rename(destination)
            except BaseException:
                # staging is a generated, verified direct child of backup_root.
                if staging.parent == backup_root and staging.is_dir():
                    shutil.rmtree(staging)
                raise
        with self._connect() as connection:
            retention = str(self._meta(connection, "backup_retention_enabled") or "").lower() in ("true", "1", "yes")
        pruned = None
        if retention:
            try:
                pruned = self.prune_backups(dry_run=False)
            except ValidationError:
                pruned = None
        result = {"path": str(destination), "created_at": created_at}
        if pruned is not None:
            result["retention"] = {"delete_count": pruned.get("delete_count", 0),
                                   "reclaim_bytes": pruned.get("reclaim_bytes", 0)}
        return result

    def _backup_root(self) -> Path:
        root = self.data_dir / "backups"
        if root.is_symlink() or root.resolve() != root:
            raise ValidationError("备份目录不能是符号链接或目录联接")
        return root

    def _backup_retention_candidates(self, keep_days: int = 10,
                                     keep_months: int = 1,
                                     hard_cap: int = 40) -> list[dict]:
        """Return backup dirs that the retention policy would remove.

        Selection is deterministic and shared by dry-run and real pruning.
        Every candidate must be a direct child containing a readable
        flow.sqlite3; symlinks and partial directories are never deleted.
        """
        root = self._backup_root()
        if not root.is_dir():
            return []
        today = datetime.now().date()
        day_cutoff = today - timedelta(days=max(1, keep_days) - 1)
        month_cutoff = (today.replace(day=1) - timedelta(days=31 * max(0, keep_months - 1))).replace(day=1)
        entries = []
        for entry in root.iterdir():
            if (entry.is_symlink() or not entry.is_dir()
                    or entry.resolve().parent != root.resolve()):
                continue
            name = entry.name
            if name.startswith('upgrade-'):
                created = None
                try:
                    stamp = name.split('-')[-2]
                    created = datetime.strptime(stamp, '%Y%m%d').date()
                except (ValueError, IndexError):
                    created = None
            else:
                if not _BACKUP_NAME_RE.fullmatch(name):
                    continue
                try:
                    created = datetime.strptime(name[:8], '%Y%m%d').date()
                except ValueError:
                    continue
            database = entry / 'flow.sqlite3'
            if database.is_symlink() or not database.is_file():
                continue
            entries.append({'name': name, 'path': entry, 'date': created,
                            'size': database.stat().st_size,
                            'upgrade': name.startswith('upgrade-')})
        if not entries:
            return []
        entries.sort(key=lambda item: item['name'], reverse=True)
        keep = set()
        # Newest backup in every retained day, then the newest per month.
        day_kept = set()
        for item in entries:
            if item['date'] is None:
                keep.add(item['name'])
                continue
            if item['date'] >= day_cutoff and item['date'] not in day_kept:
                keep.add(item['name'])
                day_kept.add(item['date'])
        month_kept = set()
        for item in entries:
            if item['date'] is None or item['date'] < month_cutoff:
                continue
            key = (item['date'].year, item['date'].month)
            if key not in month_kept:
                keep.add(item['name'])
                month_kept.add(key)
        # Upgrade snapshots are never pruned by age.
        for item in entries:
            if item['upgrade']:
                keep.add(item['name'])
        # Hard cap: apply it to the newest-first list so the result is stable
        # (a set has no ordered slice). Upgrade snapshots may still be dropped
        # only when the total exceeds the hard cap.
        kept = [item for item in entries if item['name'] in keep]
        if len(kept) > hard_cap:
            kept = kept[:hard_cap]
        elif len(kept) < hard_cap:
            seen = {item['name'] for item in kept}
            for item in entries:
                if len(kept) >= hard_cap:
                    break
                if item['name'] not in seen:
                    kept.append(item)
                    seen.add(item['name'])
        keep = {item['name'] for item in kept}
        return [{k: v for k, v in item.items() if k != 'path'}
                | {'path': str(item['path'])} for item in entries
                if item['name'] not in keep]

    def prune_backups(self, dry_run: bool = True, keep_days: int = 10,
                      keep_months: int = 1, hard_cap: int = 40) -> dict:
        """Apply or preview the backup retention policy.

        Real pruning requires an explicit confirmation from the caller and
        enables the policy for future automatic backups. The same candidate
        calculation is used for dry-run and deletion.
        """
        if not isinstance(dry_run, bool):
            raise ValidationError("dry_run 必须是布尔值")
        candidates = self._backup_retention_candidates(keep_days, keep_months, hard_cap)
        total = sum(item['size'] for item in candidates)
        public = [{'name': item['name'],
                   'date': item['date'].isoformat() if item.get('date') else '',
                   'size': item['size'],
                   'upgrade': bool(item.get('upgrade'))} for item in candidates]
        result = {'dry_run': dry_run, 'delete_count': len(candidates),
                  'reclaim_bytes': total, 'candidates': public}
        if dry_run:
            return result
        removed = []
        root = self._backup_root()
        for item in candidates:
            path = Path(item['path'])
            if path.parent != root or path.is_symlink() or not path.is_dir():
                continue
            db = path / 'flow.sqlite3'
            if db.is_symlink() or not db.is_file():
                continue
            shutil.rmtree(path)
            removed.append(item['name'])
        result['removed'] = removed
        result['delete_count'] = len(removed)
        with self._write() as connection:
            self._set_meta(connection, 'backup_retention_enabled', True)
        return result

    def _copy_attachments(self, source_dir: Path) -> int:
        """Copy backup attachments into the live store, never following links."""
        source = source_dir / "attachments"
        if source.is_symlink() or not source.is_dir():
            return 0
        count = 0
        for entry in source.iterdir():
            if entry.is_symlink() or not entry.is_file() or entry.name in (".", ".."):
                continue
            shutil.copy2(entry, self._attachments_dir / entry.name)
            count += 1
        return count

    def _copy_memo_assets(self, source_dir: Path) -> int:
        """Copy backed-up memo images into the live store, never following links."""
        source = source_dir / "memo-assets"
        if source.is_symlink() or not source.is_dir():
            return 0
        count = 0
        for entry in source.iterdir():
            if entry.is_symlink() or not entry.is_file() or entry.name in (".", ".."):
                continue
            shutil.copy2(entry, self._memo_assets_dir / entry.name)
            count += 1
        return count

    def list_backups(self, limit: int = 50) -> list[dict]:
        """List verified backup directories, newest first. Read-only."""
        try:
            limit = int(limit)
        except (TypeError, ValueError):
            limit = 50
        limit = max(1, min(limit, 200))
        root = self._backup_root()
        if not root.is_dir():
            return []
        items = []
        for entry in root.iterdir():
            if (entry.is_symlink() or not entry.is_dir()
                    or not _BACKUP_NAME_RE.fullmatch(entry.name)):
                continue
            database = entry / "flow.sqlite3"
            if database.is_symlink() or not database.is_file():
                continue
            stat = database.stat()
            items.append({
                "name": entry.name,
                "created_at": datetime.fromtimestamp(
                    stat.st_mtime, timezone.utc).isoformat(timespec="seconds"),
                "size": stat.st_size,
                "attachment_count": 0,
                "memo_asset_count": 0,
                "path": str(entry),
            })
        items.sort(key=lambda item: item["name"], reverse=True)
        items = items[:limit]
        # Count attachment files only for the page that is returned; scanning
        # every historical attachment directory made backup listing slow.
        for item in items:
            entry = Path(item["path"])
            attachments = entry / "attachments"
            if attachments.is_dir() and not attachments.is_symlink():
                item["attachment_count"] = sum(
                    1 for child in attachments.iterdir()
                    if child.is_file() and not child.is_symlink())
            memo_assets = entry / "memo-assets"
            if memo_assets.is_dir() and not memo_assets.is_symlink():
                item["memo_asset_count"] = sum(
                    1 for child in memo_assets.iterdir()
                    if child.is_file() and not child.is_symlink())
        return items

    def restore_backup(self, name: str) -> dict:
        """Restore a verified schema5 backup, keeping a safety backup first."""
        if not isinstance(name, str) or not _BACKUP_NAME_RE.fullmatch(name):
            raise ValidationError("备份名称不合法")
        root = self._backup_root()
        source = root / name
        if (source.parent != root or source.is_symlink() or not source.is_dir()
                or not source.resolve().is_relative_to(root.resolve())):
            raise ValidationError("备份不存在")
        database = source / "flow.sqlite3"
        if database.is_symlink() or not database.is_file():
            raise ValidationError("备份数据库不存在")
        try:
            check = sqlite3.connect(f"file:{database.as_posix()}?mode=ro", uri=True)
            try:
                integrity = check.execute("PRAGMA integrity_check").fetchone()
                if not integrity or integrity[0] != "ok":
                    raise ValidationError("备份数据库完整性校验失败")
                row = check.execute(
                    "SELECT value FROM meta WHERE key='schema_version'").fetchone()
                if row is None or str(row[0]) != "5":
                    raise ValidationError("只支持恢复 schema 5 的本地备份")
            finally:
                check.close()
        except sqlite3.Error as exc:
            raise ValidationError("备份数据库无法读取") from exc
        with self._lock:
            safety = self.backup()
            temp = self.data_dir / f".restore-{uuid.uuid4().hex}.sqlite3"
            try:
                shutil.copy2(database, temp)
                for suffix in ("-wal", "-shm"):
                    sidecar = Path(str(self.db_path) + suffix)
                    if sidecar.exists():
                        sidecar.unlink()
                os.replace(temp, self.db_path)
                with self._connect() as connection:
                    integrity = connection.execute("PRAGMA integrity_check").fetchone()
                    version = connection.execute(
                        "SELECT value FROM meta WHERE key='schema_version'").fetchone()
                    if (not integrity or integrity[0] != "ok" or version is None
                            or str(version[0]) != "5"):
                        raise ValidationError("恢复后的数据库校验失败")
                    connection.execute("PRAGMA journal_mode=WAL")
                # Older schema5 snapshots may predate additive columns/tables;
                # run the normal startup migrations before declaring success.
                Store(self.data_dir)
                attachments = self._copy_attachments(source)
                memo_assets = self._copy_memo_assets(source)
            except Exception as exc:
                # Roll back the database and referenced attachments, then report
                # a single actionable error instead of leaving a half-restored store.
                safety_dir = Path(safety["path"])
                safety_db = safety_dir / "flow.sqlite3"
                if safety_db.is_file():
                    shutil.copy2(safety_db, self.db_path)
                    for suffix in ("-wal", "-shm"):
                        sidecar = Path(str(self.db_path) + suffix)
                        if sidecar.exists():
                            sidecar.unlink()
                    self._copy_attachments(safety_dir)
                    self._copy_memo_assets(safety_dir)
                if temp.exists():
                    temp.unlink()
                if isinstance(exc, ValidationError):
                    raise
                raise ValidationError("备份恢复失败，已回滚到恢复前状态") from exc
            finally:
                if temp.exists():
                    temp.unlink()
        return {"restored": name, "safety": safety["path"], "attachments": attachments,
                "memo_assets": memo_assets}

    def export_csv(self, site_ids=None) -> str:
        data = self.bootstrap()
        projects = {item["id"]: item for item in data["projects"]}
        stream = io.StringIO(newline="")
        stream.write("\ufeff")
        writer = csv.writer(stream)
        writer.writerow(["站点ID", "工程名称", "站点编码", "项目名称", "项目编码", "派单日期", "立项日期",
                         "类型", "现场实际完工日期", "备注", "导入问题", "问题站点",
                         "资管录入名称", "资管录入名称来源"] +
                        [node["label"] + suffix for node in NODES
                         for suffix in ("状态", "日期", "计划日期", "备注")] +
                        ["施工单位（手工）", "施工队长", "设计变更状态", "设计变更日期", "设计变更说明"])

        def safe(value):
            value = str(value)
            # Excel also ignores leading whitespace before formula characters.
            if value.lstrip().startswith(("=", "+", "-", "@")) or value.startswith(("\t", "\r", "\n")):
                return "'" + value
            return value

        sites = data["sites"]
        if site_ids is not None:
            by_id = {site["id"]: site for site in sites}
            sites = [by_id[site_id] for site_id in site_ids if site_id in by_id]
        for site in sites:
            project = projects.get(site["project_id"], {})
            row = [site["id"], site["name"], site["code"], project.get("name", ""),
                   project.get("code", ""), site["dispatch_date"], site["initiation_date"], site["type"],
                   site["actual_completed_at"],
                   site["notes"], "；".join(site["issues"]),
                   {"problem": "问题站点", "normal": "正常", "unknown": "待核对"}[site["problem_status"]],
                   site["resource_entry_name"],
                   "默认站点工程名称" if site["resource_entry_name_is_default"] else "手动设置"]
            for node_id in NODE_IDS:
                row.extend(site["nodes"][node_id][key] for key in ("status", "date", "due_date", "note"))
            row.append(site["construction_company"])
            row.append(site["construction_manager"])
            # Optional design-change fields trail the workflow columns; they are
            # not nodes, so the state/date/plan/note columns above are unchanged.
            row.extend((site["design_change_status"], site["design_change_date"],
                        site["design_change_note"]))
            writer.writerow([safe(value) for value in row])
        return stream.getvalue()

    @staticmethod
    def _read_seed(seed_dir, source, required):
        path = seed_dir / (source + ".csv")
        try:
            with path.open("r", encoding="utf-8-sig", newline="") as stream:
                reader = csv.DictReader(stream)
                if not reader.fieldnames or not required <= set(reader.fieldnames):
                    raise ValidationError(f"{source}.csv 缺少必要字段")
                records = []
                for number, row in enumerate(reader, 2):
                    if None in row or any(value is None for value in row.values()):
                        raise ValidationError(f"{source}.csv 第 {number} 条记录列数错误")
                    records.append({"id": _stable(f"source:{source}:{number}"),
                                    "source": source, "row_number": number, "record": row})
                return records
        except (OSError, UnicodeError, csv.Error) as exc:
            raise ValidationError(f"不能读取导入文件 {path.name}: {exc}") from exc

    @staticmethod
    def _save_source(connection, source, site_id):
        connection.execute("INSERT INTO source_records(id,site_id,source,row_number,record) "
                           "VALUES(?,?,?,?,?)", (source["id"], site_id, source["source"],
                                                source["row_number"], _json(source["record"])))

    def _import_seed(self, connection, seed_dir):
        tasks = self._read_seed(seed_dir, "tasks", {"工程名称", "站点编码", "项目编号", "属性"})
        progress = self._read_seed(seed_dir, "progress", {"站点名称", "站点编码"})
        archive = self._read_seed(seed_dir, "archive", {"归档名称", "任务编码"})
        progress_by_code, archive_by_code = defaultdict(list), defaultdict(list)
        for item in progress:
            if item["record"]["站点编码"]:
                progress_by_code[item["record"]["站点编码"]].append(item)
        for item in archive:
            if item["record"]["任务编码"]:
                archive_by_code[item["record"]["任务编码"]].append(item)
        task_codes = {item["record"]["站点编码"] for item in tasks if item["record"]["站点编码"]}
        if len(task_codes) != len(tasks):
            # The supported export has unique, nonempty task codes. Do not merge
            # potentially unrelated records if a different export violates this.
            raise ValidationError("任务编码为空或重复，需先核对来源；未导入任何记录")
        project_ids = {}
        for item in tasks:
            raw = item["record"]
            key = (raw["项目编号"], raw["属性"])
            if key == ("", "") or key in project_ids:
                continue
            project_id = _stable("project:" + _json(key))
            project_ids[key] = project_id
            connection.execute("INSERT INTO projects(id,code,name) VALUES(?,?,?)",
                               (project_id, key[0], key[1]))
        for item in tasks:
            raw = item["record"]
            code = raw["站点编码"]  # EXACT: never strip or replace spaces.
            children = progress_by_code.get(code, [])
            archives = archive_by_code.get(code, [])
            issues = []
            nodes = _blank_nodes()
            for field, node_id in (("交底", "safety"), ("开工", "start"),
                                   ("数字监理", "supervision"), ("完工", "completion"),
                                   ("单验", "acceptance"), ("报审", "settlement")):
                value = raw.get(field, "")
                parsed = _source_date(value)
                if parsed:
                    nodes[node_id].update(status="done", date=parsed)
                elif value:
                    issues.append(f"立项任务{field}日期无效，待核对：{value}")
            archived = raw.get("是否归档", "")
            if archived in ("是", "否"):
                nodes["archive"]["status"] = "done" if archived == "是" else "not_started"
            if len(children) > 1:
                issues.append(f"同一任务关联{len(children)}条工程进展子记录，非已核验物理站点，需核对")
            actual = self._apply_progress(nodes, children, issues)
            name = raw["工程名称"]
            if not name:
                issues.append("来源任务工程名称为空，待核对")
            labels = ["立项任务"]
            if children:
                labels.append("工程进展")
            if archives:
                labels.append("归档明细")
            for source in [item] + children + archives:
                if any("取消" in value for value in source["record"].values()):
                    if "来源含取消说明，保留候选档案待核对" not in issues:
                        issues.append("来源含取消说明，保留候选档案待核对")
            types = {child["record"].get("类型", "") for child in children} - {""}
            if len(types) > 1:
                issues.append("工程进展类型冲突，待核对")
            site = {"id": _stable("task:" + code), "name": name, "code": code,
                    "project_id": project_ids.get((raw["项目编号"], raw["属性"])),
                    "type": next(iter(types)) if len(types) == 1 else "",
                    "actual_completed_at": actual, "notes": raw.get("备注", ""),
                    "issues": issues, "source_labels": labels, "updated_at": _now()}
            self._insert_site(connection, site, nodes)
            for source in [item] + children + archives:
                self._save_source(connection, source, site["id"])
        unassigned = [item for item in progress if item["record"]["站点编码"] not in task_codes]
        for item in unassigned:
            raw = item["record"]
            issues = ["工程进展未关联立项任务，项目及编码待核对"]
            if any("取消" in value for value in raw.values()):
                issues.append("来源含取消说明，保留候选档案待核对")
            nodes = _blank_nodes()
            actual = self._apply_progress(nodes, [item], issues)
            site = {"id": _stable("unassigned:" + str(item["row_number"])),
                    "name": raw["站点名称"], "code": "", "project_id": None,
                    "type": raw.get("类型", ""), "actual_completed_at": actual,
                    "notes": raw.get("备注", ""), "issues": issues,
                    "source_labels": ["未归属工程进展"], "updated_at": _now()}
            self._insert_site(connection, site, nodes)
            self._save_source(connection, item, site["id"])
        orphan_archives = [item for item in archive if item["record"]["任务编码"] not in task_codes]
        for item in orphan_archives:
            self._save_source(connection, item, None)
        self._set_meta(connection, "seed_info", {
            "task_records": len(tasks), "unassigned_records": len(unassigned),
            "candidate_sites": len(tasks) + len(unassigned), "projects": len(project_ids),
            "archive_records": len(archive), "progress_records": len(progress),
            "orphan_archive_count": len(orphan_archives), "orphan_archive_records": orphan_archives,
            "import_issues": [f"{len(orphan_archives)}条归档明细未关联任务，保留原记录，不创建站点"]
                             if orphan_archives else [], "note": BASIS, "basis": BASIS,
        })
        self._touch(connection)

    @staticmethod
    def _apply_progress(nodes, children, issues):
        if not children:
            return ""
        for node_id, status_field, date_field in (
                ("supervision", "是否数字监理", "数字监理"),
                ("acceptance", "是否单站验收", "单验"),
                ("settlement", "是否报审", "报审"),
                ("resources", "资管是否录入", None)):
            # Blank/unknown statements cannot erase a known task fact. Conflicting
            # explicit facts are unknown until reconciled, not a fabricated yes.
            statuses = {item["record"].get(status_field, "") for item in children} & {"是", "否"}
            if len(statuses) == 1:
                status = "done" if "是" in statuses else "not_started"
                if status == "not_started" and nodes[node_id]["status"] == "done":
                    issues.append(f"{status_field}为否但立项任务有日期，状态按明确否保留，需核对")
                nodes[node_id]["status"] = status
            elif len(statuses) > 1:
                nodes[node_id]["status"] = "unknown"
                issues.append(f"{status_field}多个子记录状态冲突，待核对")
            if date_field:
                dates = set()
                for item in children:
                    value = item["record"].get(date_field, "")
                    parsed = _source_date(value)
                    if parsed:
                        dates.add(parsed)
                    elif value:
                        issues.append(f"工程进展{date_field}日期无效，待核对：{value}")
                if len(dates) == 1:
                    parsed = next(iter(dates))
                    if nodes[node_id]["date"] and nodes[node_id]["date"] != parsed:
                        issues.append(f"{date_field}来源日期不一致，保留进展日期及完整来源待核对")
                    nodes[node_id]["date"] = parsed
                elif len(dates) > 1:
                    nodes[node_id]["date"] = ""
                    issues.append(f"{date_field}多个子记录日期冲突，待核对")
        actual_dates = set()
        for item in children:
            raw = item["record"]
            value = raw.get("现场完工日期", "")
            parsed = _source_date(value)
            if parsed:
                actual_dates.add(parsed)
                if raw.get("是否完工") == "否":
                    issues.append("是否完工为否但有现场完工日期，待核对")
            elif value:
                issues.append(f"现场完工日期无效，待核对：{value}")
        if len(actual_dates) > 1:
            issues.append("多个工程进展现场完工日期冲突，仅保留子记录事实，待核对")
            return ""
        return next(iter(actual_dates)) if actual_dates else ""
