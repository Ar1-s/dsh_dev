[CmdletBinding()]
param(
    [string]$BackupRoot = (Join-Path $env:LOCALAPPDATA 'DSH-v1.5\backup'),
    [string]$ProfileDirectory = $(if ($env:DSH_HOME) { Join-Path $env:DSH_HOME 'profiles\desktop' } else { Join-Path $env:USERPROFILE '.dsh\profiles\desktop' }),
    [string]$Backup = '',
    [string]$AppProcessName = 'DeepSeek Harness',
    [switch]$List
)

$ErrorActionPreference = 'Stop'
$configFiles = @('package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-workspace.yaml')
$laserRelative = 'node_modules\@local\dsh-laser-report'

function Show-Backups {
    param([string]$Root)
    Write-Output '可用的 profile 配置备份：'
    Write-Output ''
    $directories = @(Get-ChildItem -LiteralPath $Root -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^profile-\d{8}-\d{6}(-\d+)?$' } |
        Sort-Object Name -Descending)
    if ($directories.Count -eq 0) {
        Write-Output '  （没有找到 profile-<时间> 形式的备份）'
        return
    }
    foreach ($directory in $directories) {
        $fileCount = @(Get-ChildItem -LiteralPath $directory.FullName -File -ErrorAction SilentlyContinue).Count
        Write-Output ('  ' + $directory.Name + '  (' + $fileCount + ' 个配置文件)')
    }
    Write-Output ''
    Write-Output '恢复命令示例：'
    Write-Output ('  powershell -NoProfile -ExecutionPolicy Bypass -File .\restore-profile.ps1 -Backup ' + $directories[0].Name)
}

if (-not (Test-Path -LiteralPath $BackupRoot -PathType Container)) {
    [Console]::Error.WriteLine('备份目录不存在：' + $BackupRoot)
    exit 2
}

if ($List -or $Backup -eq '') {
    Show-Backups -Root $BackupRoot
    exit 0
}

if ($Backup -notmatch '^profile-\d{8}-\d{6}(-\d+)?$') {
    [Console]::Error.WriteLine('备份名称格式不正确，应为 profile-<时间>（可用 -List 查看）')
    exit 2
}

$resolvedRoot = [System.IO.Path]::GetFullPath($BackupRoot).TrimEnd('\')
$backupPath = [System.IO.Path]::GetFullPath((Join-Path $resolvedRoot $Backup))
$prefix = $resolvedRoot + '\'
if (-not $backupPath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    [Console]::Error.WriteLine('备份路径越界，已停止')
    exit 2
}
if (-not (Test-Path -LiteralPath $backupPath -PathType Container)) {
    [Console]::Error.WriteLine('备份不存在：' + $Backup)
    exit 2
}

$running = @(Get-Process -Name $AppProcessName -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
    [Console]::Error.WriteLine('DeepSeek Harness 正在运行（进程 ' + $AppProcessName + '）。请先完全退出应用再恢复配置。')
    exit 2
}

Write-Output ('准备从备份恢复：' + $Backup)
Write-Output ('目标 profile：' + $ProfileDirectory)
Write-Output ''

if (-not (Test-Path -LiteralPath $ProfileDirectory -PathType Container)) {
    New-Item -ItemType Directory -Path $ProfileDirectory -Force | Out-Null
}

$restored = New-Object System.Collections.Generic.List[string]
$missing = New-Object System.Collections.Generic.List[string]
foreach ($name in $configFiles) {
    $source = Join-Path $backupPath $name
    if (Test-Path -LiteralPath $source -PathType Leaf) {
        Copy-Item -LiteralPath $source -Destination (Join-Path $ProfileDirectory $name) -Force
        $restored.Add($name) | Out-Null
    } else {
        $missing.Add($name) | Out-Null
    }
}

function Copy-DirectoryContents {
    param([string]$Source, [string]$Target)
    New-Item -ItemType Directory -Path $Target -Force | Out-Null
    foreach ($child in Get-ChildItem -LiteralPath $Source -Force) {
        $childTarget = Join-Path $Target $child.Name
        if ($child.PSIsContainer) {
            Copy-DirectoryContents -Source $child.FullName -Target $childTarget
        } else {
            Copy-Item -LiteralPath $child.FullName -Destination $childTarget -Force
        }
    }
}

$laserSource = Join-Path $backupPath $laserRelative
$laserRestored = $false
if (Test-Path -LiteralPath $laserSource -PathType Container) {
    $laserTarget = Join-Path $ProfileDirectory $laserRelative
    Copy-DirectoryContents -Source $laserSource -Target $laserTarget
    $laserRestored = $true
}

if ($restored.Count -eq 0 -and -not $laserRestored) {
    [Console]::Error.WriteLine('备份中没有可恢复的 profile 文件，未做任何修改')
    exit 3
}

Write-Output ('已恢复配置文件：' + ($(if ($restored.Count -gt 0) { $restored -join ', ' } else { '无' })))
if ($missing.Count -gt 0) {
    Write-Output ('备份中缺少（保持现状）：' + ($missing -join ', '))
}
if ($laserRestored) {
    Write-Output '已恢复内部激光插件目录。'
} else {
    Write-Output '备份中没有内部激光插件目录（保持现状）。'
}
Write-Output ''
Write-Output '凭据、会话、工作区和附件均未改动。请重新启动 DeepSeek Harness 并检查配置。'
exit 0
