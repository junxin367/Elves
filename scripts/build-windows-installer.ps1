param(
    [string]$Version = "",
    [string]$MakensisPath = "",
    [ValidateSet("release", "release-fast")]
    [string]$Profile = "release",
    [switch]$FastCompression
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-RepoRoot {
    $scriptDir = Split-Path -Parent $PSCommandPath
    return (Resolve-Path -LiteralPath (Join-Path $scriptDir "..")).Path
}

function Resolve-WorkspaceVersion {
    param([string]$RepoRoot)

    if ($Version.Trim()) {
        return $Version.Trim()
    }

    $cargoToml = Join-Path $RepoRoot "Cargo.toml"
    $content = Get-Content -LiteralPath $cargoToml -Raw -Encoding UTF8
    $match = [regex]::Match($content, '(?m)^\s*version\s*=\s*"([^"]+)"')
    if (!$match.Success) {
        throw "Failed to read workspace version from Cargo.toml"
    }
    return $match.Groups[1].Value
}

function Resolve-ToolPath {
    param(
        [string]$Name,
        [string]$ExplicitPath,
        [string[]]$FallbackPaths
    )

    if ($ExplicitPath.Trim()) {
        if (!(Test-Path -LiteralPath $ExplicitPath)) {
            throw "Configured $Name path does not exist: $ExplicitPath"
        }
        return (Resolve-Path -LiteralPath $ExplicitPath).Path
    }

    # 多套 Node/npm 并存时按 PATH 顺序选择一个可执行文件，不能把路径数组传给构建命令。
    $command = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($null -ne $command) {
        return $command.Path
    }

    foreach ($fallback in $FallbackPaths) {
        if (Test-Path -LiteralPath $fallback) {
            return (Resolve-Path -LiteralPath $fallback).Path
        }
    }

    throw "Unable to find $Name. Install it or pass -MakensisPath for NSIS."
}

function Invoke-Checked {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$WorkingDirectory
    )

    Push-Location $WorkingDirectory
    try {
        & $FilePath @Arguments
        if ($LASTEXITCODE -ne 0) {
            throw "Command failed with exit code ${LASTEXITCODE}: $FilePath $($Arguments -join ' ')"
        }
    }
    finally {
        Pop-Location
    }
}

function Start-CargoCacheCleanup {
    param(
        [string]$RepoRoot,
        [double]$MaxSizeGiB
    )

    if ($env:ELVES_SKIP_CARGO_CACHE_CLEANUP -eq "1") {
        Write-Output "[INFO] Cargo cache cleanup skipped by environment"
        return
    }

    $cleanupScript = Join-Path $RepoRoot "scripts\cleanup-cargo-cache.ps1"
    if (!(Test-Path -LiteralPath $cleanupScript)) {
        Write-Warning "Cargo cache cleanup script not found: $cleanupScript"
        return
    }

    try {
        & $cleanupScript -RepoRoot $RepoRoot -MaxSizeGiB $MaxSizeGiB -Background
    }
    catch {
        Write-Warning "Unable to schedule Cargo cache cleanup: $($_.Exception.Message)"
    }
}

$RepoRoot = Resolve-RepoRoot
$ResolvedVersion = Resolve-WorkspaceVersion -RepoRoot $RepoRoot
$DistAppDir = Join-Path $RepoRoot "dist\windows\app"
$InstallerScriptDir = Join-Path $RepoRoot "scripts\installer\windows"
$InstallerScript = Join-Path $InstallerScriptDir "Elves.nsi"
$InstallerPath = Join-Path $RepoRoot "dist\windows\Elves-$ResolvedVersion-windows-x64-setup.exe"
if ($env:CARGO_TARGET_DIR) {
    if ([System.IO.Path]::IsPathRooted($env:CARGO_TARGET_DIR)) {
        $CargoTargetDir = [System.IO.Path]::GetFullPath($env:CARGO_TARGET_DIR)
    }
    else {
        $CargoTargetDir = [System.IO.Path]::GetFullPath(
            (Join-Path $RepoRoot $env:CARGO_TARGET_DIR)
        )
    }
}
else {
    $CargoTargetDir = Join-Path $RepoRoot "target"
}
if ($env:CARGO_BUILD_TARGET) { $CargoTargetDir = Join-Path $CargoTargetDir $env:CARGO_BUILD_TARGET }
$ReleaseDir = Join-Path $CargoTargetDir $Profile
$ReleaseMirrorDir = Join-Path $CargoTargetDir "release"
$installerClock = [Diagnostics.Stopwatch]::StartNew()

