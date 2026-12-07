# #36 prototype teardown. ONLY dsh-life-* resources are touched.
# Volumes are kept by default (data retention); -Purge removes dsh-life-* volumes.
param([switch]$Purge)
$root = $PSScriptRoot
foreach ($name in 'gateway', 'provisioner') {
  $pidFile = Join-Path $root "runtime\$name.pid"
  if (Test-Path $pidFile) {
    $procId = (Get-Content $pidFile -Raw).Trim()
    Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    Remove-Item $pidFile
  }
}
docker compose -f (Join-Path $root 'compose.edge.yml') down --remove-orphans
$containers = docker ps -a --filter 'name=dsh-life-' --format '{{.Names}}'
foreach ($c in $containers) { if ($c) { docker rm -f $c } }
docker network rm dsh-life-net 2>$null
if ($Purge) {
  $vols = docker volume ls --filter 'name=dsh-life-' -q
  foreach ($v in $vols) { if ($v) { docker volume rm $v } }
  Write-Host 'purged dsh-life-* volumes'
} else {
  Write-Host 'volumes kept (data retention); use -Purge to remove dsh-life-* volumes'
}
