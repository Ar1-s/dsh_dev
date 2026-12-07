# #36 prototype: bring up edge + provisioner + alice/bob + gateway.
# Requires: Docker engine running, Node 22+ (set DSH_NODE if node is not on PATH).
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$node = if ($env:DSH_NODE) { $env:DSH_NODE } else { (Get-Command node -ErrorAction SilentlyContinue).Source }
if (-not $node) { throw 'node not found; set DSH_NODE to a Node 22+ executable' }
New-Item -ItemType Directory -Force -Path (Join-Path $root 'runtime') | Out-Null

function Stop-Stale([string]$pidFile) {
  if (Test-Path $pidFile) {
    $old = (Get-Content $pidFile -Raw).Trim()
    if ($old -and (Get-Process -Id $old -ErrorAction SilentlyContinue)) {
      Stop-Process -Id $old -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 500
    }
    Remove-Item $pidFile -Force
  }
}
Stop-Stale (Join-Path $root 'runtime\provisioner.pid')
Stop-Stale (Join-Path $root 'runtime\gateway.pid')

docker compose -f (Join-Path $root 'compose.edge.yml') up -d --wait
if ($LASTEXITCODE -ne 0) { throw 'edge compose up failed' }

$p = Start-Process -FilePath $node -ArgumentList 'provisioner.mjs' -WorkingDirectory $root -RedirectStandardOutput (Join-Path $root 'runtime\provisioner.log') -RedirectStandardError (Join-Path $root 'runtime\provisioner.err.log') -PassThru -WindowStyle Hidden
$p.Id | Set-Content (Join-Path $root 'runtime\provisioner.pid')

$deadline = (Get-Date).AddSeconds(30)
$up = $false
while ((Get-Date) -lt $deadline) {
  try { Invoke-RestMethod 'http://127.0.0.1:38099/health' | Out-Null; $up = $true; break } catch { Start-Sleep -Milliseconds 500 }
}
if (-not $up) { throw 'provisioner did not come up; see runtime/provisioner.err.log' }
if ($p.HasExited) { throw 'provisioner exited immediately (port conflict?); see runtime/provisioner.err.log' }

$token = (Get-Content (Join-Path $root 'runtime\provisioner.token') -Raw).Trim()
$headers = @{ 'X-Provisioner-Token' = $token }
$existing = (Invoke-RestMethod 'http://127.0.0.1:38099/instances' -Headers $headers).instances
foreach ($u in @(@{ user = 'alice'; role = 'admin' }, @{ user = 'bob'; role = 'user' })) {
  $inst = $existing.($u.user)
  if (-not $inst) {
    Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:38099/instances' -Headers $headers -ContentType 'application/json' -Body ($u | ConvertTo-Json) | Out-Null
  } elseif ($inst.state -eq 'destroyed') {
    Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:38099/instances/$($u.user)/rebuild" -Headers $headers -ContentType 'application/json' -Body '{}' | Out-Null
  } elseif ($inst.state -ne 'running') {
    Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:38099/instances/$($u.user)/start" -Headers $headers -ContentType 'application/json' -Body '{}' | Out-Null
  }
}

$g = Start-Process -FilePath $node -ArgumentList 'gateway/server.mjs' -WorkingDirectory $root -RedirectStandardOutput (Join-Path $root 'runtime\gateway.log') -RedirectStandardError (Join-Path $root 'runtime\gateway.err.log') -PassThru -WindowStyle Hidden
$g.Id | Set-Content (Join-Path $root 'runtime\gateway.pid')
$deadline = (Get-Date).AddSeconds(20)
$up = $false
while ((Get-Date) -lt $deadline) {
  try { Invoke-RestMethod 'http://127.0.0.1:38090/health' | Out-Null; $up = $true; break } catch { Start-Sleep -Milliseconds 500 }
}
if (-not $up) { throw 'gateway did not come up; see runtime/gateway.err.log' }
if ($g.HasExited) { throw 'gateway exited immediately (port conflict?); see runtime/gateway.err.log' }
Write-Host 'gateway:     http://127.0.0.1:38090  (alice/alice-password admin, bob/bob-password user)'
Write-Host 'provisioner: http://127.0.0.1:38099  (token: runtime/provisioner.token)'
