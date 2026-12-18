param([int]$Port = 8767, [int]$ChromePort = 9225)
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$python = 'D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\python.exe'
$node = 'D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe'
$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$fixture = Join-Path $root 'test-artifacts\materials-e2e-20261110-final\flow.sqlite3'
$fixtureDir = Split-Path -Parent $fixture
if (-not (Test-Path $fixture)) { throw "fixture database not found: $fixture" }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$work = Join-Path $root "test-artifacts\run-tests-$stamp"
$logDir = Join-Path $work 'logs'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
Copy-Item $fixture (Join-Path $work 'fixture-original.sqlite3')
Copy-Item $fixture (Join-Path $work 'fixture-pristine.sqlite3')
Copy-Item (Join-Path $work 'fixture-pristine.sqlite3') $fixture -Force
Remove-Item (Join-Path $fixtureDir 'flow.sqlite3-wal'),(Join-Path $fixtureDir 'flow.sqlite3-shm') -ErrorAction SilentlyContinue
$server = $null
$chromeProcess = $null
$failed = @()
$tests = @(
  'browser_shell_boot.mjs','browser_global_search.mjs','browser_saved_views.mjs','browser_sorting.mjs',
  'browser_materials_compact.mjs','browser_external_allocation.mjs',
  'browser_material_import.mjs','browser_material_name_picker.mjs','browser_material_receipt_dates.mjs',
  'browser_material_specs_autosum.mjs','browser_material_usage.mjs',
  'browser_bulk_edit.mjs','browser_site_page.mjs','browser_ledger_query.mjs',
  'browser_site_column_resize.mjs','browser_site_views.mjs','browser_station_materials.mjs',
  'browser_completion_inline.mjs','browser_computed_due.mjs','browser_daily_summary.mjs',
  'browser_date_input.mjs','browser_design_changes.mjs','browser_design_model.mjs',
  'browser_ledger_node_filters.mjs','browser_ledger_type_problem.mjs','browser_multiselect.mjs',
  'browser_project_detail.mjs','browser_reminder_overdue.mjs','browser_summary_mode.mjs',
  'browser_undo_default_summary.mjs'
)
try {
  $env:PYTHONIOENCODING = 'utf-8'
  $server = Start-Process -FilePath $python -ArgumentList @('-B','app.py','--port',"$Port",'--data-dir',$fixtureDir) -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir 'server.log') -RedirectStandardError (Join-Path $logDir 'server.err.log')
  $ready = $false
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    try { $null = Invoke-RestMethod "http://127.0.0.1:$Port/api/health" -TimeoutSec 2; $ready = $true; break } catch {}
  }
  if (-not $ready) { throw "server did not start on port $Port" }
  $profile = Join-Path $work 'chrome-profile'
  $chromeProcess = Start-Process -FilePath $chrome -ArgumentList @('--headless=new',"--remote-debugging-port=$ChromePort","--user-data-dir=$profile",'--no-first-run','--no-default-browser-check','--disable-gpu','--disable-dev-shm-usage','about:blank') -WindowStyle Hidden -PassThru
  $ws = $null
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 500
    try { $ws = (Invoke-RestMethod "http://127.0.0.1:$ChromePort/json/version" -TimeoutSec 2).webSocketDebuggerUrl; break } catch {}
  }
  if (-not $ws) { throw "Chrome did not start on port $ChromePort" }
  $env:EXPECTED_BROWSER = ($ws -split '/')[-1]
  $env:APP_BASE = "http://127.0.0.1:$Port"
  foreach ($test in $tests) {
    $path = Join-Path $root "tests\$test"
    if (-not (Test-Path $path)) { Write-Host "SKIP $test (missing)" -ForegroundColor DarkYellow; continue }
    Write-Host "RUN  $test" -ForegroundColor Cyan
    & $node $path 2>&1 | Tee-Object -FilePath (Join-Path $logDir ($test -replace '\.mjs$','.log'))
    if ($LASTEXITCODE -ne 0) { $failed += $test; Write-Host "FAIL $test" -ForegroundColor Red }
  }
}
finally {
  if ($chromeProcess) { & taskkill /PID $chromeProcess.Id /T /F 2>$null | Out-Null }
  if ($server) { & taskkill /PID $server.Id /T /F 2>$null | Out-Null; try { Wait-Process -Id $server.Id -Timeout 10 -ErrorAction Stop } catch {} }
  Start-Sleep -Seconds 1
  if (Test-Path (Join-Path $work 'fixture-original.sqlite3')) {
    Remove-Item (Join-Path $fixtureDir 'flow.sqlite3-wal'),(Join-Path $fixtureDir 'flow.sqlite3-shm') -Force -ErrorAction SilentlyContinue
    $restoreTemp = Join-Path $fixtureDir 'flow.sqlite3.restore'
    Copy-Item (Join-Path $work 'fixture-original.sqlite3') $restoreTemp -Force
    Move-Item $restoreTemp $fixture -Force
    Remove-Item (Join-Path $fixtureDir 'flow.sqlite3-wal'),(Join-Path $fixtureDir 'flow.sqlite3-shm') -Force -ErrorAction SilentlyContinue
  }
}
Write-Host ""
if ($failed.Count) {
  Write-Host "FAILED $($failed.Count): $($failed -join ', ')" -ForegroundColor Red
  Write-Host "logs: $logDir"
  exit 1
}
Write-Host "ALL TESTS PASSED" -ForegroundColor Green
Write-Host "logs: $logDir"
