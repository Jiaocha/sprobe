param(
    [string]$BinaryPath = "C:\Program Files\Sprobe\sprobe.exe",
    [string]$ConfigPath = "C:\ProgramData\Sprobe\config.toml",
    [switch]$Uninstall,
    [switch]$Purge
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $BinaryPath)) {
    Write-Error "未找到 sprobe.exe: $BinaryPath"
    exit 1
}

if ($Uninstall) {
    $argsList = @("--uninstall-service")
    if ($Purge) { $argsList += "--purge" }
    & $BinaryPath @argsList -c $ConfigPath
    exit $LASTEXITCODE
}

$cfgDir = Split-Path -Parent $ConfigPath
if (-not (Test-Path $cfgDir)) {
    New-Item -ItemType Directory -Force -Path $cfgDir | Out-Null
}

& $BinaryPath --check-config -c $ConfigPath
if ($LASTEXITCODE -ne 0) {
    Write-Error "配置文件校验失败: $ConfigPath"
    exit $LASTEXITCODE
}

& $BinaryPath --install-service -c $ConfigPath
if ($LASTEXITCODE -eq 0) {
    Start-Service -Name "SprobeAgent" -ErrorAction SilentlyContinue
    Get-Service -Name "SprobeAgent"
}
