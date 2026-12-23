param(
    [ValidateSet("release-fast", "release")]
    [string]$Profile = "release-fast"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path

# 用户要求去除便携版客户端：此脚本仅用于日常单独编译 target/<profile>/elves.exe 并校验 PE 头，
# 不再生成 dist/windows/Elves-<version>-windows-x64.exe 便携副本与构建信息文件，不启动管理器、不构建安装包或 Android。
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
    & $cargo.Path build --locked --profile $Profile -p elves --bin elves -p elves-callback --bin elves-callback
    if ($LASTEXITCODE -ne 0) { throw "Elves client build failed: $LASTEXITCODE" }
    Write-Output "[TIME] Cargo ($Profile): $([math]::Round($compileClock.Elapsed.TotalSeconds, 2)) s"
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
$Executable = Join-Path (Join-Path $targetRoot $Profile) "elves.exe"
$CallbackExecutable = Join-Path (Join-Path $targetRoot $Profile) "elves-callback.exe"
foreach ($binPath in @($Executable, $CallbackExecutable)) {
    if (!(Test-Path -LiteralPath $binPath -PathType Leaf)) {
        throw "Elves executable was not created: $binPath"
    }
    # 仅读取 PE 头前 4 KiB 校验 Windows x64 GUI 子系统（Subsystem = 2，彻底杜绝无控制台宿主拉起时弹黑窗）。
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
Write-Output "[OK] Elves client: $Executable"
Write-Output "[OK] SHA256: $digest"
