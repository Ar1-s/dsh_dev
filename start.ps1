#Requires -Version 5.1
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root

$node = $env:DSH_NODE
if (-not $node) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $node = $cmd.Source }
}
if (-not $node) {
  throw 'node not found: put node on PATH or set DSH_NODE to the bundled node.exe'
}

New-Item -ItemType Directory -Force -Path (Join-Path $root 'runtime\tokens') | Out-Null

Write-Host 'starting alice/bob DSH + caddy edge...'
docker compose -f (Join-Path $root 'compose.yml') up -d --wait

function Wait-Token([string]$name) {
  for ($i = 0; $i -lt 120; $i++) {
    $log = (docker logs "dsh-proto-$name" 2>&1 | Out-String)
    $match = [regex]::Match($log, 'token=([A-Za-z0-9_\-]+)')
    if ($match.Success) { return $match.Groups[1].Value }
    Start-Sleep -Seconds 1
  }
  throw "token not found for $name; inspect: docker logs dsh-proto-$name"
}

foreach ($name in @('alice', 'bob')) {
  $token = Wait-Token $name
  Set-Content -NoNewline -Path (Join-Path $root "runtime\tokens\$name.token") -Value $token
  Write-Host "token ready: $name"
}

# Caddy may start a moment after the DSH healthchecks.
for ($i = 0; $i -lt 30; $i++) {
  try {
    $probe = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:38091/manifest.webmanifest' -TimeoutSec 2
    if ($probe.StatusCode -eq 200) { break }
  } catch {}
  Start-Sleep -Seconds 1
}

$pidFile = Join-Path $root 'runtime\gateway.pid'
if (Test-Path $pidFile) {
  $old = Get-Content $pidFile -ErrorAction SilentlyContinue
  if ($old) { Stop-Process -Id ([int]$old) -Force -ErrorAction SilentlyContinue }
  Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}

$outLog = Join-Path $root 'runtime\gateway.log'
$errLog = Join-Path $root 'runtime\gateway.err.log'
$process = Start-Process -FilePath $node `
  -ArgumentList @('gateway/server.mjs') `
  -WorkingDirectory $root `
  -RedirectStandardOutput $outLog `
  -RedirectStandardError $errLog `
  -WindowStyle Hidden `
  -PassThru
Set-Content -Path $pidFile -Value $process.Id

$ready = $false
for ($i = 0; $i -lt 30; $i++) {
  try {
    $health = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:38090/health' -TimeoutSec 2
    if ($health.StatusCode -eq 200) { $ready = $true; break }
  } catch {}
  Start-Sleep -Milliseconds 500
}
if (-not $ready) { throw 'gateway did not become healthy; see runtime/gateway.err.log' }

Write-Host ''
Write-Host 'platform: http://127.0.0.1:38090/'
Write-Host 'alice / alice-password  -> 38091 (管理员)'
Write-Host 'bob   / bob-password    -> 38092 (普通用户)'
Write-Host 'run test: node test.mjs'
