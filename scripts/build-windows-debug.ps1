param(
    [ValidateSet("release-fast", "release")]
    [string]$Profile = "release-fast",
    [switch]$ResetDebugState,
    [switch]$Launch,
    [string]$RemoteDebuggingPort = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path

# 用户要求（2026-12-11）：构建独立可并存的 Elves Debug 验收版（target/<profile>/elves-debug.exe），
# 编译完可直接打开，与已安装的正式版 elves.exe 同屏共存（独立 ~/.elves-debug 目录、46223/46222 端口、
# 独立单实例锁与高辨识度视觉标识，复用正式版 45221 本地代理），不走 NSIS 安装包，不影响正式安装目录。
$cargo = Get-Command "cargo.exe" -CommandType Application -ErrorAction Stop | Select-Object -First 1
$npm = Get-Command "npm.cmd" -CommandType Application -ErrorAction Stop | Select-Object -First 1
Push-Location $RepoRoot
try {
    $workspaceClock = [Diagnostics.Stopwatch]::StartNew()
    & $npm.Path run workspace:build
    if ($LASTEXITCODE -ne 0) { throw "Workspace frontend build failed: $LASTEXITCODE" }
    Write-Output "[TIME] Workspace build: $([math]::Round($workspaceClock.Elapsed.TotalSeconds, 2)) s"

    $checkClock = [Diagnostics.Stopwatch]::StartNew()
    & $npm.Path --prefix apps/elves-management run check:harness
    if ($LASTEXITCODE -ne 0) { throw "Harness resource check failed: $LASTEXITCODE" }
    Write-Output "[TIME] Harness check: $([math]::Round($checkClock.Elapsed.TotalSeconds, 2)) s"

    $compileClock = [Diagnostics.Stopwatch]::StartNew()
    $previousTauriConfig = $env:TAURI_CONFIG
    try {
        # 同步注入 TAURI_CONFIG 让 tauri-build 在 Win32 PE VersionInfo 中写入 ProductName = "Elves Debug"，
        # 确保任务管理器与资源管理器详情也能清晰区分正式版。
        $env:TAURI_CONFIG = '{"productName":"Elves Debug","identifier":"com.elves.app.debug"}'
        & $cargo.Path build --locked --profile $Profile -p elves --bin elves-debug --features debug-edition
        if ($LASTEXITCODE -ne 0) { throw "Elves Debug client build failed: $LASTEXITCODE" }
    }
    finally {
        if ($null -eq $previousTauriConfig) {
            Remove-Item Env:TAURI_CONFIG -ErrorAction SilentlyContinue
        } else {
            $env:TAURI_CONFIG = $previousTauriConfig
        }
    }
    # Debug 版用独立的 elves-callback-debug.exe：正式版默认也编到 target/release-fast，共用文件名会互相覆盖，
    # 并让 Debug 版的回调日志写进正式版 ~/.elves。
    & $cargo.Path build --locked --profile $Profile -p elves-callback --bin elves-callback-debug --features debug-edition
    if ($LASTEXITCODE -ne 0) { throw "elves-callback-debug build failed: $LASTEXITCODE" }
    Write-Output "[TIME] Cargo ($Profile, debug-edition + elves-callback-debug): $([math]::Round($compileClock.Elapsed.TotalSeconds, 2)) s"
}
finally {
    Pop-Location
}

$targetRoot = if ($env:CARGO_TARGET_DIR) {
    [System.IO.Path]::GetFullPath(
        $(if ([System.IO.Path]::IsPathRooted($env:CARGO_TARGET_DIR)) { $env:CARGO_TARGET_DIR } else { Join-Path $RepoRoot $env:CARGO_TARGET_DIR })
    )
} else { Join-Path $RepoRoot "target" }
if ($env:CARGO_BUILD_TARGET) { $targetRoot = Join-Path $targetRoot $env:CARGO_BUILD_TARGET }
$Executable = Join-Path (Join-Path $targetRoot $Profile) "elves-debug.exe"
$CallbackExecutable = Join-Path (Join-Path $targetRoot $Profile) "elves-callback-debug.exe"
foreach ($binPath in @($Executable, $CallbackExecutable)) {
    if (!(Test-Path -LiteralPath $binPath -PathType Leaf)) {
        throw "Elves Debug executable was not created: $binPath"
    }
    # 仅读取 PE 头前 4 KiB 校验 Windows x64 GUI 子系统。
    $header = New-Object byte[] 4096
    $stream = [IO.File]::OpenRead($binPath)
    try {
        $bytesRead = $stream.Read($header, 0, $header.Length)
    }
    finally {
        $stream.Dispose()
    }
    if ($bytesRead -lt 256 -or $header[0] -ne 0x4d -or $header[1] -ne 0x5a) { throw "Invalid PE executable: $binPath" }
    $peOffset = [BitConverter]::ToInt32($header, 0x3c)
    if ($peOffset -lt 0 -or $peOffset + 96 -ge $bytesRead) { throw "Invalid PE header offset: $binPath" }
    if ([BitConverter]::ToUInt32($header, $peOffset) -ne 0x4550 -or
        [BitConverter]::ToUInt16($header, $peOffset + 4) -ne 0x8664 -or
        [BitConverter]::ToUInt16($header, $peOffset + 24 + 68) -ne 2) {
        throw "Executable must be a Windows x64 GUI executable: $binPath"
    }
}

$digest = (Get-FileHash -LiteralPath $Executable -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Output "[OK] Elves Debug client: $Executable"
Write-Output "[OK] SHA256: $digest"

if ($ResetDebugState) {
    # elves-debug.exe 为 Windows GUI 子系统程序，PowerShell 直接 `&` 调用会异步返回且不刷新 $LASTEXITCODE；
    # 必须通过 Start-Process -Wait 同步等待重置完成并按系统代码页回显 stderr（与 installer_output 编码一致）。
    $errFile = [System.IO.Path]::GetTempFileName()
    try {
        $resetProc = Start-Process -FilePath $Executable `
            -ArgumentList @("--reset-debug-state") `
            -RedirectStandardError $errFile `
            -WindowStyle Hidden `
            -Wait `
            -PassThru
        if (Test-Path -LiteralPath $errFile -PathType Leaf) {
            $errText = [System.IO.File]::ReadAllText($errFile, [System.Text.Encoding]::Default)
            if (-not [string]::IsNullOrWhiteSpace($errText)) {
                Write-Output $errText.TrimEnd()
            }
        }
        if ($resetProc.ExitCode -ne 0) {
            throw "Failed to reset Elves Debug state: exit code $($resetProc.ExitCode)"
        }
    }
    finally {
        Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue
    }
}

if ($Launch) {
    $launchArgs = @()
    if (-not [string]::IsNullOrWhiteSpace($RemoteDebuggingPort)) {
        $launchArgs += "--remote-debugging-port=$($RemoteDebuggingPort.Trim())"
    }
    # elves-debug.exe 为用户主动请求打开的可见图形窗口应用（GUI 子系统，直接 `&` 异步启动无控制台弹窗，满足 command_policy 无窗口规范）。
    if ($launchArgs.Count -gt 0) {
        & $Executable @launchArgs
    } else {
        & $Executable
    }
    Write-Output "[OK] Launched Elves Debug"
}
