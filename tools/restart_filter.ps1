$ErrorActionPreference = 'Stop'
$devRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $devRoot
$prod = 'D:\DSH_workspace\通信工程流程管理平台'
$python = 'D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\python.exe'
$pythonw = 'D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\pythonw.exe'
$launcher = Join-Path $prod 'desktop_launcher.pyw'
$reportPath = Join-Path $devRoot 'test-artifacts\deletion\deployment.json'
$report = if (Test-Path -LiteralPath $reportPath) { Get-Content -LiteralPath $reportPath -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }

function Start-Daemon {
    # Explorer runs this one-shot command script so pythonw is detached from this shell and survives it.
    $starter = Join-Path $env:TEMP ('start_telecom_daemon_' + [guid]::NewGuid().ToString('N') + '.cmd')
    $content = "@echo off`r`nstart `"`" `"$pythonw`" -B `"$launcher`"`r`n"
    [IO.File]::WriteAllText($starter, $content, [Text.Encoding]::Default)
    & explorer.exe $starter
}

function Wait-Service {
    $ready = $false
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $b = Invoke-RestMethod -Uri 'http://127.0.0.1:8766/api/bootstrap' -TimeoutSec 2
            if (($b.meta.db_path -eq (Join-Path $prod 'data\flow.sqlite3')) -and ([string]$b.meta.schema_version -eq '5')) {
                return $b
            }
        } catch { }
    }
    if (-not $ready) { throw 'Updated service did not answer on the original address' }
}

function Assert-Daemon {
    $new = @(Get-CimInstance Win32_Process -Filter "Name='pythonw.exe'" | Where-Object { $_.CommandLine -like ('*' + $launcher + '*') })
    if ($new.Count -ne 1) { throw 'Expected exactly one desktop daemon after restart' }
    $handle = (Get-Process -Id $new[0].ProcessId).MainWindowHandle
    if ($handle -ne 0) { throw 'Restarted daemon is not windowless' }
    $new | Select-Object ProcessId, ParentProcessId, Name, CommandLine | Format-List
}

$serviceUp = $false
$boot = $null
try {
    $boot = Invoke-RestMethod -Uri 'http://127.0.0.1:8766/api/bootstrap' -TimeoutSec 5
    if (($boot.meta.db_path -ne (Join-Path $prod 'data\flow.sqlite3')) -or ([string]$boot.meta.schema_version -ne '5')) {
        throw 'Refuse wrong database/schema'
    }
    $serviceUp = $true
} catch {
    if ($_.Exception.Message -like 'Refuse wrong*') { throw }
}

# A resumed install after a successful install is a no-op check, not a second destructive restart.
if ($report -and ($report.status -eq 'installed' -or $report.status -eq 'verified')) {
    if (-not $serviceUp) {
        Start-Daemon
        $boot = Wait-Service
        $serviceUp = $true
    }
    & $python 'tools\publish_deletion.py' verify
    if ($LASTEXITCODE -ne 0) { throw 'Verification failed' }
    Assert-Daemon
    Write-Output 'Release already installed and verified; no restart needed.'
    exit 0
}

if (-not $report -or $report.status -ne 'prepared') {
    $state = if ($report) { $report.status } else { 'missing' }
    throw ('No prepared deployment report (status=' + $state + '); run publish_deletion.py prepare first')
}

if ($serviceUp) {
    $daemons = @(Get-CimInstance Win32_Process -Filter "Name='pythonw.exe'" | Where-Object { $_.CommandLine -like ('*' + $launcher + '*') })
    if ($daemons.Count -ne 1) { throw 'Expected exactly one verified original desktop daemon' }
    $oldId = $daemons[0].ProcessId
    $oldParent = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $daemons[0].ParentProcessId)
    if ($oldParent -and $oldParent.Name -notlike 'explorer.exe') {
        Write-Output ('Original daemon owner is ' + $oldParent.Name + '; command line, windowless launcher and bootstrap all verified')
    }
    if (-not $oldParent) { Write-Output 'Original daemon parent already exited; command line and bootstrap verified' }
    $oldProcess = Get-Process -Id $oldId
    Write-Output ('Stopping verified original desktop daemon PID ' + $oldId)
    Stop-Process -Id $oldId
    if (-not $oldProcess.WaitForExit(5000)) { throw 'Original daemon did not exit' }
}

$installOk = $false
try {
    & $python 'tools\publish_deletion.py' install
    if ($LASTEXITCODE -ne 0) { throw 'Install failed; original files remain in place' }
    $installOk = $true
    Start-Daemon
    $boot = Wait-Service
    Start-Sleep -Milliseconds 500
    & $python 'tools\publish_deletion.py' verify
    if ($LASTEXITCODE -ne 0) { throw 'Verification failed after restart' }
    Assert-Daemon
    Write-Output 'Original 8766 windowless platform updated; database unchanged; no autostart/task/new URL.'
} catch {
    if (-not $installOk) {
        Write-Output ('Update failed before install: ' + $_.Exception.Message)
        try {
            $b = Invoke-RestMethod -Uri 'http://127.0.0.1:8766/api/bootstrap' -TimeoutSec 2
        } catch {
            Start-Daemon
            Wait-Service | Out-Null
            Write-Output 'Original service restarted after failed install.'
        }
    } else {
        Write-Output ('Update failed after install: ' + $_.Exception.Message)
    }
    throw
}
