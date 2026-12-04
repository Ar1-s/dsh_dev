#requires -Version 5.1
<#
DSH v1.5 干净机验收向导（Windows PowerShell 5.1）
用途：引导验收人完成 #56 的人工步骤，保存证据，生成回填评论草稿。
不读取、不保存 API Key；Key 只在应用界面输入。
- 默认只读检查 + 可选启动应用；安装/卸载/重装由验收人确认后执行。
- 所有结果写入证据目录，最后生成 report/summary.md 与 report/comments.md。
#>
[CmdletBinding()]
param(
    [string]$PackageRoot = '',
    [string]$EvidenceRoot = '',
    [string]$ExpectedSumsHash = '38CB40B9CF0DE309E6127AE2EC7B390284DC97FE7EEB61A334F267339F788B63'
)

$ErrorActionPreference = 'Stop'
$script:Results = @()
$script:TotalStages = 10
$script:InstallRoot = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'
$script:StateRoot = Join-Path $env:LOCALAPPDATA 'DSH-v1.5'
$script:DshHome = if ([string]::IsNullOrWhiteSpace($env:DSH_HOME)) { Join-Path $env:USERPROFILE '.dsh' } else { $env:DSH_HOME }
$script:AppUrl = 'http://127.0.0.1:52311'
$script:PackageRoot = ''
$script:EvidenceRoot = ''
$script:ResultsPath = ''
$script:Version = $null
$script:ToolPaths = @{}
$script:Python = ''
$script:DshCli = ''
$script:CleanEnv = $false

function Get-Sha256 {
    param([string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToUpperInvariant()
}

function Read-Text {
    param([string]$Path)
    return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8)
}

function Write-Evidence {
    param([string]$RelativePath, [string]$Text)
    if ([string]::IsNullOrWhiteSpace($script:EvidenceRoot)) { throw '证据目录尚未初始化' }
    $full = Join-Path $script:EvidenceRoot $RelativePath
    $dir = Split-Path -Parent $full
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    Set-Content -LiteralPath $full -Value $Text -Encoding UTF8
    return $full
}

function Add-Result {
    param([string]$Id, [string]$Status, [string]$Evidence = '', [string]$Notes = '')
    $script:Results += [pscustomobject]@{ Id = $Id; Status = $Status; Evidence = $Evidence; Notes = $Notes }
    $color = 'Gray'
    if ($Status -eq 'PASS') { $color = 'Green' }
    elseif ($Status -eq 'FAIL') { $color = 'Red' }
    elseif ($Status -eq 'HUMAN') { $color = 'Yellow' }
    elseif ($Status -eq 'SKIP') { $color = 'DarkYellow' }
    elseif ($Status -eq 'UNVERIFIED') { $color = 'Magenta' }
    Write-Host ('  [' + $Status + '] ' + $Id + ' ' + $Notes) -ForegroundColor $color
}

function Save-Results {
    if ([string]::IsNullOrWhiteSpace($script:EvidenceRoot)) { return }
    $report = Join-Path $script:EvidenceRoot 'report'
    if (-not (Test-Path -LiteralPath $report)) { New-Item -ItemType Directory -Path $report -Force | Out-Null }
    $rows = @($script:Results | ForEach-Object {
        [pscustomobject]@{ id = $_.Id; status = $_.Status; evidence = $_.Evidence; notes = $_.Notes }
    })
    $rows | Export-Csv -LiteralPath (Join-Path $report 'results.csv') -NoTypeInformation -Encoding UTF8
    $obj = [pscustomobject]@{
        generatedAt = (Get-Date).ToString('s')
        packageRoot = $script:PackageRoot
        evidenceRoot = $script:EvidenceRoot
        results = $rows
    }
    $obj | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $report 'results.json') -Encoding UTF8

    $counts = @{}
    foreach ($r in $script:Results) {
        if ($counts.ContainsKey($r.Status)) { $counts[$r.Status]++ } else { $counts[$r.Status] = 1 }
    }
    $md = New-Object System.Collections.Generic.List[string]
    $md.Add('# DSH v1.5 干净机验收结果（向导生成）')
    $md.Add('')
    $md.Add('- 生成时间：' + (Get-Date).ToString('s'))
    $md.Add('- 发行包：' + $script:PackageRoot)
    $md.Add('- 证据目录：' + $script:EvidenceRoot)
    $md.Add('- 统计：' + (($counts.GetEnumerator() | Sort-Object Name | ForEach-Object { $_.Key + '=' + $_.Value }) -join '，'))
    $md.Add('')
    $md.Add('| 编号 | 状态 | 证据 | 说明 |')
    $md.Add('| --- | --- | --- | --- |')
    foreach ($r in $script:Results) {
        $notes = ([string]$r.Notes).Replace('|', '/')
        $md.Add('| ' + $r.Id + ' | ' + $r.Status + ' | ' + $r.Evidence + ' | ' + $notes + ' |')
    }
    $md.Add('')
    $md.Add('状态含义：PASS=通过；FAIL=失败；HUMAN=待人确认；SKIP=未执行；UNVERIFIED=无法验证。')
    $md | Set-Content -LiteralPath (Join-Path $report 'summary.md') -Encoding UTF8
    $script:ResultsPath = Join-Path $report 'summary.md'
}

function Show-Stage {
    param([int]$Id, [string]$Title, [string]$Intro)
    Clear-Host
    Write-Host ''
    Write-Host ('== 阶段 ' + ($Id + 1) + '/' + $script:TotalStages + '：' + $Title + ' ==') -ForegroundColor Cyan
    Write-Host $Intro
    Write-Host ''
}

function Ask-YesNo {
    param([string]$Prompt)
    while ($true) {
        $v = Read-Host -Prompt ('  ' + $Prompt + ' [y/N]')
        $v = ([string]$v).Trim().ToLowerInvariant()
        if ($v -eq 'y' -or $v -eq 'yes' -or $v -eq '是') { return $true }
        if ($v -eq '' -or $v -eq 'n' -or $v -eq 'no' -or $v -eq '否') { return $false }
        Write-Host '  请输入 y 或 n。' -ForegroundColor Yellow
    }
}

