[CmdletBinding()]
param(
    [string]$RepositoryRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "../..")).Path,
    [string]$JavaHome = "",
    [string]$AndroidHome = "",
    [string]$GradlePath = ""
)

$ErrorActionPreference = "Stop"
# 用户要求签名保存在项目内并重复使用；此入口只读取配置，缺失时失败，不自动换证书。
$settingsFile = Join-Path $PSScriptRoot "signing.json"
if (-not (Test-Path -LiteralPath $settingsFile -PathType Leaf)) {
    throw "缺少项目正式签名配置：signing/android/signing.json"
}
$settings = Get-Content -LiteralPath $settingsFile -Raw -Encoding utf8 | ConvertFrom-Json
$keystore = Join-Path $PSScriptRoot $settings.storeFile
if (-not (Test-Path -LiteralPath $keystore -PathType Leaf)) { throw "项目正式签名 keystore 不存在。" }
$signingValues = @{
    CODEX_ELVES_ANDROID_KEYSTORE = (Resolve-Path -LiteralPath $keystore).Path
    CODEX_ELVES_ANDROID_STORE_PASSWORD = $settings.storePassword
    CODEX_ELVES_ANDROID_KEY_ALIAS = $settings.keyAlias
    CODEX_ELVES_ANDROID_KEY_PASSWORD = $settings.keyPassword
}
foreach ($value in $signingValues.Values) {
    if ([string]::IsNullOrWhiteSpace($value)) { throw "项目正式签名配置不完整。" }
}
$previous = @{}
try {
    foreach ($name in $signingValues.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
        [Environment]::SetEnvironmentVariable($name, $signingValues[$name], "Process")
    }
    $parameters = @{
        Configuration = "Release"
        JavaHome = $(if ($JavaHome) { $JavaHome } else { $settings.javaHome })
        AndroidHome = $(if ($AndroidHome) { $AndroidHome } else { $settings.androidHome })
    }
    if ($GradlePath) { $parameters.GradlePath = $GradlePath }
    & (Join-Path $RepositoryRoot "scripts/build-android.ps1") @parameters
    if ($LASTEXITCODE -ne 0) { throw "Android 正式构建失败，退出码：$LASTEXITCODE" }
} finally {
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], "Process")
    }
}
