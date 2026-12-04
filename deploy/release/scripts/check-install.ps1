[CmdletBinding()]
param(
    [string]$InstallRoot = (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'),
    [string]$DshHome = $(if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }),
    [string]$V15Root = (Join-Path $env:LOCALAPPDATA 'DSH-v1.5'),
    [string]$PythonExe = '',
    [string]$NodeExe = '',
    [string]$ExpectedVersion = ''
)

$ErrorActionPreference = 'Stop'
$script:checks = New-Object System.Collections.Generic.List[string]
$script:failures = New-Object System.Collections.Generic.List[string]

function Add-Check {
    param(
        [string]$Name,
        [bool]$Ok,
        [string]$Detail
    )
    $mark = '[FAIL]'
    if ($Ok) { $mark = '[OK]  ' }
    $line = $mark + ' ' + $Name
    if ($Detail -ne '') { $line = $line + ': ' + $Detail }
    $script:checks.Add($line) | Out-Null
    if (-not $Ok) {
        $script:failures.Add($Name + $(if ($Detail -ne '') { ': ' + $Detail } else { '' })) | Out-Null
    }
}

Write-Output 'DSH v1.5 安装自检（只读）'
Write-Output ''

# 1. 应用主程序与版本
$appExe = Join-Path $InstallRoot 'DeepSeek Harness.exe'
$appOk = Test-Path -LiteralPath $appExe -PathType Leaf
Add-Check '应用主程序' $appOk $appExe

$appVersion = ''
$runtimeParsed = $false
$runtimePath = Join-Path $InstallRoot 'resources\runtime\primary-runtime\runtime.json'
if (-not (Test-Path -LiteralPath $runtimePath -PathType Leaf)) {
    Add-Check '应用版本' $false ('缺少 ' + $runtimePath)
} else {
    try {
        $runtime = Get-Content -LiteralPath $runtimePath -Raw -Encoding UTF8 | ConvertFrom-Json
        $appVersion = [string]$runtime.desktopVersion
        $runtimeParsed = $true
    } catch {
        Add-Check '应用版本' $false ('无法解析 runtime.json: ' + $_.Exception.Message)
    }
    if ($runtimeParsed -and $appVersion -eq '') {
        Add-Check '应用版本' $false 'runtime.json 中没有 desktopVersion'
    } elseif ($runtimeParsed -and $ExpectedVersion -ne '' -and $appVersion -ne $ExpectedVersion) {
        Add-Check '应用版本' $false ('期望 ' + $ExpectedVersion + '，实际 ' + $appVersion)
    } elseif ($runtimeParsed) {
        Add-Check '应用版本' $true $appVersion
    }
}

# 2. 应用内自动更新已关闭
$updaterEnabled = Join-Path $InstallRoot 'resources\app-update.yml'
$updaterDisabled = $updaterEnabled + '.disabled'
$updaterAbsent = -not (Test-Path -LiteralPath $updaterEnabled)
$updaterDisabledPresent = Test-Path -LiteralPath $updaterDisabled -PathType Leaf
if ($updaterAbsent -and $updaterDisabledPresent) {
    Add-Check '自动更新已关闭' $true 'app-update.yml 不存在，app-update.yml.disabled 存在'
} elseif (-not $updaterAbsent) {
    Add-Check '自动更新已关闭' $false 'resources\app-update.yml 仍然存在'
} else {
    Add-Check '自动更新已关闭' $false 'app-update.yml 不存在，但找不到 app-update.yml.disabled'
}

# 3. 配置覆盖层的 5 个受管插件
$profileDir = Join-Path $DshHome 'profiles\desktop'
$patchPath = Join-Path $profileDir 'cordis.patch.yml'
$managedIds = @(
    'ui-plugin-manager',
    'ui-schedule',
    'ui-cordis',
    'ui-account-notifications',
    'ui-settings-plugins'
)