function Ask-Text {
    param([string]$Prompt, [string]$Default = '')
    if ([string]::IsNullOrWhiteSpace($Default)) {
        $v = Read-Host -Prompt ('  ' + $Prompt)
    } else {
        $v = Read-Host -Prompt ('  ' + $Prompt + ' [' + $Default + ']')
    }
    if ([string]::IsNullOrWhiteSpace($v)) { return $Default }
    return ([string]$v).Trim()
}

function Ask-Choice {
    param([string]$Prompt, [string[]]$Choices, [string]$Default)
    while ($true) {
        $v = Ask-Text ($Prompt + '（' + ($Choices -join ' / ') + '）') $Default
        if ($Choices -contains $v) { return $v }
        Write-Host '  请选择：' + ($Choices -join ' / ') -ForegroundColor Yellow
    }
}

function Open-Url {
    param([string]$Url)
    try { Start-Process $Url | Out-Null } catch { Write-Host ('无法打开浏览器：' + $Url) -ForegroundColor Yellow }
}

function Open-Folder {
    param([string]$Path)
    try { Start-Process explorer.exe -ArgumentList $Path | Out-Null } catch { }
}

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Find-LatestInstallLog {
    $dir = Join-Path $script:StateRoot 'logs'
    if (-not (Test-Path -LiteralPath $dir)) { return '' }
    $log = Get-ChildItem -LiteralPath $dir -Filter 'install-*.log' -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($log) { return $log.FullName }
    return ''
}

function Find-Shortcut {
    $startMenu = [Environment]::GetFolderPath('Programs')
    $desktop = [Environment]::GetFolderPath('Desktop')
    $roots = @($startMenu, $desktop) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    foreach ($root in $roots) {
        $hit = Get-ChildItem -LiteralPath $root -Filter '*DSH*1.5*.lnk' -File -Recurse -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($hit) { return $hit.FullName }
    }
    return ''
}

function Get-ShortcutTarget {
    param([string]$Path)
    try {
        $w = New-Object -ComObject WScript.Shell
        $s = $w.CreateShortcut($Path)
        $target = $s.TargetPath
        [Runtime.InteropServices.Marshal]::ReleaseComObject($s) | Out-Null
        [Runtime.InteropServices.Marshal]::ReleaseComObject($w) | Out-Null
        return $target
    } catch { return '' }
}

