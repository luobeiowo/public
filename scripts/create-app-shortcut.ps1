param(
  [string]$TargetDir = '',
  [switch]$Desktop
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
if ($Desktop) {
  $TargetDir = [Environment]::GetFolderPath('Desktop')
} elseif (-not $TargetDir) {
  $TargetDir = $projectRoot
}

if (-not (Test-Path $TargetDir)) {
  New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}

$shortcutPath = Join-Path $TargetDir '人机工作室.lnk'
$vbsPath = Join-Path $projectRoot 'scripts\launch-warroom.vbs'
$iconPath = Join-Path $projectRoot 'scripts\app-icon.ico'

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = "$env:SystemRoot\System32\wscript.exe"
$shortcut.Arguments = "//nologo `"$vbsPath`""
$shortcut.WorkingDirectory = $projectRoot
if (Test-Path $iconPath) {
  $shortcut.IconLocation = "$iconPath,0"
}
$shortcut.WindowStyle = 7
$shortcut.Description = '人机工作室 · 独立窗口无黑框启动'
$shortcut.Save()

Write-Output $shortcutPath