$NodePath = Resolve-ToolPath -Name "node.exe" -ExplicitPath "" -FallbackPaths @()
$NpmPath = Resolve-ToolPath -Name "npm.cmd" -ExplicitPath "" -FallbackPaths @()
$CargoPath = Resolve-ToolPath -Name "cargo.exe" -ExplicitPath "" -FallbackPaths @()
$NsisPath = Resolve-ToolPath `
    -Name "makensis" `
    -ExplicitPath $MakensisPath `
    -FallbackPaths @(
        "C:\Program Files\NSIS\makensis.exe",
        "C:\Program Files\NSIS\Bin\makensis.exe",
        "C:\Program Files (x86)\NSIS\makensis.exe",
        "C:\Program Files (x86)\NSIS\Bin\makensis.exe"
    )

Write-Output "[INFO] Repo: $RepoRoot"
Write-Output "[INFO] Version: $ResolvedVersion"
Write-Output "[INFO] makensis: $NsisPath"
Write-Output "[INFO] Cargo target: $CargoTargetDir"

function Assert-WindowsGuiPe {
    param([string]$ExecutablePath)

    # 仅读取 PE 头前 4 KiB 校验 Windows x64 GUI 子系统，避免整文件读入内存。
    $header = New-Object byte[] 4096
    $stream = [IO.File]::OpenRead($ExecutablePath)
    try {
        $bytesRead = $stream.Read($header, 0, $header.Length)
    }
    finally {
        $stream.Dispose()
    }
    if ($bytesRead -lt 256 -or $header[0] -ne 0x4d -or $header[1] -ne 0x5a) {
        throw "Invalid PE executable: $ExecutablePath"
    }
    $peOffset = [BitConverter]::ToInt32($header, 0x3c)
    if ($peOffset -lt 0 -or $peOffset + 96 -ge $bytesRead) {
        throw "Invalid PE header offset in: $ExecutablePath"
    }
    if ([BitConverter]::ToUInt32($header, $peOffset) -ne 0x4550 -or
        [BitConverter]::ToUInt16($header, $peOffset + 4) -ne 0x8664 -or
        [BitConverter]::ToUInt16($header, $peOffset + 24 + 68) -ne 2) {
        throw "Elves client must be a Windows x64 GUI executable: $ExecutablePath"
    }
}

$BuildInputVerifier = Join-Path $RepoRoot "scripts\verify-windows-build-inputs.mjs"
$ToolRuntimeVerifier = Join-Path $RepoRoot "scripts\verify-tool-runtime.mjs"
$PayloadPacker = Join-Path $RepoRoot "scripts\pack-installer-payload.mjs"
# 用户要求已修复功能不能因构建基线回退；编译前核对服务协议及压缩恢复，复制前后再核对完整资源。
Invoke-Checked -FilePath $NodePath -Arguments @($BuildInputVerifier, $RepoRoot, "--source-only") -WorkingDirectory $RepoRoot
Invoke-Checked -FilePath $NodePath -Arguments @($ToolRuntimeVerifier, $RepoRoot, "--source-only") -WorkingDirectory $RepoRoot
# 工作区前端构建、Harness 资源校验与独立管理器前端准备（内容缓存命中时跳过完整 Vite 构建）统一在 Cargo 之前完成。
$frontendClock = [Diagnostics.Stopwatch]::StartNew()
Invoke-Checked -FilePath $NpmPath -Arguments @("run", "workspace:build") -WorkingDirectory $RepoRoot
Invoke-Checked -FilePath $NpmPath -Arguments @("--prefix", "apps/elves-management", "run", "check:harness") -WorkingDirectory $RepoRoot
Invoke-Checked -FilePath $NpmPath -Arguments @("--prefix", "apps/elves-management", "run", "build:manager") -WorkingDirectory $RepoRoot
Write-Output "[TIME] Frontend & harness check: $([math]::Round($frontendClock.Elapsed.TotalSeconds, 2)) s"
# 用户要求日常编译提速：安装包默认仍用 release；显式 -Profile release-fast 仅用于本机调试包。
# 用户要求提升安装包编译速度：客户端、独立代理管理器与安装载荷解压器在单次 Cargo 调用中并行编译，
# 统一 feature 解析并避免公共依赖（elves-core/tauri/tokio）重复编译；elves-unpack 仅用于安装阶段临时解压，不安装到目标目录。
$cargoClock = [Diagnostics.Stopwatch]::StartNew()
Invoke-Checked -FilePath $CargoPath -Arguments @(
    "build", "--locked", "--profile", $Profile,
    "-p", "elves", "--bin", "elves",
    "-p", "elves-manager", "--bin", "elves-manager",
    "-p", "elves-callback", "--bin", "elves-callback",
    "-p", "elves-unpack", "--bin", "elves-unpack"
) -WorkingDirectory $RepoRoot
Write-Output "[TIME] Cargo ($Profile, elves + elves-manager + elves-callback + elves-unpack): $([math]::Round($cargoClock.Elapsed.TotalSeconds, 2)) s"

New-Item -ItemType Directory -Path $DistAppDir -Force | Out-Null
New-Item -ItemType Directory -Path $ReleaseMirrorDir -Force | Out-Null
$ClientExe = Join-Path $ReleaseDir "elves.exe"
$ManagerExe = Join-Path $ReleaseDir "elves-manager.exe"
$CallbackExe = Join-Path $ReleaseDir "elves-callback.exe"
$UnpackExe = Join-Path $ReleaseDir "elves-unpack.exe"
foreach ($artifact in @($ClientExe, $ManagerExe, $CallbackExe, $UnpackExe)) {
    if (!(Test-Path -LiteralPath $artifact)) {
        throw "Expected release artifact not found: $artifact"
    }
}
Assert-WindowsGuiPe -ExecutablePath $ClientExe
Assert-WindowsGuiPe -ExecutablePath $CallbackExe

# 用户要求去除 Windows 便携版（本地与 GitHub 均不再提供便携副本）；清理历史遗留的便携版文件。
$DistWindowsDir = Join-Path $RepoRoot "dist\windows"
foreach ($obsoletePortablePattern in @("Elves-*-windows-x64.exe", "Elves-*-windows-x64.exe.previous-*", "Elves-*-windows-x64-build-info.json")) {
    Get-ChildItem -LiteralPath $DistWindowsDir -Filter $obsoletePortablePattern -File -ErrorAction SilentlyContinue | ForEach-Object {
        Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
    }
}

# 清理历史旧管理器与过渡期回调程序名；当前安装输入明确保留 Elves 客户端、独立代理管理器、无窗口轻量回调器及打包用临时解压器。
foreach ($obsoleteName in @("elves-management.exe", "elves-cmd.exe")) {
    Remove-Item -LiteralPath (Join-Path $DistAppDir $obsoleteName) -Force -ErrorAction SilentlyContinue
}
# 旧版构建目录可能留下分散工具；它们已内嵌客户端，安装输入只保留单个程序。
$obsoleteTools = Join-Path $DistAppDir "tools"
if (Test-Path -LiteralPath $obsoleteTools) {
    $resolvedTools = (Resolve-Path -LiteralPath $obsoleteTools).Path
    $resolvedApp = (Resolve-Path -LiteralPath $DistAppDir).Path.TrimEnd('\') + '\'
    if (-not $resolvedTools.StartsWith($resolvedApp, [StringComparison]::OrdinalIgnoreCase)) {
        throw "旧工具目录不在安装输入目录内：$resolvedTools"
    }
    Remove-Item -LiteralPath $resolvedTools -Recurse -Force
}

$verifyClock = [Diagnostics.Stopwatch]::StartNew()
Invoke-Checked -FilePath $NodePath -Arguments @($BuildInputVerifier, $RepoRoot, $ReleaseDir) -WorkingDirectory $RepoRoot
# Elves 客户端自带本机后台工具；独立管理器只负责管理代理和会话，不重复嵌入工具。
Invoke-Checked -FilePath $NodePath -Arguments @($ToolRuntimeVerifier, $RepoRoot, "--embedded", $ClientExe) -WorkingDirectory $RepoRoot
foreach ($artifact in @($ClientExe, $ManagerExe, $CallbackExe, $UnpackExe)) {
    $sourceHash = (Get-FileHash -LiteralPath $artifact -Algorithm SHA256).Hash
    $leafName = Split-Path -Leaf $artifact
    # target/release 中的 exe 与 deps 产物是硬链接，需先删除再复制，避免改写 cargo 缓存
    $mirrorPath = Join-Path $ReleaseMirrorDir $leafName
    if ([IO.Path]::GetFullPath($mirrorPath) -ne [IO.Path]::GetFullPath($artifact)) {
        Remove-Item -LiteralPath $mirrorPath -Force -ErrorAction SilentlyContinue
        Copy-Item -LiteralPath $artifact -Destination $mirrorPath -Force
        if ((Get-FileHash -LiteralPath $mirrorPath -Algorithm SHA256).Hash -ne $sourceHash) {
            throw "Mirrored artifact SHA-256 mismatch: $mirrorPath"
        }
    }
    $stagedPath = Join-Path $DistAppDir $leafName
    Copy-Item -LiteralPath $artifact -Destination $stagedPath -Force
    # 用户要求缩短打包耗时同时保留复制后完整性校验：源产物已完成完整内嵌资源与工具字节核对，
    # 复制后改用 SHA-256 逐字节比对，避免对百兆级 EXE 重复执行两遍全量字节扫描。
    if ((Get-FileHash -LiteralPath $stagedPath -Algorithm SHA256).Hash -ne $sourceHash) {
        throw "Staged artifact SHA-256 mismatch: $stagedPath"
    }
}
Write-Output "[TIME] Verify & stage: $([math]::Round($verifyClock.Elapsed.TotalSeconds, 2)) s"

# 用户要求消除 NSIS 单线程 LZMA 耗时瓶颈：使用 Node 多线程 zstd 预压主程序载荷，NSIS 层关闭二次压缩。
$payloadArgs = @($PayloadPacker, $DistAppDir)
if ($FastCompression) {
    $payloadArgs += "--fast"
}
$payloadClock = [Diagnostics.Stopwatch]::StartNew()
Invoke-Checked -FilePath $NodePath -Arguments $payloadArgs -WorkingDirectory $RepoRoot
Write-Output "[TIME] Payload zstd: $([math]::Round($payloadClock.Elapsed.TotalSeconds, 2)) s"

$nsisArguments = @("/INPUTCHARSET", "UTF8", "/DVERSION=$ResolvedVersion", $InstallerScript)
$nsisClock = [Diagnostics.Stopwatch]::StartNew()
Invoke-Checked -FilePath $NsisPath -Arguments $nsisArguments -WorkingDirectory $InstallerScriptDir
Write-Output "[TIME] NSIS: $([math]::Round($nsisClock.Elapsed.TotalSeconds, 2)) s"

if (!(Test-Path -LiteralPath $InstallerPath)) {
    throw "Installer was not created: $InstallerPath"
}

$InstallerItem = Get-Item -LiteralPath $InstallerPath
$Length = $InstallerItem.Length
$LastWriteTime = $InstallerItem.LastWriteTime
Write-Output "[OK] Installer: $InstallerPath"
Write-Output "[OK] Size: $Length bytes"
Write-Output "[OK] Updated: $LastWriteTime"
Write-Output "[TIME] Installer total: $([math]::Round($installerClock.Elapsed.TotalSeconds, 2)) s"

Start-CargoCacheCleanup -RepoRoot $RepoRoot -MaxSizeGiB 20