function Ask-Screenshot {
    param([string]$FileName, [string]$Instruction)
    Write-Host ''
    Write-Host $Instruction -ForegroundColor Yellow
    Write-Host ('  保存到：' + (Join-Path $script:EvidenceRoot ('screenshots\' + $FileName))) -ForegroundColor Yellow
    Open-Folder (Join-Path $script:EvidenceRoot 'screenshots')
    if (Ask-YesNo ('截图 ' + $FileName + ' 已保存？')) {
        $path = Join-Path $script:EvidenceRoot ('screenshots\' + $FileName)
        if (Test-Path -LiteralPath $path -PathType Leaf) {
            if ((Get-Item -LiteralPath $path).Length -gt 0) { return $path }
        }
        Write-Host ('  没找到非空的 ' + $path + '，请确认文件名。') -ForegroundColor Red
    }
    return ''
}

function Invoke-Capture {
    param([string]$FilePath, [string[]]$Arguments, [string]$OutputFile)
    $text = ''
    $code = $null
    try {
        $text = (& $FilePath @Arguments 2>&1 | Out-String)
        $code = $LASTEXITCODE
    } catch {
        $text = [string]$_.Exception.Message
        $code = 1
    }
    if (-not [string]::IsNullOrWhiteSpace($OutputFile)) {
        Write-Evidence $OutputFile $text | Out-Null
    }
    return [pscustomobject]@{ code = $code; text = $text }
}

function Pause-Stage {
    Save-Results
    Write-Host ''
    if (-not (Ask-YesNo '本阶段完成，继续下一阶段？')) { throw '用户中止向导' }
}

# ---------------------------------------------------------------------------
# 阶段 0：环境与路径
# ---------------------------------------------------------------------------
Show-Stage 0 '准备：干净机、发行包、证据目录' '本阶段只收集环境信息。请确认这是普通用户、未安装过 DSH 的目标机。'
Write-Host '本向导不会读取或保存 API Key；Key 只在应用界面输入。' -ForegroundColor Green
$isAdmin = Test-Admin
if ($isAdmin) { Write-Host '当前进程是管理员；验收要求普通用户，最终只能写“仅内部试用”。' -ForegroundColor Red }

$pkg = $PackageRoot
if ([string]::IsNullOrWhiteSpace($pkg)) {
    if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'version.json') -PathType Leaf) {
        $pkg = $PSScriptRoot
    } else {
        $pkg = Ask-Text '发行包目录（DSH-v1.5 文件夹）' (Get-Location).Path
    }
}
$pkg = (Resolve-Path -LiteralPath $pkg).Path
$script:PackageRoot = $pkg
foreach ($name in @('version.json', 'sha256sums.txt', 'check-install.ps1', 'official', 'payload')) {
    if (-not (Test-Path -LiteralPath (Join-Path $pkg $name))) { throw ('发行包缺少 ' + $name + '：' + $pkg) }
}

$ev = $EvidenceRoot
if ([string]::IsNullOrWhiteSpace($ev)) {
    $defaultEv = Join-Path $PSScriptRoot ('evidence-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    $ev = Ask-Text '证据目录（不存在会创建，建议放在发行包外）' $defaultEv
}
if (-not (Test-Path -LiteralPath $ev)) { New-Item -ItemType Directory -Path $ev -Force | Out-Null }
$script:EvidenceRoot = (Resolve-Path -LiteralPath $ev).Path
foreach ($sub in @('screenshots', 'logs', 'config', 'package', 'install', 'report')) {
    $dir = Join-Path $script:EvidenceRoot $sub
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
}

$envLines = New-Object System.Collections.Generic.List[string]
$envLines.Add('DSH v1.5 clean-machine acceptance environment')
$envLines.Add('date=' + (Get-Date).ToString('s'))
$envLines.Add('computer=' + $env:COMPUTERNAME)
$envLines.Add('user=' + $env:USERNAME)
$envLines.Add('admin=' + $isAdmin)
$envLines.Add('ps=' + $PSVersionTable.PSVersion.ToString())
$envLines.Add('arch=' + $env:PROCESSOR_ARCHITECTURE)
$envLines.Add('package=' + $script:PackageRoot)
$envLines.Add('evidence=' + $script:EvidenceRoot)
$envLines.Add('installRoot=' + $script:InstallRoot)
$envLines.Add('stateRoot=' + $script:StateRoot)
$envLines.Add('dshHome=' + $script:DshHome)
try {
    $os = Get-CimInstance Win32_OperatingSystem
    $envLines.Add('os=' + ([string]$os.Caption).Trim())
    $envLines.Add('osVersion=' + ([string]$os.Version).Trim())
    $envLines.Add('osBuild=' + ([string]$os.BuildNumber).Trim())
} catch {
    $envLines.Add('os=' + [Environment]::OSVersion.VersionString)
}
$envLines.Add('dshHomeExists=' + (Test-Path -LiteralPath $script:DshHome))
$envLines.Add('appInstalled=' + (Test-Path -LiteralPath (Join-Path $script:InstallRoot 'DeepSeek Harness.exe')))

foreach ($cmd in @('node', 'python', 'python3', 'docker', 'wsl')) {
    $found = Get-Command $cmd -ErrorAction SilentlyContinue
    if ($found) {
        $envLines.Add('cmd_' + $cmd + '=' + $found.Source)
        $script:ToolPaths[$cmd] = $found.Source
    } else {
        $envLines.Add('cmd_' + $cmd + '=absent')
    }
}
$envLines.Add('cleanMachine=' + (($script:ToolPaths.Count -eq 0) -and (-not $isAdmin) -and (-not (Test-Path -LiteralPath $script:DshHome)) -and (-not (Test-Path -LiteralPath (Join-Path $script:InstallRoot 'DeepSeek Harness.exe')))))
Write-Evidence 'environment.txt' ($envLines -join [Environment]::NewLine) | Out-Null

$script:CleanEnv = ((($script:ToolPaths.Count -eq 0) -and (-not $isAdmin)) -and (-not (Test-Path -LiteralPath $script:DshHome)) -and (-not (Test-Path -LiteralPath (Join-Path $script:InstallRoot 'DeepSeek Harness.exe'))))
if ($script:CleanEnv) {
    Add-Result 'ENV' 'PASS' 'environment.txt' '普通用户、无开发工具、无既有 DSH 安装或 .dsh'
} else {
    Add-Result 'ENV' 'FAIL' 'environment.txt' '非干净机（管理员/开发工具/既有安装或 .dsh）；最终结论只能写“仅内部试用”'
}

Write-Host ''
Write-Host '证据目录已创建：' -NoNewline
Write-Host $script:EvidenceRoot -ForegroundColor Green
Pause-Stage

# ---------------------------------------------------------------------------
# 阶段 1：包完整性校验
# ---------------------------------------------------------------------------
Show-Stage 1 '包完整性：锚点与 sha256sums' '先核对 sha256sums.txt 自身，再逐项核对包内文件。整个过程只读。'
$sumsPath = Join-Path $script:PackageRoot 'sha256sums.txt'
$expect = Ask-Text 'sha256sums.txt 的 SHA-256（来自另一下载/复核渠道）' $ExpectedSumsHash
$actual = Get-Sha256 $sumsPath
$anchorLines = New-Object System.Collections.Generic.List[string]
$anchorLines.Add('expected=' + $expect)
$anchorLines.Add('actual=' + $actual)
$anchorLines.Add('match=' + ($expect.ToUpperInvariant() -eq $actual))
Write-Evidence 'package/anchor.txt' ($anchorLines -join [Environment]::NewLine) | Out-Null
if ($expect.ToUpperInvariant() -eq $actual) {
    Add-Result 'PKG-ANCHOR' 'PASS' 'package/anchor.txt' 'sha256sums.txt 锚点一致'
} else {
    Add-Result 'PKG-ANCHOR' 'FAIL' 'package/anchor.txt' 'sha256sums.txt 锚点不一致；在干净下载/复核前不得继续'
    if (-not (Ask-YesNo '锚点不一致，仍要继续？')) { throw '锚点不一致，已停止' }
}

$verifyLines = New-Object System.Collections.Generic.List[string]
$bad = New-Object System.Collections.Generic.List[string]
$okCount = 0
foreach ($line in (Get-Content -LiteralPath $sumsPath -Encoding UTF8)) {
    $trim = ([string]$line).Trim()
    if ($trim -eq '' -or $trim.StartsWith('#')) { continue }
    if ($trim -match '^([0-9a-fA-F]{64})[ ]+[*]?(.+)$') {
        $want = $Matches[1].ToUpperInvariant()
        $rel = $Matches[2].Trim().Replace('/', [IO.Path]::DirectorySeparatorChar)
        $full = Join-Path $script:PackageRoot $rel
        if (-not (Test-Path -LiteralPath $full -PathType Leaf)) {
            $bad.Add('MISSING ' + $rel)
            $verifyLines.Add('MISSING ' + $rel)
            continue
        }
        $got = Get-Sha256 $full
        if ($got -ne $want) {
            $bad.Add('BAD ' + $rel)
            $verifyLines.Add('BAD ' + $rel + ' expected=' + $want + ' actual=' + $got)
        } else {
            $okCount++
            $verifyLines.Add('OK ' + $rel)
        }
    } else {
        $bad.Add('UNPARSED ' + $trim)
        $verifyLines.Add('UNPARSED ' + $trim)
    }
}
Write-Evidence 'package/verify.txt' ($verifyLines -join [Environment]::NewLine) | Out-Null
if ($bad.Count -eq 0 -and $okCount -gt 0) {
    Add-Result 'PKG-FILES' 'PASS' 'package/verify.txt' ('全部 ' + $okCount + ' 个文件哈希一致')
} else {
    Add-Result 'PKG-FILES' 'FAIL' 'package/verify.txt' ('不一致/缺失 ' + $bad.Count + ' 项；见 package/verify.txt')
}

$versionOk = $false
try {
    $v = (Read-Text (Join-Path $script:PackageRoot 'version.json')) | ConvertFrom-Json
    $script:Version = $v
    $wrapperRel = ([string]$v.wrapper.file).Replace('/', [IO.Path]::DirectorySeparatorChar)
    $installerRel = ([string]$v.installer.file).Replace('/', [IO.Path]::DirectorySeparatorChar)
    $wrapperPath = Join-Path $script:PackageRoot $wrapperRel
    $installerPath = Join-Path $script:PackageRoot $installerRel
    $wrapperOk = Test-Path -LiteralPath $wrapperPath -PathType Leaf
    $installerOk = Test-Path -LiteralPath $installerPath -PathType Leaf
    $wrapperHash = if ($wrapperOk) { Get-Sha256 $wrapperPath } else { '' }
    $installerHash = if ($installerOk) { Get-Sha256 $installerPath } else { '' }
    $installerSize = if ($installerOk) { (Get-Item -LiteralPath $installerPath).Length } else { 0 }
    $versionLines = New-Object System.Collections.Generic.List[string]
    $versionLines.Add('release=' + $v.release)
    $versionLines.Add('baseVersion=' + $v.baseVersion)
    $versionLines.Add('wrapperFile=' + $wrapperRel)
    $versionLines.Add('wrapperExpected=' + $v.wrapper.sha256)
    $versionLines.Add('wrapperActual=' + $wrapperHash)
    $versionLines.Add('installerFile=' + $installerRel)
    $versionLines.Add('installerExpected=' + $v.installer.sha256)
    $versionLines.Add('installerActual=' + $installerHash)
    $versionLines.Add('installerSizeExpected=' + $v.installer.size)
    $versionLines.Add('installerSizeActual=' + $installerSize)
    Write-Evidence 'package/version.txt' ($versionLines -join [Environment]::NewLine) | Out-Null
    $versionOk = ($v.release -eq '1.5.0') -and ($v.baseVersion -eq '0.2.2-rc.5') -and ($wrapperHash -eq ([string]$v.wrapper.sha256).ToUpperInvariant()) -and ($installerHash -eq ([string]$v.installer.sha256).ToUpperInvariant()) -and ([int64]$installerSize -eq [int64]$v.installer.size)
    if ($versionOk) {
        Add-Result 'PKG-VERSION' 'PASS' 'package/version.txt' 'release=1.5.0，base=0.2.2-rc.5，wrapper 与安装器哈希一致'
    } else {
        Add-Result 'PKG-VERSION' 'FAIL' 'package/version.txt' 'version.json 与文件不一致'
    }
} catch {
    Add-Result 'PKG-VERSION' 'FAIL' 'package/version.txt' ('读取/校验 version.json 失败：' + $_.Exception.Message)
}

if ($bad.Count -gt 0 -or -not $versionOk) {
    if (-not (Ask-YesNo '校验未全部通过，仍要继续安装？')) { throw '校验未通过，已停止' }
}
Pause-Stage

# ---------------------------------------------------------------------------
# 阶段 2：安装与自动自检
# ---------------------------------------------------------------------------
Show-Stage 2 '安装：静默安装与自动自检' '向导将运行安装包装配器 /S；失败时安装器会回退到图形界面。安装日志写入证据目录。'
$appExe = Join-Path $script:InstallRoot 'DeepSeek Harness.exe'
$updater = Join-Path $script:InstallRoot 'resources\app-update.yml'
$profileDir = Join-Path (Join-Path $script:DshHome 'profiles') 'desktop'
$laserPkg = Join-Path (Join-Path (Join-Path $profileDir 'node_modules') '@local') 'dsh-laser-report\package.json'
$wrapperPath = Join-Path $script:PackageRoot (([string]$script:Version.wrapper.file).Replace('/', [IO.Path]::DirectorySeparatorChar))
$installerPath = Join-Path $script:PackageRoot (([string]$script:Version.installer.file).Replace('/', [IO.Path]::DirectorySeparatorChar))

Write-Host '将执行：' -NoNewline
Write-Host ($wrapperPath + ' /S') -ForegroundColor Cyan
Write-Host '静默安装会关闭/覆盖旧版本；请确认没有正在运行的 DSH。' -ForegroundColor Yellow
if (-not (Ask-YesNo '现在执行静默安装？')) { throw '用户取消安装' }
$proc = Start-Process -FilePath $wrapperPath -ArgumentList '/S' -Wait -PassThru
$exitCode = $proc.ExitCode
$installLines = New-Object System.Collections.Generic.List[string]
$installLines.Add('wrapper=' + $wrapperPath)
$installLines.Add('exitCode=' + $exitCode)
$installLines.Add('appExists=' + (Test-Path -LiteralPath $appExe))
$installLines.Add('updaterExists=' + (Test-Path -LiteralPath $updater))
$installLines.Add('updaterDisabledExists=' + (Test-Path -LiteralPath ($updater + '.disabled')))
$installLines.Add('profileDirExists=' + (Test-Path -LiteralPath $profileDir))
$installLines.Add('laserPkgExists=' + (Test-Path -LiteralPath $laserPkg))
Write-Evidence 'install/wrapper.txt' ($installLines -join [Environment]::NewLine) | Out-Null

$log = Find-LatestInstallLog
if (-not [string]::IsNullOrWhiteSpace($log)) {
    Copy-Item -LiteralPath $log -Destination (Join-Path $script:EvidenceRoot 'install/install-latest.log') -Force
    $logText = Read-Text $log
    $safeLog = $logText -replace '(?i)(sk-[A-Za-z0-9_-]{4})[A-Za-z0-9_-]+', '$1***'
    Write-Evidence 'install/install-latest.sanitized.log' $safeLog | Out-Null
}

$appOk = Test-Path -LiteralPath $appExe -PathType Leaf
$updaterOk = (-not (Test-Path -LiteralPath $updater)) -and (Test-Path -LiteralPath ($updater + '.disabled'))
$profileOk = Test-Path -LiteralPath (Join-Path $profileDir 'cordis.patch.yml') -PathType Leaf
$laserOk = Test-Path -LiteralPath $laserPkg -PathType Leaf
$shortcut = Find-Shortcut
$shortcutTarget = if ($shortcut -ne '') { Get-ShortcutTarget $shortcut } else { '' }
$shortcutOk = ($shortcut -ne '') -and ($shortcutTarget -ne '') -and ((Split-Path -Leaf $shortcutTarget) -eq 'DeepSeek Harness.exe')
$installOk = ($exitCode -eq 0) -and $appOk -and $updaterOk -and $profileOk -and $laserOk -and $shortcutOk
if ($installOk) {
    Add-Result 'INSTALL' 'PASS' 'install/wrapper.txt' '退出码 0，应用/更新关闭/配置/laser/快捷方式均就位'
} else {
    Add-Result 'INSTALL' 'FAIL' 'install/wrapper.txt' ('退出码=' + $exitCode + '；app=' + $appOk + ' updaterDisabled=' + $updaterOk + ' profile=' + $profileOk + ' laser=' + $laserOk + ' shortcut=' + $shortcutOk)
}

$checkScript = Join-Path $script:PackageRoot 'check-install.ps1'
$check = Invoke-Capture 'powershell.exe' @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $checkScript) 'install/check-install.txt'
if ($check.code -eq 0) {
    Add-Result 'A3' 'PASS' 'install/check-install.txt' 'check-install.ps1 退出码 0'
} else {
    Add-Result 'A3' 'FAIL' 'install/check-install.txt' ('check-install.ps1 退出码 ' + $check.code + '；见输出')
}

if (Test-Path -LiteralPath $laserPkg) {
    try {
        $lp = (Read-Text $laserPkg) | ConvertFrom-Json
        if ($lp.version -eq '0.2.0') {
            Add-Result 'A6' 'PASS' 'install/laser-package.json' 'laser 插件 0.2.0 已安装'
        } else {
            Add-Result 'A6' 'FAIL' 'install/laser-package.json' ('laser 版本为 ' + $lp.version)
        }
        Copy-Item -LiteralPath $laserPkg -Destination (Join-Path $script:EvidenceRoot 'install/laser-package.json') -Force
    } catch {
        Add-Result 'A6' 'FAIL' 'install/laser-package.json' ('读取 laser package.json 失败：' + $_.Exception.Message)
    }
} else {
    Add-Result 'A6' 'FAIL' 'install/laser-package.json' 'laser package.json 不存在'
}

$python = Join-Path $script:InstallRoot 'resources\runtime\primary-runtime\dependencies\python\python.exe'
$script:Python = $python
if (Test-Path -LiteralPath $python -PathType Leaf) {
    $pyCode = "import openpyxl, PIL; print('PY OK', openpyxl.__version__, PIL.__version__)"
    $py = Invoke-Capture $python @('-B', '-c', $pyCode) 'install/python.txt'
    if ($py.code -eq 0 -and $py.text -match 'PY OK') {
        Add-Result 'A6-PYTHON' 'PASS' 'install/python.txt' 'openpyxl 与 Pillow 可导入'
    } else {
        Add-Result 'A6-PYTHON' 'FAIL' 'install/python.txt' 'python 导入失败；见输出'
    }
} else {
    Add-Result 'A6-PYTHON' 'FAIL' 'install/python.txt' ('python 不存在：' + $python)
}

$shortcutLines = New-Object System.Collections.Generic.List[string]
$shortcutLines.Add('shortcut=' + $shortcut)
$shortcutLines.Add('target=' + $shortcutTarget)
Write-Evidence 'install/shortcut.txt' ($shortcutLines -join [Environment]::NewLine) | Out-Null
if ($shortcutOk) {
    Add-Result 'A5' 'PASS' 'install/shortcut.txt' '快捷方式指向 DeepSeek Harness.exe'
} else {
    Add-Result 'A5' 'FAIL' 'install/shortcut.txt' '快捷方式缺失或指向不对'
}

$profileConfig = Join-Path $profileDir 'cordis.patch.yml'
if (Test-Path -LiteralPath $profileConfig) {
    Copy-Item -LiteralPath $profileConfig -Destination (Join-Path $script:EvidenceRoot 'config/cordis.patch.yml') -Force
    $profileText = Read-Text $profileConfig
    $managedIds = @()
    $inBlock = $false
    foreach ($line in ($profileText -split "\r?\n")) {
        if ($line -match '# >>> dsh-v1\.5 managed UI block') { $inBlock = $true; continue }
        if ($line -match '# <<< dsh-v1\.5 managed UI block') { $inBlock = $false; continue }
        if ($inBlock -and $line -match '^\s*-\s*id:\s*(\S+)') {
            $mid = $Matches[1].Trim()
            $mid = $mid.Trim('"')
            $mid = $mid.Trim("'")
            $managedIds += $mid
        }
    }
    $profileLines = New-Object System.Collections.Generic.List[string]
    $profileLines.Add('managedIds=' + ($managedIds -join ','))
    $profileLines.Add('managedIdCount=' + $managedIds.Count)
    Write-Evidence 'config/managed-ids.txt' ($profileLines -join [Environment]::NewLine) | Out-Null
    $expectedIds = @('ui-plugin-manager', 'ui-schedule', 'ui-cordis', 'ui-account-notifications', 'ui-settings-plugins')
    $missing = @($expectedIds | Where-Object { $managedIds -notcontains $_ })
    if ($managedIds.Count -eq 5 -and $missing.Count -eq 0) {
        Add-Result 'A4' 'PASS' 'config/managed-ids.txt' '5 个受管插件 id 齐全'
    } else {
        Add-Result 'A4' 'FAIL' 'config/managed-ids.txt' ('受管 id 数量=' + $managedIds.Count + '；缺失=' + ($missing -join ','))
    }
} else {
    Add-Result 'A4' 'FAIL' 'config/cordis.patch.yml' 'cordis.patch.yml 不存在'
}

$dshCli = Join-Path $script:InstallRoot 'resources\runtime\cli\bin\dsh.cmd'
$script:DshCli = $dshCli
if (Test-Path -LiteralPath $dshCli -PathType Leaf) {
    $dump = Invoke-Capture $dshCli @('--profile', 'desktop', '--dump-config') 'config/dump-config.txt'
    if ($dump.code -eq 0 -and -not [string]::IsNullOrWhiteSpace($dump.text)) {
        Add-Result 'A7' 'PASS' 'config/dump-config.txt' 'dsh --dump-config 可读取'
    } else {
        Add-Result 'A7' 'FAIL' 'config/dump-config.txt' ('dsh --dump-config 退出码 ' + $dump.code)
    }
} else {
    Add-Result 'A7' 'UNVERIFIED' '' '找不到 dsh.cmd；不要用 GUI 应用的未知参数代替，交由 AI 用其他方式核对'
}
Pause-Stage

# ---------------------------------------------------------------------------
# 阶段 3：首启与 U1–U6
# ---------------------------------------------------------------------------
Show-Stage 3 '界面 U1–U6：首启、侧栏、设置、账户、boot、重启' '请先关闭其他 DSH 窗口，再从开始菜单启动。每完成一项保存截图。'
Write-Host '启动：开始菜单 → DSH v1.5（或桌面快捷方式）。' -ForegroundColor Yellow
if (Ask-YesNo '现在启动 DSH v1.5？') {
    Start-Process -FilePath $appExe | Out-Null
    Start-Sleep -Seconds 8
}
$u1 = Ask-Screenshot 'U1-first-run.png' 'U1：首次启动无致命错误；截图包含主界面/欢迎提示。'
if ($u1 -ne '') { Add-Result 'U1' 'PASS' 'screenshots/U1-first-run.png' '首启界面已截图' } else { Add-Result 'U1' 'UNVERIFIED' '' '未取得首启截图' }

$u2 = Ask-Screenshot 'U2-sidebar.png' 'U2：左侧栏可见，插件入口/设置入口可点；截图。'
if ($u2 -ne '') { Add-Result 'U2' 'PASS' 'screenshots/U2-sidebar.png' '侧栏已截图' } else { Add-Result 'U2' 'UNVERIFIED' '' '未取得侧栏截图' }

$u3 = Ask-Screenshot 'U3-settings-tabs.png' 'U3/§6.5：设置页只有四个 tab，没有“内置插件”tab；第四个“激光器工艺结果”可保留。截图。'
if ($u3 -ne '') { Add-Result 'U3' 'PASS' 'screenshots/U3-settings-tabs.png' '设置页 tab 已截图' } else { Add-Result 'U3' 'UNVERIFIED' '' '未取得设置页截图' }

$u4 = Ask-Screenshot 'U4-account-menu.png' 'U4：账户菜单/登录入口可达；截图。'
if ($u4 -ne '') { Add-Result 'U4' 'PASS' 'screenshots/U4-account-menu.png' '账户菜单已截图' } else { Add-Result 'U4' 'UNVERIFIED' '' '未取得账户菜单截图' }

Write-Host ''
Write-Host 'U5：打开开发者工具 Console（菜单“开发者工具”），运行下面一行，把输出粘贴回来：' -ForegroundColor Yellow
Write-Host 'JSON.stringify((window.__DSH_BOOT__?.entries || window.__DSH_BOOT__ || []).map(e => e.id || e))' -ForegroundColor Cyan
$bootText = Ask-Text '粘贴 Console 输出（整行；失败则留空）' ''
if (-not [string]::IsNullOrWhiteSpace($bootText)) {
    Write-Evidence 'config/boot-ids.json' $bootText | Out-Null
    $count = 0
    try {
        $parsed = $bootText | ConvertFrom-Json
        $count = @($parsed).Count
    } catch {
        $count = 0
    }
    if ($count -gt 0) {
        Add-Result 'U5' 'PASS' 'config/boot-ids.json' ('boot id 数量=' + $count)
    } else {
        Add-Result 'U5' 'UNVERIFIED' 'config/boot-ids.json' '已粘贴但无法解析为数组'
    }
} else {
    Add-Result 'U5' 'UNVERIFIED' '' '桌面 boot 不可读；U5 按未验证处理，不能冒充通过'
}

Write-Host ''
Write-Host 'U6：从开始菜单完全退出，再重新启动；确认会话、设置、插件入口仍在。' -ForegroundColor Yellow
if (Ask-YesNo '现在重启 DSH（先退出再启动）？') {
    Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Stop-Process -Force
    Start-Sleep -Seconds 3
    Start-Process -FilePath $appExe | Out-Null
    Start-Sleep -Seconds 8
}
$u6 = Ask-Screenshot 'U6-restart.png' 'U6：重启后界面正常、配置仍在；截图。'
if ($u6 -ne '') { Add-Result 'U6' 'PASS' 'screenshots/U6-restart.png' '重启后界面已截图' } else { Add-Result 'U6' 'UNVERIFIED' '' '未取得重启截图' }
Pause-Stage

# ---------------------------------------------------------------------------
# 阶段 4：登录与凭据
# ---------------------------------------------------------------------------
Show-Stage 4 '登录与凭据 K1–K7' '只验证可达与无明文 Key；不要把 API Key 交给向导或写进证据。'
Open-Url $script:AppUrl
Write-Host ('已打开 ' + $script:AppUrl + '；也可以在应用内登录。') -ForegroundColor Yellow
Write-Host 'K1–K6：使用真实 Key 登录，确认账户/额度/模型可用；Key 只在应用里输入，不在这里输入。' -ForegroundColor Yellow
$k4 = Ask-Screenshot 'K4-logged-in.png' 'K4：登录成功后账户菜单/额度可见；截图（不要包含 Key）。'
if ($k4 -ne '') { Add-Result 'K4' 'PASS' 'screenshots/K4-logged-in.png' '登录后界面已截图' } else { Add-Result 'K4' 'UNVERIFIED' '' '未取得登录后截图' }

$k1 = Ask-YesNo '登录入口可达并且真实 Key 登录成功？'
if ($k1) { Add-Result 'K1-K2' 'PASS' '' '登录入口可达且真实 Key 登录成功' } else { Add-Result 'K1-K2' 'FAIL' '' '登录入口不可达或登录失败；记录错误码/日志' }

$k5 = Ask-YesNo 'DevTools Application 中看不到 sk- 开头的 Key（只看键名/值，不要导出）？'
if ($k5) { Add-Result 'K5' 'PASS' '' '浏览器存储未见明文 sk-' } else { Add-Result 'K5' 'UNVERIFIED' '' '需要人工确认存储中无明文 Key' }

Write-Host ''
Write-Host 'K5 文件扫描：只查 .dsh 下 sk- 模式，只写命中路径，不写命中内容。' -ForegroundColor Yellow
$scanLines = New-Object System.Collections.Generic.List[string]
try {
    $hits = Get-ChildItem -LiteralPath $script:DshHome -Recurse -File -ErrorAction SilentlyContinue |
        Select-String -Pattern 'sk-[A-Za-z0-9_-]{16,}' -List -ErrorAction SilentlyContinue
    foreach ($h in $hits) { $scanLines.Add($h.Path) }
} catch {
    $scanLines.Add('scan-error: ' + $_.Exception.Message)
}
Write-Evidence 'logs/secret-scan.txt' ($scanLines -join [Environment]::NewLine) | Out-Null
if ($scanLines.Count -eq 0) {
    Add-Result 'K5-FILES' 'PASS' 'logs/secret-scan.txt' '.dsh 下未命中 sk- 模式（路径级）'
} else {
    Add-Result 'K5-FILES' 'FAIL' 'logs/secret-scan.txt' ('命中 ' + $scanLines.Count + ' 个文件路径；见输出')
}

$k7 = Ask-YesNo '退出登录后再次登录成功（K7）？'
if ($k7) { Add-Result 'K7' 'PASS' '' '退出/再登录成功' } else { Add-Result 'K7' 'UNVERIFIED' '' 'K7 未完成或不可达' }
Pause-Stage

# ---------------------------------------------------------------------------
# 阶段 5：laser 插件 P1–P7
# ---------------------------------------------------------------------------
Show-Stage 5 'laser 插件 P1–P7' 'P3 需要维护者提供真实 S003A 素材；没有素材就如实记 SKIP，不要伪造数据。'
$p1 = Ask-Screenshot 'P1-entry.png' 'P1：侧栏/设置能看到“激光器工艺结果”入口；截图。'
if ($p1 -ne '') { Add-Result 'P1' 'PASS' 'screenshots/P1-entry.png' '插件入口已截图' } else { Add-Result 'P1' 'UNVERIFIED' '' '未取得插件入口截图' }

$p2 = Ask-YesNo '插件设置页显示 @local/dsh-laser-report 0.2.0，可正常打开？'
if ($p2) { Add-Result 'P2' 'PASS' '' '插件设置页 0.2.0 可见' } else { Add-Result 'P2' 'FAIL' '' '插件设置页缺失或版本不对' }

$hasMaterial = Ask-YesNo '已有真实 S003A 照片目录 + 两份模版（汇总/功率表）？'
if ($hasMaterial) {
    $p3 = Ask-YesNo 'P3/P4/P5：用真实素材跑通，输出无 #REF!/#VALUE!，两张功率表已贴入？'
    if ($p3) { Add-Result 'P3-P5' 'PASS' '' '真实素材跑通' } else { Add-Result 'P3-P5' 'FAIL' '' '真实素材未跑通；记录错误与输出路径' }
} else {
    Add-Result 'P3-P5' 'SKIP' '' '无真实 S003A 素材；需维护者提供，不能用伪造数据'
}

$p6 = Ask-Screenshot 'P6-plugin-settings.png' 'P6：插件设置页无崩溃；截图。'
if ($p6 -ne '') { Add-Result 'P6' 'PASS' 'screenshots/P6-plugin-settings.png' '插件设置页已截图' } else { Add-Result 'P6' 'UNVERIFIED' '' '未取得插件设置截图' }

$p7 = Ask-Screenshot 'P7-stability.png' 'P7：打开/关闭插件 3 次，无崩溃；截图或记录。'
if ($p7 -ne '') { Add-Result 'P7' 'PASS' 'screenshots/P7-stability.png' '稳定性已记录' } else { Add-Result 'P7' 'UNVERIFIED' '' '未取得稳定性记录' }
Pause-Stage

# ---------------------------------------------------------------------------
# 阶段 6：卸载、保留配置、重装
# ---------------------------------------------------------------------------
Show-Stage 6 '卸载/保留配置/重装 I1–I4、I7' '卸载必须走 Windows 设置；不要手动删除 .dsh。'
Write-Host 'I1–I4：打开“应用和功能”，卸载 DeepSeek Harness；完成后检查应用目录消失、.dsh 仍存在。' -ForegroundColor Yellow
Start-Process control.exe -ArgumentList 'appwiz.cpl' | Out-Null
if (-not (Ask-YesNo '已完成卸载？')) { throw '用户未完成卸载' }
$i1 = -not (Test-Path -LiteralPath $appExe)
$i2 = Test-Path -LiteralPath $script:DshHome
if ($i1 -and $i2) { Add-Result 'I1-I4' 'PASS' '' '应用已卸载且 .dsh 保留' } else { Add-Result 'I1-I4' 'FAIL' '' ('appGone=' + $i1 + ' dshKept=' + $i2) }

Write-Host ''
Write-Host '重装：再次运行安装包装配器 /S，检查应用回来、配置仍在。' -ForegroundColor Yellow
if (Ask-YesNo '现在重装？') {
    $re = Start-Process -FilePath $wrapperPath -ArgumentList '/S' -Wait -PassThru
    $reOk = ($re.ExitCode -eq 0) -and (Test-Path -LiteralPath $appExe) -and (Test-Path -LiteralPath (Join-Path $profileDir 'cordis.patch.yml'))
    if ($reOk) { Add-Result 'I5-REINSTALL' 'PASS' '' '重装成功，配置仍在' } else { Add-Result 'I5-REINSTALL' 'FAIL' '' ('重装退出码=' + $re.ExitCode) }
} else {
    Add-Result 'I5-REINSTALL' 'SKIP' '' '用户跳过重装'
}

Write-Host ''
Write-Host 'I7：把 .dsh 临时改名为 .dsh.bak，启动应用应出现欢迎/首启，不崩溃；退出后恢复。' -ForegroundColor Yellow
if ((Test-Path -LiteralPath $appExe) -and (Ask-YesNo '现在做 I7（改名 → 启动 → 退出 → 恢复）？')) {
    $bak = $script:DshHome + '.bak'
    if (Test-Path -LiteralPath $bak) { throw ('备份路径已存在：' + $bak) }
    Rename-Item -LiteralPath $script:DshHome -NewName ((Split-Path -Leaf $script:DshHome) + '.bak')
    $i7 = ''
    try {
        Start-Process -FilePath $appExe | Out-Null
        Start-Sleep -Seconds 10
        $i7 = Ask-Screenshot 'I7-welcome.png' 'I7：首启/欢迎界面无崩溃；截图。'
    } finally {
        Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Stop-Process -Force
        Start-Sleep -Seconds 3
        if (Test-Path -LiteralPath $script:DshHome) {
            $newHome = $script:DshHome + '.new-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
            Rename-Item -LiteralPath $script:DshHome -NewName (Split-Path -Leaf $newHome)
        }
        Rename-Item -LiteralPath $bak -NewName (Split-Path -Leaf $script:DshHome)
    }
    if ($i7 -ne '') { Add-Result 'I7' 'PASS' 'screenshots/I7-welcome.png' '空配置首启正常，原 .dsh 已恢复' } else { Add-Result 'I7' 'UNVERIFIED' '' 'I7 未取得截图' }
} else {
    Add-Result 'I7' 'SKIP' '' '用户跳过 I7 或应用未重装'
}
Pause-Stage

# ---------------------------------------------------------------------------
# 阶段 7：升级/覆盖安装与失败注入
# ---------------------------------------------------------------------------
Show-Stage 7 '升级/覆盖安装与失败注入 S1–S6、§13.8' '没有 1.5.1 包，升级分支只能做同版本覆盖；失败注入在干净机不易构造，如实记 SKIP。'
Write-Host '同版本覆盖安装：再次运行安装包装配器 /S，确认退出码 0、自检通过。' -ForegroundColor Yellow
if (Ask-YesNo '现在做同版本覆盖安装？') {
    $ov = Start-Process -FilePath $wrapperPath -ArgumentList '/S' -Wait -PassThru
    $ovCheck = Invoke-Capture 'powershell.exe' @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $checkScript) 'install/check-install-overwrite.txt'
    if ($ov.ExitCode -eq 0 -and $ovCheck.code -eq 0) { Add-Result 'S1-S2' 'PASS' 'install/check-install-overwrite.txt' '同版本覆盖成功且自检通过' } else { Add-Result 'S1-S2' 'FAIL' 'install/check-install-overwrite.txt' ('覆盖退出码=' + $ov.ExitCode + ' 自检=' + $ovCheck.code) }
    Add-Result 'S3-S4' 'SKIP' '' '无 1.5.1 包，升级成功/保留不在本次范围'
} else {
    Add-Result 'S1-S4' 'SKIP' '' '用户跳过覆盖安装'
}
Add-Result 'S5-S6' 'SKIP' '' '签名无效/安装器失败/Python 缺包/绿盾密文在干净机不易构造；部分由 #54 e2e 替身覆盖，本次未执行'
Pause-Stage

# ---------------------------------------------------------------------------
# 阶段 8：归档
# ---------------------------------------------------------------------------
Show-Stage 8 '归档：证据清单与回填草稿' '向导将生成 report/summary.md、report/comments.md、report/results.csv。'
$comments = New-Object System.Collections.Generic.List[string]
$comments.Add('> *This was generated by AI during triage.*')
$comments.Add('')
$comments.Add('## 干净机验收回填（草稿）')
$comments.Add('')
$comments.Add('- 发行包：' + $script:PackageRoot)
$comments.Add('- 证据目录：' + $script:EvidenceRoot)
$comments.Add('- 结论：**待验收人确认**')
$comments.Add('')
$comments.Add('### 结果')
$comments.Add('')
$comments.Add('| 编号 | 状态 | 证据 | 说明 |')
$comments.Add('| --- | --- | --- | --- |')
foreach ($r in $script:Results) {
    $comments.Add('| ' + $r.Id + ' | ' + $r.Status + ' | ' + $r.Evidence + ' | ' + (([string]$r.Notes).Replace('|', '/')) + ' |')
}
$comments.Add('')
$comments.Add('### 回填字段')
$comments.Add('')
$comments.Add('- 执行日期：' + (Get-Date).ToString('yyyy-MM-dd'))
$comments.Add('- 目标机：' + $env:COMPUTERNAME)
$comments.Add('- 人工项：U1–U6 / K1–K7 / P1–P7 / I1–I4、I7 / S1–S6')
$comments.Add('- 未执行项：S3–S6（无 1.5.1 包/失败注入不可构造）；P3–P5 若无真实素材则 SKIP')
$comments.Add('- 结论：仅当无 FAIL/UNVERIFIED/SKIP 才可写“发布候选通过”；否则写“仅内部试用”')
Write-Evidence 'report/comments.md' ($comments -join [Environment]::NewLine) | Out-Null

Write-Host ''
Save-Results
Write-Host ('结果摘要：' + $script:ResultsPath) -ForegroundColor Green
Write-Host ('回填草稿：' + (Join-Path $script:EvidenceRoot 'report/comments.md')) -ForegroundColor Green
Open-Folder (Join-Path $script:EvidenceRoot 'report')
Pause-Stage

# ---------------------------------------------------------------------------
# 阶段 9：人工确认与结论
# ---------------------------------------------------------------------------
Show-Stage 9 '收尾：人工确认与结论' '请逐项确认；向导不替你签字。'
$okClean = Ask-YesNo '确认目标机是干净机、普通用户、未安装过 DSH？'
if ($okClean) { Add-Result 'SIGN-CLEAN' 'PASS' '' '验收人确认干净机' } else { Add-Result 'SIGN-CLEAN' 'FAIL' '' '验收人否认干净机' }

$okScope = Ask-YesNo '确认本次只覆盖 U/K/P/I，构建期 B1–B6/G8 与 1.5.1 升级不在范围？'
if ($okScope) { Add-Result 'SIGN-SCOPE' 'PASS' '' '验收人确认范围' } else { Add-Result 'SIGN-SCOPE' 'FAIL' '' '验收人对范围有异议' }

$conclusion = Ask-Choice '最终结论' @('发布候选通过', '仅内部试用', '不通过') '仅内部试用'
Add-Result 'CONCLUSION' 'HUMAN' 'report/summary.md' $conclusion

$sign = Ask-Text '验收人签字（姓名 + 日期）' ''
$signNote = if ([string]::IsNullOrWhiteSpace($sign)) { '未签字' } else { $sign }
Add-Result 'SIGN' 'HUMAN' '' $signNote
Write-Evidence 'report/signature.txt' ('signature=' + $signNote + [Environment]::NewLine + 'conclusion=' + $conclusion) | Out-Null
Save-Results
Write-Host ''
Write-Host '完成。请把证据目录打包，按 docs/handoff/2026-12-04-v1.5-clean-machine.zh.md 的回填模板回填到 #56。' -ForegroundColor Green
