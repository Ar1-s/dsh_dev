# Throwaway: one bounded Office smoke. Exit 75 on host memory pressure.
$ErrorActionPreference = 'Stop'
$image = 'sha256:2a8ec0fe5710235edc712f93ed4bccffdcc0f6ea3dcea1b3a1238535dfc765c4'
$probe = Join-Path $PSScriptRoot 'acp-office-smoke.mjs'
$font = (Get-Item -LiteralPath (Join-Path $env:WINDIR 'Fonts/arial.ttf')).FullName
$name = 'dsh-issue83-office-' + [guid]::NewGuid().ToString('N').Substring(0,8)
$floor = 393216 # 384 MiB emergency stop, before Windows reaches zero
function FreeKiB { (Get-CimInstance Win32_OperatingSystem -Property FreePhysicalMemory).FreePhysicalMemory }
$free = FreeKiB
Write-Host "Windows available at start: $free KiB"
if (-not $free -or $free -le $floor) { Write-Host 'Emergency floor already reached; not starting.'; exit 75 }
$id = docker create --pull never --name $name --network none --memory 512m --memory-swap 640m --cpus 1 --pids-limit 64 --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --mount "type=bind,source=$probe,target=/probe.mjs,readonly" --mount "type=bind,source=$font,target=/issue83-fonts/arial.ttf,readonly" --entrypoint timeout $image 50s node /probe.mjs
if ($LASTEXITCODE -ne 0 -or $id -notmatch '^[a-f0-9]{64}$') { throw 'Did not get a verified experiment container ID.' }
$min = $free
$result = 1
try {
    docker start $id | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Container did not start.' }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $stoppedEarly = $false
    while ($true) {
        $state = docker inspect --format '{{.State.Status}}' $id
        if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect experiment container.' }
        $free = FreeKiB
        if ($free -and $free -lt $min) { $min = $free }
        if ($state -ne 'running') { break }
        if (-not $free -or $free -le $floor -or $clock.Elapsed.TotalSeconds -ge 55) {
            Write-Host "Watchdog stop at $free KiB, elapsed $($clock.Elapsed.TotalSeconds)s."
            docker kill $id | Out-Null
            $stoppedEarly = $true
            break
        }
        Start-Sleep -Milliseconds 300
    }
    $stateJson = docker inspect --format '{{json .State}}' $id
    if ($LASTEXITCODE -ne 0) { throw 'Cannot read experiment status.' }
    docker logs $id
    $status = $stateJson | ConvertFrom-Json
    Write-Host "Exit=$($status.ExitCode) OOMKilled=$($status.OOMKilled) Windows sampled minimum=$min KiB"
    if ($stoppedEarly) { $result = 75 } else { $result = $status.ExitCode }
} finally {
    docker rm -f $id | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Warning "Could not clean up experiment container $name ($id)."; $result = 1 }
}
exit $result
