# Local prototype contract

Python app serves at `http://127.0.0.1:8766`; all paths below are same-origin, all resources local. Mutation requests use JSON, `Content-Type: application/json`, and `X-Local-Token` from bootstrap. No user login, roles, approvals or forced reasons. All data lives under app `data/` (eventual D-drive destination), never browser-only storage.

## Nodes (fixed order)

| id | label | short | group |
|---|---|---|---|
| safety | 安全交底 | 安全交底 | main |
| start | 开工 | 开工 | main |
| supervision | 数字监理 | 数字监理 | main |
| completion | 完工报送 | 完工报送 | main |
| acceptance | 验收测试（单验） | 单站验收 | main |
| settlement | 结算报审 | 结算报审 | main |
| materials | 物资申领 | 物资申领 | materials |
| installation | 安装单 | 安装单 | materials |
| resources | 管线资源录入 | 资源录入 | resources |
| archive | 归档 | 归档 | resources |

Node status: `unknown` 待核对, `not_started` 未开始, `in_progress` 办理中, `done` 已完成.

## Bootstrap

`GET /api/bootstrap` returns:
```json
{"nodes":[{"id":"safety","label":"安全交底","short":"安全交底","group":"main"}],"projects":[{"id":"uuid","code":"B...","name":"project"}],"sites":[{"id":"uuid","name":"站点工程名称","code":"original code or empty","project_id":null,"type":"基站","actual_completed_at":"2026-01-01","notes":"","issues":["source issue"],"source_labels":["立项任务"],"source_records":[],"nodes":{"safety":{"status":"unknown","date":"","due_date":"","note":""}},"attachments":[],"updated_at":"ISO"}],"meta":{"schema_version":1,"server_date":"2026-11-09","db_path":"D:/.../data/flow.sqlite3","seed_info":{"task_records":307,"unassigned_records":85,"candidate_sites":392,"projects":21,"note":"按来源任务建档，不代表核验后的物理站点数"},"updated_at":"ISO"},"token":"injected-by-http-server"}
```

Every site contains all 10 nodes. `source_records` preserves actual source child records, not just URLs. `issues` and source labels are display-only evidence; never render as raw HTML. All user data is untrusted text. Empty date = empty string. Date is ISO `YYYY-MM-DD`; node date for completion means SYSTEM REPORTING, while actual_completed_at is physical completion.

## Mutations

- `POST /api/sites`: `{name, code?, project_id?, type?, actual_completed_at?, notes?}` → `{site}`. Name required. All 10 new nodes start not_started. No auto-created duplicate draft on every field keystroke; new-site form may use an explicit 创建站点 action, subsequent edits autosave.
- `PATCH /api/sites/{id}`: partial site fields plus `nodes: {node_id: {status?,date?,due_date?,note?}}` → `{site}`. No required reason or approval; clearing project_id to null allowed. Status may be reopened. Site id stable. App must serialize/coalesce autosaves and only update persisted global stats on success.
- `POST /api/projects`: `{name,code?}` → `{project}`. Needed for reassigning or new project.
- `POST /api/sites/{id}/attachments`: `{node_id, filename, content_base64}` → `{attachment}`. Up to 10MiB decoded; local download via `/api/attachments/{id}`. UI can then refetch site/bootstrap to update attachment list. No executing/opening uploaded HTML.
- `POST /api/backup`: `{}` → `{path,created_at}` using SQLite backup. Local attachment copy included if present; return folder/path, no cloud.

## Other reads

- `GET /api/health` → `{ok:true,app:"telecom-flow",version:"0.1.0"}`
- `GET /api/summary` → aggregate dictionary from Store, tested independently.
- `GET /api/export` → UTF-8 BOM CSV of current data (not original duplicate sources); safe spreadsheet text for formula-leading strings.
- `GET /api/attachments/{id}` → attachment download, Content-Disposition: attachment, no arbitrary filesystem paths.

Errors: JSON `{error:"human-readable"}` with 400 invalid, 404 missing, 403 bad host/origin/token, 500 failed write. Never fake success. Don't impose user permissions; local token/origin defense is invisible CSRF protection.

## Python storage interface (backend agent owns storage.py)

```python
class ValidationError(ValueError): pass
class Store:
    def __init__(self, data_dir: Path, seed_dir: Path | None = None): ...
    def bootstrap(self) -> dict: ...
    def get_site(self, site_id: str) -> dict: ... # KeyError missing
    def update_site(self, site_id: str, patch: dict) -> dict: ... # updated site
    def create_site(self, payload: dict) -> dict: ...
    def create_project(self, payload: dict) -> dict: ...
    def summary(self) -> dict: ...
    def backup(self) -> dict: ...
    def export_csv(self) -> str: ...
    def add_attachment(self, site_id: str, node_id: str, filename: str, content: bytes) -> dict: ...
    def get_attachment(self, attachment_id: str) -> dict: ... # metadata + local Path under 'path'
```

Store.db_path and Store.data_dir are Path properties. Store owns all connections per operation or uses a safe connection scheme for ThreadingHTTPServer. Parent server handles HTTP, local token, decoding and download. SQLite parameterized SQL, validation whitelist, transactions and FULL synchronous durability. Backups use sqlite3 backup, not blind copying live sqlite files.

## Import semantics

Files: seed/progress.csv = all version of 237-row progress; tasks.csv = 307-row task all; archive.csv = 318-row archive all.

21 projects and 307 task-based candidate site records; match progress rows to tasks by EXACT raw code, preserve both children where one code has two progress rows and flag issue. Add 85 unassigned progress candidate records (name known, no project/code), preserve full source record. Total 392 candidate workflow records, not deduplicated physical stations. Keep original task codes exactly (space→underscore causes real collisions). Import once only and never overwrite manual changes at restart.

Task date fields 交底/开工/数字监理/完工/单验/报审 → corresponding node completed date and done if valid nonempty, else unknown. Task 是否归档 explicit 是/否 → done/not_started; archive details stay child evidence. Progress accepted exact match: confirmed 状态 fields map explicit yes/no for supervision, acceptance, settlement, resources; matching dates preserved. Empty source field stays unknown. Do NOT map 是否完工 (physical) into completion/reporting. Preserve physical actual_completed_at independently. For the one multi-child task, choose nonempty actual date only if unique, otherwise retain child facts and flag; do not silently discard source rows. Materials/installation imported states remain unknown (mixed material text isn't workflow completion), but editable in app. Source cancellation text only flagged, not silently excluded.

Dashboard pending = not_started + in_progress. Unknown is a separate mode/count, not assumed pending. Counts are workflow-record granularity and this basis is visible in UI. Manual created sites start not_started and count immediately.
