$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$python = 'D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\python.exe'
$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$fixtureDir = Join-Path $root 'test-artifacts\materials-e2e-20261110-final'
$fixture = Join-Path $fixtureDir 'flow.sqlite3'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$work = Join-Path $root "test-artifacts\full-suite-$stamp"
New-Item -ItemType Directory -Path $work -Force | Out-Null
if (-not (Test-Path $fixture)) { throw "Fixture database missing: $fixture" }
try {
  $existingHealth = Invoke-RestMethod 'http://127.0.0.1:8767/api/health' -TimeoutSec 2 -ErrorAction Stop
  if ($existingHealth) { throw 'Port 8767 is already in use; stop the existing fixture server before running the full browser suite.' }
} catch {
  if ($_.Exception.Message -like 'Port 8767 is already in use*') { throw }
}
Copy-Item $fixture (Join-Path $work 'fixture-original.sqlite3')
Remove-Item (Join-Path $fixtureDir 'flow.sqlite3-wal'),(Join-Path $fixtureDir 'flow.sqlite3-shm') -ErrorAction SilentlyContinue
$server = $null; $chromeProcess = $null; $code = 1
try {
  $env:PYTHONIOENCODING = 'utf-8'
  $server = Start-Process -FilePath $python -ArgumentList @('-B','app.py','--port','8767','--data-dir',$fixtureDir) -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $work 'server.log') -RedirectStandardError (Join-Path $work 'server.err.log')
  $ready = $false
  for ($i=0;$i -lt 60;$i++){ Start-Sleep -Milliseconds 500; try { $null=Invoke-RestMethod 'http://127.0.0.1:8767/api/health' -TimeoutSec 2; $ready=$true; break } catch {} }
  if (-not $ready) { throw 'fixture server did not start' }
  $profile = Join-Path $work 'chrome-profile'
  $chromeProcess = Start-Process -FilePath $chrome -ArgumentList @('--headless=new','--remote-debugging-port=9225',"--user-data-dir=$profile",'--no-first-run','--no-default-browser-check','--disable-gpu','--disable-dev-shm-usage','about:blank') -WindowStyle Hidden -PassThru
  $ws=$null; for($i=0;$i -lt 40;$i++){Start-Sleep -Milliseconds 500; try{$ws=(Invoke-RestMethod 'http://127.0.0.1:9225/json/version' -TimeoutSec 2).webSocketDebuggerUrl;break}catch{}}
  if(-not $ws){throw 'Chrome did not start'}
  $env:EXPECTED_BROWSER = ($ws -split '/')[-1]
  $env:APP_BASE='http://127.0.0.1:8767'; $env:TEST_URL='http://127.0.0.1:8767'
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'tools\run_browser_suite.ps1')
  $code=$LASTEXITCODE
} finally {
  if ($chromeProcess) { & taskkill /PID $chromeProcess.Id /T /F 2>$null | Out-Null }
  if ($server) { & taskkill /PID $server.Id /T /F 2>$null | Out-Null }
  Start-Sleep -Seconds 1
  Remove-Item (Join-Path $fixtureDir 'flow.sqlite3-wal'),(Join-Path $fixtureDir 'flow.sqlite3-shm') -Force -ErrorAction SilentlyContinue
  Copy-Item (Join-Path $work 'fixture-original.sqlite3') (Join-Path $fixtureDir 'flow.sqlite3.restore') -Force
  Move-Item (Join-Path $fixtureDir 'flow.sqlite3.restore') $fixture -Force
  Write-Output "WORK=$work EXIT=$code"
}
if ($code -ne 0) { exit $code }
