[CmdletBinding()]
param(
    [string]$ProjectRoot = "",
    [int]$Port = 18960
)

$ErrorActionPreference = "Continue"

if (-not $ProjectRoot) {
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    $ProjectRoot = Split-Path -Parent $scriptDir
}

$script:PassCount = 0
$script:WarnCount = 0
$script:FailCount = 0

function Report-Check {
    param(
        [ValidateSet("PASS", "WARN", "FAIL")]
        [string]$Status,
        [string]$Category,
        [string]$Name,
        [string]$Detail
    )
    switch ($Status) {
        "PASS" { $script:PassCount++; $color = "Green" }
        "WARN" { $script:WarnCount++; $color = "Yellow" }
        "FAIL" { $script:FailCount++; $color = "Red" }
    }
    Write-Host ("[{0}] [{1}] {2}: {3}" -f $Status, $Category, $Name, $Detail) -ForegroundColor $color
}

function Test-JsonFileReadOnly {
    param(
        [string]$Path,
        [string]$Label,
        [bool]$Required = $false,
        [bool]$HideKeys = $false
    )
    if (-not (Test-Path -LiteralPath $Path)) {
        if ($Required) {
            Report-Check "FAIL" "CONFIG" $Label "文件不存在 ($Path)"
        } else {
            Report-Check "WARN" "CONFIG" $Label "未配置/不存在 ($Path)"
        }
        return
    }
    try {
        $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
        if ([string]::IsNullOrWhiteSpace($raw)) {
            Report-Check "FAIL" "CONFIG" $Label "文件内容为空 ($Path)"
            return
        }
        $obj = $raw | ConvertFrom-Json -ErrorAction Stop
        $len = (Get-Item -LiteralPath $Path).Length
        if ($HideKeys) {
            # 只统计已配置字段数量，绝不输出任何值或敏感内容
            $propCount = 0
            if ($obj -is [System.Management.Automation.PSCustomObject]) {
                $propCount = @($obj.PSObject.Properties).Count
            }
            Report-Check "PASS" "CONFIG" $Label ("JSON 合法（大小 {0}B，顶层键数 {1}，已脱敏）" -f $len, $propCount)
        } else {
            Report-Check "PASS" "CONFIG" $Label ("JSON 合法（大小 {0}B）" -f $len)
        }
    } catch {
        Report-Check "FAIL" "CONFIG" $Label ("JSON 语法损坏：{0} ({1})" -f $_.Exception.Message, $Path)
    }
}

Write-Host "============================================================" -ForegroundColor Cyan
Write-Host " 人机工作室 只读环境自检 (preflight_check.ps1)" -ForegroundColor Cyan
Write-Host " 目标项目: $ProjectRoot" -ForegroundColor Cyan
Write-Host " 检查端口: $Port" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan

if (-not (Test-Path -LiteralPath $ProjectRoot -PathType Container)) {
    Report-Check "FAIL" "ROOT" "ProjectRoot" "项目目录不存在: $ProjectRoot"
    exit 1
}

# 1. 端口占用与只读健康探测
Write-Host "`n--- 1. 端口占用检查 ---" -ForegroundColor White
$listeners = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
if ($listeners.Count -eq 0) {
    Report-Check "WARN" "PORT" "TCP $Port" "当前未监听（服务未启动，如需启动请使用 人机工作室.lnk）"
} else {
    foreach ($l in $listeners) {
        $procPid = $l.OwningProcess
        $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$procPid" -ErrorAction SilentlyContinue
        $cmdLine = if ($procInfo) { $procInfo.CommandLine } else { "(无法读取命令行)" }
        if ($cmdLine -like "*web-bridge.mjs*") {
            Report-Check "PASS" "PORT" "TCP $Port ($($l.LocalAddress))" ("已被 web-bridge.mjs 占用 (PID=$procPid)")
        } else {
            Report-Check "WARN" "PORT" "TCP $Port ($($l.LocalAddress))" ("被其他进程占用 (PID=$procPid): $cmdLine")
        }
    }
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:{0}/api/state" -f $Port) -TimeoutSec 3 -ErrorAction Stop
        if ($resp.StatusCode -eq 200) {
            Report-Check "PASS" "PORT" "HTTP /api/state" "返回 HTTP 200（在线健康）"
        } else {
            Report-Check "WARN" "PORT" "HTTP /api/state" ("返回 HTTP {0}" -f $resp.StatusCode)
        }
    } catch {
        Report-Check "WARN" "PORT" "HTTP /api/state" ("本机探测失败: {0}" -f $_.Exception.Message)
    }
}

# 2. 依赖与运行环境版本
Write-Host "`n--- 2. 依赖与运行环境 ---" -ForegroundColor White
$nodeCandidates = @("D:\nodejs\node.exe")
$nodePath = $nodeCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $nodePath) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $nodePath = $cmd.Source }
}
if ($nodePath) {
    $nodeVer = (& $nodePath --version 2>&1) | Out-String
    Report-Check "PASS" "DEP" "Node.js" ("{0} ({1})" -f $nodeVer.Trim(), $nodePath)
} else {
    Report-Check "FAIL" "DEP" "Node.js" "未找到 node.exe（检查 D:\nodejs\node.exe 或 PATH）"
}

