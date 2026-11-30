#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root

$pidFile = Join-Path $root 'runtime\gateway.pid'
if (Test-Path $pidFile) {
  $gatewayPid = Get-Content $pidFile -ErrorAction SilentlyContinue
  if ($gatewayPid) { Stop-Process -Id ([int]$gatewayPid) -Force -ErrorAction SilentlyContinue }
  Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}

docker compose -f (Join-Path $root 'compose.yml') down -v --remove-orphans
Write-Host 'stopped'