if (-not (Test-Path -LiteralPath $patchPath -PathType Leaf)) {
    Add-Check '配置覆盖层' $false ('缺少 ' + $patchPath)
} else {
    $patchText = Get-Content -LiteralPath $patchPath -Raw -Encoding UTF8
    $startMarker = '# >>> dsh-v1.5 managed UI block'
    $endMarker = '# <<< dsh-v1.5 managed UI block'

    # 绿盾（TSD）等透明加密软件会把非白名单进程写入的 .yml 存成密文。
    # 应用自带 Node 在白名单内，可读到明文；这里只读一次，不修改文件。
    $needsNode = $patchText.StartsWith('%TSD-Header-') -and $patchText.IndexOf($startMarker, [System.StringComparison]::Ordinal) -lt 0
    $patchReadError = $false
    if ($needsNode) {
        if ($NodeExe -eq '') {
            $NodeExe = Join-Path $InstallRoot 'resources/runtime/primary-runtime/dependencies/node/bin/node.exe'
        }
        if (Test-Path -LiteralPath $NodeExe -PathType Leaf) {
            try {
                $env:DSH_CHECK_PATCH = $patchPath
                $reader = 'process.stdout.write(require(''fs'').readFileSync(process.env.DSH_CHECK_PATCH).toString())'
                $nodeOutput = & $NodeExe -e $reader 2>$null
                if ($LASTEXITCODE -ne 0) {
                    $patchReadError = $true
                    Add-Check '配置覆盖层' $false ('应用自带 Node 读取受管配置失败（退出码 ' + $LASTEXITCODE + '）')
                    $patchText = ''
                } else {
                    $patchText = ($nodeOutput | Out-String)
                }
            } catch {
                $patchReadError = $true
                Add-Check '配置覆盖层' $false ('应用自带 Node 读取受管配置失败: ' + $_.Exception.Message)
                $patchText = ''
            } finally {
                Remove-Item Env:DSH_CHECK_PATCH -ErrorAction SilentlyContinue
            }
        }
    }

    $start = $patchText.IndexOf($startMarker, [System.StringComparison]::Ordinal)
    $end = $patchText.IndexOf($endMarker, [System.StringComparison]::Ordinal)
    if ($patchReadError) {
        # 读取失败已经记录，不再把错误输出误报为“找不到受管配置块”。
    } elseif ($start -lt 0 -or $end -lt 0 -or $end -le $start) {
        Add-Check '配置覆盖层' $false '找不到 dsh-v1.5 受管配置块标记（配置文件可能缺失、损坏或被透明加密软件加密）'
    } else {
        $block = $patchText.Substring($start, $end - $start)
        $blockLines = $block -split "\r?\n"
        $idRows = @($blockLines | Where-Object { $_ -match '^\s*-\s+id:\s*\S+' })
        $blockOk = $true
        if ($idRows.Count -ne 5) {
            $blockOk = $false
            Add-Check '受管插件数量' $false ('期望 5，实际 ' + $idRows.Count)
        } else {
            Add-Check '受管插件数量' $true '5'
        }

        foreach ($id in $managedIds) {
            $pattern = '^\s*-\s+id:\s*' + [regex]::Escape($id) + '\s*$'
            $foundIndex = -1
            for ($index = 0; $index -lt $blockLines.Count; $index++) {
                if ($blockLines[$index] -match $pattern) {
                    $foundIndex = $index
                    break
                }
            }
            if ($foundIndex -lt 0) {
                $blockOk = $false
                Add-Check ('受管插件 ' + $id) $false '未找到'
            } elseif ($foundIndex + 2 -ge $blockLines.Count) {
                $blockOk = $false
                Add-Check ('受管插件 ' + $id) $false '配置行不完整'
            } elseif ($blockLines[$foundIndex + 1] -notmatch '^\s+name:\s*''?@deepseek-ai/dsh-client-ui-[A-Za-z0-9-]+''?\s*$') {
                $blockOk = $false
                Add-Check ('受管插件 ' + $id) $false '缺少 name 行'
            } elseif ($blockLines[$foundIndex + 2] -notmatch '^\s+disabled:\s*true\s*$') {
                $blockOk = $false
                Add-Check ('受管插件 ' + $id) $false 'disabled 不是 true'
            } else {
                Add-Check ('受管插件 ' + $id) $true 'disabled: true'
            }
        }
        if ($blockOk) {
            Add-Check '配置覆盖层' $true $patchPath
        }
    }
}