$npmCmd = Get-Command npm -ErrorAction SilentlyContinue
if ($npmCmd) {
    $npmVer = (& $npmCmd.Source --version 2>&1) | Out-String
    Report-Check "PASS" "DEP" "npm" $npmVer.Trim()
} else {
    Report-Check "WARN" "DEP" "npm" "未在 PATH 中找到 npm（仅影响前端重新构建）"
}

$pyCmd = Get-Command python -ErrorAction SilentlyContinue
if ($pyCmd) {
    $pyVer = (& $pyCmd.Source --version 2>&1) | Out-String
    Report-Check "PASS" "DEP" "Python" ("{0} ({1})" -f $pyVer.Trim(), $pyCmd.Source)
} else {
    Report-Check "WARN" "DEP" "Python" "未找到 python（仅影响运行 mock_tests/）"
}

$cfdPath = "D:\cloudflared\cloudflared.exe"
if (-not (Test-Path -LiteralPath $cfdPath)) {
    $cfdCmd = Get-Command cloudflared -ErrorAction SilentlyContinue
    $cfdPath = if ($cfdCmd) { $cfdCmd.Source } else { "" }
}
if ($cfdPath) {
    $cfdVer = (& $cfdPath --version 2>&1) | Out-String
    Report-Check "PASS" "DEP" "cloudflared" ("{0} ({1})" -f ($cfdVer.Trim().Split("`n")[0]), $cfdPath)
} else {
    Report-Check "WARN" "DEP" "cloudflared" "未检测到 cloudflared（仅影响公网隧道功能）"
}

$codexCmd = Get-Command codex -ErrorAction SilentlyContinue
if ($codexCmd) {
    Report-Check "PASS" "DEP" "Codex CLI" $codexCmd.Source
} else {
    $codexFallback = Join-Path $env:USERPROFILE ".codex"
    if (Test-Path -LiteralPath $codexFallback) {
        Report-Check "PASS" "DEP" "Codex CLI" ("PATH 未暴露 codex，但检测到 {0}" -f $codexFallback)
    } else {
        Report-Check "WARN" "DEP" "Codex CLI" "未检测到 codex 命令或 ~/.codex 目录"
    }
}

