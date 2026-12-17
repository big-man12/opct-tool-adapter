# Windows 공통 실행기: node 를 찾아 bin\adapter.mjs 에 명령을 넘김
#   사용: run.ps1 <start|install|uninstall|check|status> [인자...]
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location -LiteralPath $Root

function Find-Node {
  $cands = New-Object System.Collections.Generic.List[string]
  $sys = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($sys) { $cands.Add($sys.Source) }
  foreach ($base in @("$env:LOCALAPPDATA\Programs\OPCT", "$env:ProgramFiles\OPCT", "${env:ProgramFiles(x86)}\OPCT")) {
    if ($base) { $cands.Add((Join-Path $base 'node\node.exe')) }
  }
  foreach ($k in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')) {
    Get-ItemProperty $k -ErrorAction SilentlyContinue |
      Where-Object { $_.DisplayName -match 'OPCT' -and $_.InstallLocation } |
      ForEach-Object { $cands.Add((Join-Path $_.InstallLocation.TrimEnd('\') 'node\node.exe')) }
  }
  foreach ($c in $cands) {
    if (-not $c -or -not (Test-Path -LiteralPath $c)) { continue }
    try { $v = (& $c -v) 2>$null } catch { continue }
    if ("$v" -match '^v(\d+)\.' -and [int]$Matches[1] -ge 20) { return $c }
  }
  return $null
}

$node = Find-Node
if (-not $node) {
  Write-Host '[주의] Node.js 20 이상을 찾지 못했습니다.' -ForegroundColor Yellow
  Write-Host '  winget install OpenJS.NodeJS.LTS  로 설치하거나, Windows용 OPCT 앱을 설치하세요.'
  exit 1
}
$rest = @()
foreach ($a in $args) { $rest += "$a" }
& $node (Join-Path $Root 'bin\adapter.mjs') @rest
exit $LASTEXITCODE