# 4. 内部激光插件
$laserDir = Join-Path $profileDir 'node_modules\@local\dsh-laser-report'
$laserPackage = Join-Path $laserDir 'package.json'
$laserOk = Test-Path -LiteralPath $laserPackage -PathType Leaf
$laserVersion = ''
if ($laserOk) {
    try {
        $laserJson = Get-Content -LiteralPath $laserPackage -Raw -Encoding UTF8 | ConvertFrom-Json
        $laserVersion = [string]$laserJson.version
    } catch {
        $laserOk = $false
    }
}
Add-Check '内部激光插件' $laserOk ($laserDir + $(if ($laserVersion -ne '') { ' (版本 ' + $laserVersion + ')' } else { '' }))

# 5. Python 与插件依赖
$pythonOk = $true
if ($PythonExe -eq '') {
    $PythonExe = Join-Path $InstallRoot 'resources\runtime\primary-runtime\dependencies\python\python.exe'
}
if (-not (Test-Path -LiteralPath $PythonExe -PathType Leaf)) {
    $pythonOk = $false
    Add-Check 'Python 运行时' $false ('找不到 ' + $PythonExe)
} else {
    try {
        $pythonOutput = & $PythonExe -B -c "import openpyxl, PIL; print('PY OK', openpyxl.__version__, PIL.__version__)" 2>&1
        $pythonCode = $LASTEXITCODE
        $pythonText = (($pythonOutput | Out-String) -replace '\s+$', '').Trim()
        if ($pythonCode -ne 0) {
            $pythonOk = $false
            Add-Check 'Python 依赖' $false ('python 退出码 ' + $pythonCode + ': ' + $pythonText)
        } elseif ($pythonText -match 'PY OK\s+(\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+)') {
            $openpyxlVersion = [version]$Matches[1]
            $pillowVersion = [version]$Matches[2]
            if ($openpyxlVersion -lt [version]'3.1.5') {
                $pythonOk = $false
                Add-Check 'Python 依赖' $false ('openpyxl ' + $openpyxlVersion + ' < 3.1.5')
            } elseif ($pillowVersion -lt [version]'12.3.0') {
                $pythonOk = $false
                Add-Check 'Python 依赖' $false ('Pillow ' + $pillowVersion + ' < 12.3.0')
            } else {
                Add-Check 'Python 依赖' $true ('openpyxl ' + $openpyxlVersion + ', Pillow ' + $pillowVersion)
            }
        } else {
            $pythonOk = $false
            Add-Check 'Python 依赖' $false ('无法识别的输出: ' + $pythonText)
        }
    } catch {
        $pythonOk = $false
        Add-Check 'Python 依赖' $false $_.Exception.Message
    }
}

# 6. 安装状态文件
$statePath = Join-Path $V15Root 'version.json'
if (-not (Test-Path -LiteralPath $statePath -PathType Leaf)) {
    Add-Check '安装状态' $false ('缺少 ' + $statePath)
} else {
    try {
        $state = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        $stateRelease = [string]$state.release
        $stateBase = [string]$state.baseVersion
        if ($stateRelease -eq '') {
            Add-Check '安装状态' $false 'version.json 中没有 release'
        } elseif ($appVersion -ne '' -and $stateBase -ne $appVersion) {
            Add-Check '安装状态' $false ('baseVersion ' + $stateBase + ' 与应用版本 ' + $appVersion + ' 不一致')
        } else {
            Add-Check '安装状态' $true ('release ' + $stateRelease + ', baseVersion ' + $stateBase)
        }
    } catch {
        Add-Check '安装状态' $false ('无法解析 version.json: ' + $_.Exception.Message)
    }
}

Write-Output ''
foreach ($line in $script:checks) {
    Write-Output $line
}

Write-Output ''
if ($script:failures.Count -eq 0) {
    Write-Output '自检通过：未发现安装问题。'
    exit 0
}

Write-Output ('自检失败：' + $script:failures.Count + ' 项需要处理。')
Write-Output '请把以上完整输出和最新安装日志提供给 IT 支持。'
exit 1
