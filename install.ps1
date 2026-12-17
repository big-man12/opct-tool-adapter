# opct-tool-adapter one-line installer / updater (Windows PowerShell)
#   irm https://raw.githubusercontent.com/big-man12/opct-tool-adapter/main/install.ps1 | iex
# Install folder: %LOCALAPPDATA%\opct-tool-adapter (override with OPCT_ADAPTER_DIR)
# NOTE: keep this file ASCII-only and without BOM so "irm | iex" works on every PowerShell version.
$ErrorActionPreference = 'Stop'
$repo = if ($env:OPCT_ADAPTER_REPO) { $env:OPCT_ADAPTER_REPO } else { 'big-man12/opct-tool-adapter' }
$dest = if ($env:OPCT_ADAPTER_DIR) { $env:OPCT_ADAPTER_DIR } else { Join-Path $env:LOCALAPPDATA 'opct-tool-adapter' }
$url = "https://github.com/$repo/archive/refs/heads/main.zip"
$zip = Join-Path $env:TEMP 'opct-tool-adapter.zip'
$tmp = Join-Path $env:TEMP ('opct-tool-adapter-' + [guid]::NewGuid().ToString('N'))

Write-Host ">> Downloading: $url"
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
$inner = Get-ChildItem -LiteralPath $tmp -Directory | Select-Object -First 1
New-Item -ItemType Directory -Force -Path $dest | Out-Null
Copy-Item -Path (Join-Path $inner.FullName '*') -Destination $dest -Recurse -Force
Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
Get-ChildItem -LiteralPath $dest -Recurse | Unblock-File -ErrorAction SilentlyContinue

Write-Host ">> Installed to: $dest"
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $dest 'scripts\windows\run.ps1') install
