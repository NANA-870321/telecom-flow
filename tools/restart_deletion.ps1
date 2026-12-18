$ErrorActionPreference = 'Stop'
$prod = 'D:\DSH_workspace\通信工程流程管理平台'
$python = 'D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\python.exe'
$pythonw = 'D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\pythonw.exe'
$launcher = Join-Path $prod 'desktop_launcher.pyw'
$bootstrap = Invoke-RestMethod -Uri 'http://127.0.0.1:8766/api/bootstrap' -TimeoutSec 5
if ($bootstrap.meta.db_path -ne (Join-Path $prod 'data\flow.sqlite3') -or $bootstrap.meta.schema_version -ne '5') { throw 'Refuse wrong database/schema' }
$daemons = @(Get-CimInstance Win32_Process -Filter "Name='pythonw.exe'" | Where-Object { $_.CommandLine -like ('*' + $launcher + '*') })
if ($daemons.Count -ne 1) { throw 'Expected exactly one verified original desktop daemon' }
$oldId = $daemons[0].ProcessId
$oldParent = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $daemons[0].ParentProcessId)
if ($oldParent -and $oldParent.Name -notlike 'explorer.exe') { throw 'Original daemon has unexpected owner; inspect before stopping' }
if (-not $oldParent) { Write-Output 'Original daemon parent already exited; command line and bootstrap verified' }
$shell = New-Object -ComObject Shell.Application
$window = @($shell.Windows()) | Where-Object { $_.FullName -like '*explorer.exe' -and $_.LocationURL -like '*DSH_workspace*' } | Select-Object -First 1
if (-not $window) { throw 'No existing remote Explorer automation window; no service stopped' }
$remoteShell = $window.Document.Application
$oldProcess = Get-Process -Id $oldId
Write-Output ('Stopping verified original desktop daemon PID ' + $oldId)
Stop-Process -Id $oldId
if (-not $oldProcess.WaitForExit(5000)) { throw 'Original daemon did not exit' }
$installOk = $false
try {
    & $python '.\tools\publish_deletion.py' install
    if ($LASTEXITCODE -ne 0) { throw 'Install failed; original files remain in place' }
    $installOk = $true
    $remoteShell.ShellExecute($pythonw, ('-B "' + $launcher + '"'), $prod, 'open', 1)
    $ready = @'
import runpy
from pathlib import Path
module = runpy.run_path(r'D:\DSH_workspace\通信工程流程管理平台\desktop_launcher.pyw', run_name='release_readiness_only')
module['wait_for_service'](Path(r'D:\DSH_workspace\通信工程流程管理平台'), timeout=20.0)
print('Original desktop service ready after deletion feature update')
'@
    & $python -B -c $ready
    if ($LASTEXITCODE -ne 0) { throw 'Restart readiness failed; inspect original platform logs' }
    & $python '.\tools\publish_deletion.py' verify
    if ($LASTEXITCODE -ne 0) { throw 'Verification failed; preserve all records and inspect differences' }
} catch {
    if (-not $installOk) {
        $remoteShell.ShellExecute($pythonw, ('-B "' + $launcher + '"'), $prod, 'open', 1)
        Start-Sleep -Seconds 3
    }
    throw
}
$new = @(Get-CimInstance Win32_Process -Filter "Name='pythonw.exe'" | Where-Object { $_.CommandLine -like ('*' + $launcher + '*') })
if ($new.Count -ne 1) { throw 'Unexpected number of new desktop launchers; inspect without killing unknown processes' }
$parent = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $new[0].ParentProcessId)
if ($parent.Name -notlike 'explorer.exe') { throw 'Restart did not use existing Explorer owner' }
if ((Get-Process -Id $new[0].ProcessId).MainWindowHandle -ne 0) { throw 'Background process unexpectedly owns a top-level window' }
$new | Select-Object ProcessId, ParentProcessId, Name, CommandLine | ConvertTo-Json
Write-Output 'Original8766 desktop-owned windowless platform updated; database unchanged; no autostart/task/new URL.'