$distIndex = Join-Path $ProjectRoot "web-next\dist\index.html"
if (Test-Path -LiteralPath $distIndex) {
    $distItem = Get-Item -LiteralPath $distIndex
    Report-Check "PASS" "DEP" "web-next/dist" ("已构建（更新时间 {0}）" -f $distItem.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss"))
} else {
    Report-Check "WARN" "DEP" "web-next/dist" "缺少前端构建产物（访问 / 将回退至 /legacy）"
}

# 3. 必需配置文件、记忆库完整性与残留临时文件
Write-Host "`n--- 3. 配置文件与记忆库完整性 ---" -ForegroundColor White
Test-JsonFileReadOnly -Path (Join-Path $ProjectRoot "data\secrets.local.json") -Label "data/secrets.local.json" -Required $false -HideKeys $true
Test-JsonFileReadOnly -Path (Join-Path $ProjectRoot "data\remote-auth.json") -Label "data/remote-auth.json" -Required $false -HideKeys $true
Test-JsonFileReadOnly -Path (Join-Path $ProjectRoot "data\tunnel-config.json") -Label "data/tunnel-config.json" -Required $false -HideKeys $true
Test-JsonFileReadOnly -Path (Join-Path $ProjectRoot "data\agent-profiles.json") -Label "data/agent-profiles.json" -Required $false
Test-JsonFileReadOnly -Path (Join-Path $ProjectRoot "data\room-profiles.json") -Label "data/room-profiles.json" -Required $false
Test-JsonFileReadOnly -Path (Join-Path $ProjectRoot "data\workspace-config.json") -Label "data/workspace-config.json" -Required $false
Test-JsonFileReadOnly -Path (Join-Path $ProjectRoot "data\runners.json") -Label "data/runners.json" -Required $false
Test-JsonFileReadOnly -Path (Join-Path $ProjectRoot "config\permissions.json") -Label "config/permissions.json" -Required $false
Test-JsonFileReadOnly -Path (Join-Path $ProjectRoot "memory\shared\blackboard.json") -Label "memory/shared/blackboard.json" -Required $false
Test-JsonFileReadOnly -Path (Join-Path $ProjectRoot "memory\shared\chat-history.json") -Label "memory/shared/chat-history.json" -Required $false

$privDir = Join-Path $ProjectRoot "memory\private"
if (Test-Path -LiteralPath $privDir -PathType Container) {
    $privFiles = @(Get-ChildItem -LiteralPath $privDir -Filter "memory.json" -Recurse -File -ErrorAction SilentlyContinue)
    foreach ($pf in $privFiles) {
        $rel = $pf.FullName.Substring($ProjectRoot.Length).TrimStart('\', '/')
        Test-JsonFileReadOnly -Path $pf.FullName -Label $rel -Required $false
    }
    if ($privFiles.Count -eq 0) {
        Report-Check "WARN" "CONFIG" "memory/private" "暂无私有记忆文件"
    }
}

$dbFile = Join-Path $ProjectRoot "data\warroom.db"
if (Test-Path -LiteralPath $dbFile) {
    $dbItem = Get-Item -LiteralPath $dbFile
    Report-Check "PASS" "DATA" "data/warroom.db" ("存在（大小 {0}B，更新时间 {1}）" -f $dbItem.Length, $dbItem.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss"))
} else {
    Report-Check "WARN" "DATA" "data/warroom.db" "数据库尚未创建（首次启动后自动初始化）"
}

$orphanTmps = @()
foreach ($scanSub in @("config", "data", "memory")) {
    $scanPath = Join-Path $ProjectRoot $scanSub
    if (Test-Path -LiteralPath $scanPath) {
        $found = @(Get-ChildItem -LiteralPath $scanPath -Filter "*.tmp.*" -Recurse -File -ErrorAction SilentlyContinue)
        $orphanTmps += $found
    }
}
if ($orphanTmps.Count -gt 0) {
    $names = ($orphanTmps | Select-Object -First 5 | ForEach-Object { $_.FullName.Substring($ProjectRoot.Length).TrimStart('\', '/') }) -join ", "
    Report-Check "WARN" "HYGIENE" "孤立临时文件" ("检测到 {0} 个 *.tmp.* 文件（示例: {1}）" -f $orphanTmps.Count, $names)
} else {
    Report-Check "PASS" "HYGIENE" "孤立临时文件" "未发现 *.tmp.* 残留"
}

# 4. 目录权限只读检查（不写入任何探测文件）
Write-Host "`n--- 4. 目录存在性与只读 ACL 检查 ---" -ForegroundColor White
$currentIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$currentSid = $currentIdentity.User.Value
$groupSids = @($currentIdentity.Groups | ForEach-Object { $_.Value })
$checkDirs = @("data", "data\runtime", "config", "logs", "memory\shared", "memory\private", "memory\snapshots", "output", "web-next\dist")

foreach ($relDir in $checkDirs) {
    $fullDir = Join-Path $ProjectRoot $relDir
    if (-not (Test-Path -LiteralPath $fullDir -PathType Container)) {
        Report-Check "WARN" "DIR" $relDir "目录不存在"
        continue
    }
    try {
        $item = Get-Item -LiteralPath $fullDir -ErrorAction Stop
        $isReadOnlyAttr = [bool]($item.Attributes -band [System.IO.FileAttributes]::ReadOnly)
        $acl = Get-Acl -LiteralPath $fullDir -ErrorAction Stop
        $allowWrite = $false
        $denyWrite = $false
        $allowRead = $false
        $writeMask = [System.Security.AccessControl.FileSystemRights]::Write -bor
                     [System.Security.AccessControl.FileSystemRights]::Modify -bor
                     [System.Security.AccessControl.FileSystemRights]::FullControl
        $readMask = [System.Security.AccessControl.FileSystemRights]::Read -bor
                    [System.Security.AccessControl.FileSystemRights]::ListDirectory -bor
                    [System.Security.AccessControl.FileSystemRights]::Modify -bor
                    [System.Security.AccessControl.FileSystemRights]::FullControl

        foreach ($rule in $acl.Access) {
            try {
                $ruleSid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
            } catch {
                continue
            }
            if ($ruleSid -ne $currentSid -and ($groupSids -notcontains $ruleSid)) {
                continue
            }
            if ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow) {
                if ($rule.FileSystemRights -band $writeMask) { $allowWrite = $true }
                if ($rule.FileSystemRights -band $readMask) { $allowRead = $true }
            } elseif ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Deny) {
                if ($rule.FileSystemRights -band $writeMask) { $denyWrite = $true }
            }
        }

        if ($denyWrite) {
            Report-Check "FAIL" "DIR" $relDir "ACL 显式拒绝当前用户写入权限"
        } elseif ($allowRead -and $allowWrite) {
            $attrNote = if ($isReadOnlyAttr) { "（注：目录带 ReadOnly 属性位，通常不影响 NTFS 写入）" } else { "" }
            Report-Check "PASS" "DIR" $relDir ("ACL 可读可写{0}" -f $attrNote)
        } elseif ($allowRead) {
            Report-Check "WARN" "DIR" $relDir "ACL 仅确认可读，未检测到显式 Allow Write"
        } else {
            Report-Check "WARN" "DIR" $relDir "未能从 ACL 确认当前用户读写权限"
        }
    } catch {
        Report-Check "FAIL" "DIR" $relDir ("读取 ACL 失败: {0}" -f $_.Exception.Message)
    }
}

Write-Host "`n============================================================" -ForegroundColor Cyan
Write-Host (" 自检汇总: PASS={0}  WARN={1}  FAIL={2}" -f $script:PassCount, $script:WarnCount, $script:FailCount) -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan

if ($script:FailCount -gt 0) {
    exit 1
}
exit 0
