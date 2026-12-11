[CmdletBinding()]
param(
    [ValidateSet("Status", "Snapshot", "InspectThread", "ReloadThread", "RebindNativeId")]
    [string]$Action = "Status",
    [string]$ThreadId = "",
    [string]$NewNativeId = "",
    [string]$Reason = "",
    [switch]$DebugEdition
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# 用户要求（2026-12-11）：支持 -DebugEdition 一键指向 ~/.elves-debug，供 AI CUA / DevTools 对 Debug 并存版执行验收诊断。
$defaultStateDirName = if ($DebugEdition) { ".elves-debug" } else { ".elves" }
$executableHintName = if ($DebugEdition) { "elves-debug.exe" } else { "elves.exe" }
$stateDirectory = if (-not [string]::IsNullOrWhiteSpace($env:ELVES_STATE_DIR)) {
    if (-not [System.IO.Path]::IsPathRooted($env:ELVES_STATE_DIR)) {
        throw "环境变量 ELVES_STATE_DIR 必须是绝对路径（当前：$($env:ELVES_STATE_DIR)）。"
    }
    $env:ELVES_STATE_DIR
} else {
    Join-Path ([Environment]::GetFolderPath("UserProfile")) $defaultStateDirName
}
$devtoolsEndpointPath = Join-Path $stateDirectory "devtools-endpoint.json"
$harnessEndpointPath = Join-Path $stateDirectory "harness-service.json"

function Get-OptionalProperty($Object, [string]$Name, $Default = $null) {
    if ($null -eq $Object) {
        return $Default
    }
    $prop = $Object.PSObject.Properties[$Name]
    if ($null -eq $prop) {
        return $Default
    }
    return $prop.Value
}

function Read-JsonFile([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return $null
    }
    $raw = Get-Content -Raw -Encoding UTF8 -LiteralPath $Path
    if ([string]::IsNullOrWhiteSpace($raw)) {
        return $null
    }
    return $raw | ConvertFrom-Json
}

# 统一使用 .NET HttpWebRequest 直连回环（禁用系统代理 Proxy = $null）并显式按 UTF-8 解码响应，
# 解决 Windows PowerShell 5.1 下 Invoke-RestMethod 将无 charset 的 application/json 按 ISO-8859-1 解码导致中文乱码的问题。
function Invoke-LoopbackJson {
    param(
        [Parameter(Mandatory = $true)][string]$Uri,
        [ValidateSet("GET", "POST")][string]$Method = "GET",
        [hashtable]$Headers = @{},
        [string]$JsonBody = $null,
        [int]$TimeoutSec = 30
    )

    $request = [System.Net.HttpWebRequest]::Create($Uri)
    $request.Method = $Method
    $request.Proxy = $null
    $request.Timeout = $TimeoutSec * 1000
    $request.ReadWriteTimeout = $TimeoutSec * 1000
    $request.KeepAlive = $false
    foreach ($entry in $Headers.GetEnumerator()) {
        $request.Headers.Add([string]$entry.Key, [string]$entry.Value)
    }

    if ($Method -eq "POST") {
        $request.ContentType = "application/json; charset=utf-8"
        $payloadBytes = [System.Text.Encoding]::UTF8.GetBytes($(if ($null -eq $JsonBody) { "{}" } else { $JsonBody }))
        $request.ContentLength = $payloadBytes.Length
        $reqStream = $request.GetRequestStream()
        try {
            $reqStream.Write($payloadBytes, 0, $payloadBytes.Length)
        } finally {
            $reqStream.Dispose()
        }
    }

    try {
        $response = [System.Net.HttpWebResponse]$request.GetResponse()
        try {
            $reader = New-Object System.IO.StreamReader($response.GetResponseStream(), [System.Text.Encoding]::UTF8)
            try {
                $text = $reader.ReadToEnd()
            } finally {
                $reader.Dispose()
            }
            if ([string]::IsNullOrWhiteSpace($text)) {
                return $null
            }
            return $text | ConvertFrom-Json
        } finally {
            $response.Dispose()
        }
    } catch [System.Net.WebException] {
        $detail = $_.Exception.Message
        if ($null -ne $_.Exception.Response) {
            $errResp = $_.Exception.Response
            try {
                $errReader = New-Object System.IO.StreamReader($errResp.GetResponseStream(), [System.Text.Encoding]::UTF8)
                try {
                    $errText = $errReader.ReadToEnd()
                } finally {
                    $errReader.Dispose()
                }
                if (-not [string]::IsNullOrWhiteSpace($errText)) {
                    try {
                        $errObj = $errText | ConvertFrom-Json
                        $errMsg = Get-OptionalProperty $errObj "message" $null
                        if (-not [string]::IsNullOrWhiteSpace([string]$errMsg)) {
                            $detail = [string]$errMsg
                        } else {
                            $detail = $errText.Trim()
                        }
                    } catch {
                        $detail = $errText.Trim()
                    }
                }
            } finally {
                $errResp.Dispose()
            }
        }
        throw $detail
    }
}

function Invoke-HarnessDiagnostics([hashtable]$Payload) {
    $endpoint = Read-JsonFile $harnessEndpointPath
    if ($null -eq $endpoint) {
        throw "未找到本机 Harness 后台端点（$harnessEndpointPath），请先启动 Elves。"
    }
    $protocolVersion = [int](Get-OptionalProperty $endpoint "protocolVersion" 0)
    $port = [int](Get-OptionalProperty $endpoint "port" 0)
    $token = [string](Get-OptionalProperty $endpoint "token" "")
    if ($protocolVersion -lt 13 -or $port -lt 1 -or $port -gt 65535 -or $token -notmatch "^[a-f0-9]{64}$") {
        throw "本机 Harness 后台端点版本过旧或无效（protocolVersion=$protocolVersion，需要 >= 13），请先更新并重启 Elves。"
    }
    $body = $Payload | ConvertTo-Json -Compress -Depth 10
    $result = Invoke-LoopbackJson `
        -Uri "http://127.0.0.1:$port/admin/diagnostics" `
        -Method "POST" `
        -Headers @{ Authorization = "Bearer $token" } `
        -JsonBody $body `
        -TimeoutSec 30
    $status = [string](Get-OptionalProperty $result "status" "")
    if ($status -ne "ok") {
        $msg = [string](Get-OptionalProperty $result "message" "")
        if ([string]::IsNullOrWhiteSpace($msg)) {
            $msg = "本机 Harness 后台拒绝了诊断/维护请求。"
        }
        throw $msg
    }
    return $result
}

if ($Action -eq "Status") {
    $endpoint = Read-JsonFile $devtoolsEndpointPath
    if ($null -eq $endpoint) {
        [pscustomobject]@{
            enabled = $false
            running = $false
            endpointFile = $devtoolsEndpointPath
            hint = "当前未开启 AI 远程调试。请在 Elves 顶栏选择「帮助 → 开启 AI 远程调试」（零重启即时生效），或以 --remote-debugging-port=auto 启动 $executableHintName。"
        } | ConvertTo-Json -Depth 10
        return
    }
    $port = [int](Get-OptionalProperty $endpoint "port" 0)
    $baseUrl = "http://127.0.0.1:$port"
    $version = $null
    $targets = @()
    $reachable = $false
    $probeError = $null
    if ($port -lt 1024 -or $port -gt 65535) {
        $probeError = "端点文件中的端口无效（port=$port）。"
    } else {
        try {
            $version = Invoke-LoopbackJson -Uri "$baseUrl/json/version" -Method "GET" -TimeoutSec 3
            $rawTargets = Invoke-LoopbackJson -Uri "$baseUrl/json/list" -Method "GET" -TimeoutSec 3
            $targets = @($rawTargets | ForEach-Object {
                if ($null -ne $_) {
                    [pscustomobject]@{
                        id = Get-OptionalProperty $_ "id" $null
                        type = Get-OptionalProperty $_ "type" $null
                        title = Get-OptionalProperty $_ "title" $null
                        url = Get-OptionalProperty $_ "url" $null
                        webSocketDebuggerUrl = Get-OptionalProperty $_ "webSocketDebuggerUrl" $null
                    }
                }
            })
            $reachable = $true
        } catch {
            $probeError = $_.Exception.Message
        }
    }
    $wsUrl = Get-OptionalProperty $version "webSocketDebuggerUrl" (Get-OptionalProperty $endpoint "webSocketDebuggerUrl" $null)
    $browserName = Get-OptionalProperty $version "Browser" (Get-OptionalProperty $endpoint "browser" $null)
    [pscustomobject]@{
        enabled = $true
        running = $reachable
        mode = Get-OptionalProperty $endpoint "mode" $null
        pid = Get-OptionalProperty $endpoint "pid" $null
        port = $port
        browserUrl = $baseUrl
        webSocketDebuggerUrl = $wsUrl
        browser = $browserName
        startedAtMs = Get-OptionalProperty $endpoint "startedAtMs" $null
        endpointFile = $devtoolsEndpointPath
        targets = $targets
        probeError = $probeError
        chromeDevtoolsMcpHint = "chrome-devtools MCP 可直接连接 --browserUrl $baseUrl"
    } | ConvertTo-Json -Depth 15
    return
}

if ($Action -eq "Snapshot") {
    $payload = @{ mode = "harnessSnapshot" }
    if (-not [string]::IsNullOrWhiteSpace($ThreadId)) {
        $payload["threadId"] = $ThreadId.Trim()
    }
    Invoke-HarnessDiagnostics $payload | ConvertTo-Json -Depth 20
    return
}

if ($Action -eq "InspectThread") {
    if ([string]::IsNullOrWhiteSpace($ThreadId)) {
        throw "InspectThread 需要指定 -ThreadId（例如 antigravity-<uuid>）。"
    }
    Invoke-HarnessDiagnostics @{
        mode = "inspectThread"
        threadId = $ThreadId.Trim()
    } | ConvertTo-Json -Depth 20
    return
}

if ($Action -eq "ReloadThread") {
    if ([string]::IsNullOrWhiteSpace($ThreadId)) {
        throw "ReloadThread 需要指定 -ThreadId（例如 antigravity-<uuid>）。"
    }
    Invoke-HarnessDiagnostics @{
        mode = "reloadThreadFromDisk"
        threadId = $ThreadId.Trim()
    } | ConvertTo-Json -Depth 20
    return
}

if ($Action -eq "RebindNativeId") {
    if ([string]::IsNullOrWhiteSpace($ThreadId) -or [string]::IsNullOrWhiteSpace($NewNativeId)) {
        throw "RebindNativeId 需要同时指定 -ThreadId 与 -NewNativeId。"
    }
    $payload = @{
        mode = "rebindAntigravityNativeId"
        threadId = $ThreadId.Trim()
        newNativeId = $NewNativeId.Trim()
    }
    if (-not [string]::IsNullOrWhiteSpace($Reason)) {
        $payload["reason"] = $Reason.Trim()
    }
    Invoke-HarnessDiagnostics $payload | ConvertTo-Json -Depth 20
    return
}
