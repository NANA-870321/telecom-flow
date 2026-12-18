$ErrorActionPreference='Continue'
if(-not $env:EXPECTED_BROWSER){ $env:EXPECTED_BROWSER='62181b88-c18d-4787-a245-82599dac9fd7' }
$node='D:\DSH_data\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe'
$tests = Get-ChildItem (Join-Path $PSScriptRoot '..\tests\browser_*.mjs') |
  Where-Object { $_.Name -notmatch 'production' -and $_.Name -ne 'browser_materials.mjs' -and $_.Name -ne 'browser_material_ledger.mjs' } |
  Sort-Object Name
$fail=@()
foreach($t in $tests){
  $out = & $node $t.FullName 2>&1 | Out-String
  $code=$LASTEXITCODE
  $logDir = Join-Path $PSScriptRoot '..\test-artifacts\suite-logs'
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  $out | Set-Content -Path (Join-Path $logDir ($t.BaseName + '.log')) -Encoding utf8
  if($code -eq 0){ Write-Output "PASS $($t.Name)" } else { $fail+=$t.Name; Write-Output "FAIL $($t.Name) (exit $code)"; Write-Output ($out.Substring(0,[Math]::Min(1200,$out.Length))) }
}
Write-Output "=== RESULT: $($tests.Count) tests, $($fail.Count) failed ==="
if($fail){ Write-Output ("FAILED: " + ($fail -join ', ')) ; exit 1 }
exit 0
