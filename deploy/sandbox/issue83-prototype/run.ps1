# THROWAWAY: read-only preflight before one offline lifecycle probe.
$ErrorActionPreference = 'Stop'
$image = 'sha256:2a8ec0fe5710235edc712f93ed4bccffdcc0f6ea3dcea1b3a1238535dfc765c4'
$name = 'dsh-issue83-acp-lifecycle'
$probe = Join-Path $PSScriptRoot 'acp-lifecycle.mjs'
$docker = docker info --format '{{.OSType}} {{.Architecture}} {{.CgroupVersion}}'
if ($LASTEXITCODE -ne 0 -or $docker -ne 'linux x86_64 2') { throw 'Docker Linux x86_64 with cgroup v2 required.' }
$free = (Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory
# Leave 1 GiB for Windows even if the container consumes its entire 256 MiB cap.
if (-not $free -or $free -lt 1310720) {
    Write-Host "NOT RUN: host available $free KiB, require 1310720 KiB (1.25 GiB)."
    exit 2
}
docker run --rm --pull never --name $name --network none --memory 256m --memory-swap 256m --cpus 1 --pids-limit 64 --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --mount "type=bind,source=$probe,target=/probe.mjs,readonly" --entrypoint timeout $image 55s node /probe.mjs
$probeExit = $LASTEXITCODE
$after = (Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory
Write-Host "Host available before/after: $free / $after KiB."
exit $probeExit
