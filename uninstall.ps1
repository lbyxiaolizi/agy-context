# ==============================================================================
# Antigravity Context & Token Inspector (agy-context) Uninstaller for Windows
# ==============================================================================

$ErrorActionPreference = "Stop"
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

$userDir = $env:USERPROFILE
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$targetPluginDir = Join-Path $userDir ".gemini\config\plugins\agy-context"
$targetSidecarDir = Join-Path $userDir ".gemini\config\sidecars\agy-context"
$appDataBase = if ($env:ANTIGRAVITY_APP_DATA_DIR) { $env:ANTIGRAVITY_APP_DATA_DIR } else { Join-Path $userDir ".gemini\antigravity" }
$targetSidecarData = Join-Path $appDataBase "sidecar_data"
$targetPluginData = Join-Path $appDataBase "plugin_data\agy-context"
$backupDataDir = if ($env:AGY_CONTEXT_BACKUP_DIR) { $env:AGY_CONTEXT_BACKUP_DIR } else { Join-Path $userDir ".gemini\agy-context-backups" }
$cfgPath = Join-Path $userDir ".gemini\config\config.json"

function Invoke-LocalJsonRequest {
    param(
        [string]$Uri,
        [string]$Method = "GET",
        [hashtable]$Headers = @{},
        [string]$Body = $null,
        [int]$TimeoutSec = 3
    )
    $prevCallback = $null
    try {
        $params = @{
            Uri = $Uri
            Method = $Method
            Headers = $Headers
            TimeoutSec = $TimeoutSec
            ErrorAction = "Stop"
        }
        if ($Body) { $params.Body = $Body }
        if ($Uri.StartsWith("https://", [System.StringComparison]::OrdinalIgnoreCase)) {
            if ($PSVersionTable.PSVersion.Major -ge 6) {
                $params.SkipCertificateCheck = $true
            } else {
                $prevCallback = [System.Net.ServicePointManager]::ServerCertificateValidationCallback
                [System.Net.ServicePointManager]::ServerCertificateValidationCallback = { $true }
            }
        }
        return Invoke-RestMethod @params
    } finally {
        if ($Uri.StartsWith("https://", [System.StringComparison]::OrdinalIgnoreCase) -and $PSVersionTable.PSVersion.Major -lt 6) {
            [System.Net.ServicePointManager]::ServerCertificateValidationCallback = $prevCallback
        }
    }
}

function Find-AntigravityLsEndpoints {
    $endpoints = @()
    if ($env:ANTIGRAVITY_LS_ADDRESS -and $env:ANTIGRAVITY_CSRF_TOKEN) {
        $addrPort = ($env:ANTIGRAVITY_LS_ADDRESS -split ":")[-1]
        if ($addrPort) {
            $endpoints += @{ protocol = "http"; port = [int]$addrPort; csrf = $env:ANTIGRAVITY_CSRF_TOKEN }
        }
    }

    $logCandidates = @(
        (Join-Path $env:APPDATA "Antigravity\logs\main.log"),
        (Join-Path $env:LOCALAPPDATA "Antigravity\logs\main.log")
    )
    $logPort = $null
    $logCsrf = $null
    foreach ($logPath in $logCandidates) {
        if (Test-Path $logPath) {
            try {
                $content = [System.IO.File]::ReadAllText($logPath, [System.Text.Encoding]::UTF8)
                $matchesAll = [regex]::Matches($content, 'Reloading all windows with URL:\s*https://127\.0\.0\.1:(\d+)')
                if ($matchesAll.Count -gt 0) {
                    $logPort = [int]$matchesAll[$matchesAll.Count - 1].Groups[1].Value
                    break
                }
            } catch {}
        }
    }

    $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object {
            $_.Name -in @("language_server.exe", "language_server_windows_x64.exe") -or
            ($_.CommandLine -like "*language_server*")
        }

    $anyCsrf = $null
    foreach ($proc in $procs) {
        if ($proc.CommandLine -match '--csrf_token\s+([^\s"'']+)') {
            $anyCsrf = $matches[1]
            break
        }
    }

    if ($logPort) {
        try {
            $prevCb = $null
            if ($PSVersionTable.PSVersion.Major -lt 6) {
                $prevCb = [System.Net.ServicePointManager]::ServerCertificateValidationCallback
                [System.Net.ServicePointManager]::ServerCertificateValidationCallback = { $true }
            }
            try {
                $webParams = @{ Uri = "https://127.0.0.1:$logPort/"; TimeoutSec = 2; ErrorAction = "Stop" }
                if ($PSVersionTable.PSVersion.Major -ge 6) { $webParams.SkipCertificateCheck = $true }
                $html = (Invoke-WebRequest @webParams).Content
                if ($html -match '"csrfToken"\s*:\s*"([^"]+)"') {
                    $logCsrf = $matches[1]
                }
            } finally {
                if ($PSVersionTable.PSVersion.Major -lt 6) {
                    [System.Net.ServicePointManager]::ServerCertificateValidationCallback = $prevCb
                }
            }
        } catch {}
        $useCsrf = if ($logCsrf) { $logCsrf } else { $anyCsrf }
        if ($useCsrf) {
            $endpoints += @{ protocol = "https"; port = $logPort; csrf = $useCsrf }
        }
    }

    foreach ($proc in $procs) {
        $procToken = $anyCsrf
        if ($proc.CommandLine -match '--csrf_token\s+([^\s"'']+)') {
            $procToken = $matches[1]
        }
        if (-not $procToken) { continue }
        $conns = Get-NetTCPConnection -OwningProcess $proc.ProcessId -State Listen -ErrorAction SilentlyContinue |
            Where-Object { $_.LocalAddress -eq '127.0.0.1' }
        foreach ($c in $conns) {
            foreach ($proto in @("https", "http")) {
                try {
                    $h = Invoke-LocalJsonRequest -Uri "${proto}://127.0.0.1:$($c.LocalPort)/healthz" -TimeoutSec 1
                    if ($h.status -eq "ok") {
                        $endpoints += @{ protocol = $proto; port = [int]$c.LocalPort; csrf = $procToken }
                        break
                    }
                } catch {}
            }
        }
    }
    return $endpoints
}

Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host "  Antigravity Context Inspector (agy-context) Uninstaller        " -ForegroundColor Cyan
Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Stop Sidecar BEFORE removing files (defer RefreshMcpServers until plugin & config.json are gone)
Write-Host "[1/4] Stopping background Sidecar daemon..." -ForegroundColor Yellow

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$helperRoot = if (Test-Path (Join-Path $targetPluginDir "scripts\updater.mjs")) {
    $targetPluginDir
} elseif (Test-Path (Join-Path $scriptDir "scripts\updater.mjs")) {
    $scriptDir
} else {
    $null
}

$stopped = $false
$lsEndpoints = @()

if ($nodeCmd -and $helperRoot) {
    try {
        $updaterUrl = [System.Uri]::new((Join-Path $helperRoot "scripts\updater.mjs")).AbsoluteUri
        $analyzerUrl = [System.Uri]::new((Join-Path $helperRoot "scripts\context-analyzer.mjs")).AbsoluteUri
        $jsCmd = "(async()=>{const u=await import(process.argv[1]);const ca=await import(process.argv[2]);const a=await ca.getLanguageServerAuth(true).catch(()=>null);const c=(a?.candidates?.length?a.candidates:(a?.port?[{port:a.port,protocol:a.protocol||'http',csrf:a.csrf||''}]:[])).filter(x=>x&&x.port&&x.csrf);const r=await u.reloadPluginServices({mode:'stop',skipMcp:true});console.log(JSON.stringify({ok:Boolean(r?.ok),candidates:c}));})().catch(()=>console.log(JSON.stringify({ok:false,candidates:[]})))"
        $stopRaw = (& node -e $jsCmd $updaterUrl $analyzerUrl 2>$null) -join "`n"
        if ($stopRaw) {
            $parsed = $stopRaw | ConvertFrom-Json
            if ($parsed.candidates) { $lsEndpoints = @($parsed.candidates) }
            if ($parsed.ok) {
                $stopped = $true
                Write-Host "      [OK] Background Sidecar stopped." -ForegroundColor Green
            }
        }
    } catch {}
}

if (-not $stopped) {
    $psEndpoints = Find-AntigravityLsEndpoints
    if ($lsEndpoints.Count -eq 0 -and $psEndpoints.Count -gt 0) {
        $lsEndpoints = $psEndpoints
    }
    foreach ($ep in $psEndpoints) {
        $headers = @{
            "Content-Type" = "application/json"
            "Connect-Protocol-Version" = "1"
            "x-codeium-csrf-token" = $ep.csrf
        }
        foreach ($sid in @("agy-context/context-panel", "agy-context")) {
            try {
                $body = (@{ sidecarId = $sid; action = "SIDECAR_ACTION_DISABLE" } | ConvertTo-Json -Compress)
                $null = Invoke-LocalJsonRequest -Uri "$($ep.protocol)://127.0.0.1:$($ep.port)/exa.language_server_pb.LanguageServerService/ManageSidecar" -Method Post -Headers $headers -Body $body -TimeoutSec 2
                $stopped = $true
            } catch {}
        }
        if ($stopped) { break }
    }
    if ($stopped) {
        Write-Host "      [OK] Sidecar stopped via Language Server." -ForegroundColor Green
    } else {
        Write-Host "      [INFO] No active Language Server connection found; proceeding with file removal." -ForegroundColor Gray
    }
}

# 2. Remove plugin, legacy sidecar, runtime flags, and config.json registration (fail loudly on file locks)
Write-Host "[2/4] Removing plugin files and cleaning config.json..." -ForegroundColor Yellow

$removeErrors = @()
function Remove-TargetChecked {
    param([string]$PathToRemove, [string]$Label)
    if (Test-Path $PathToRemove) {
        try {
            Remove-Item -Path $PathToRemove -Recurse -Force -ErrorAction Stop
            Write-Host "      [OK] Removed ${Label}: $PathToRemove" -ForegroundColor Green
        } catch {
            $msg = "Failed to remove ${Label} ($PathToRemove): $($_.Exception.Message)"
            $script:removeErrors += $msg
            Write-Host "      [ERROR] $msg" -ForegroundColor Red
        }
    }
}

Remove-TargetChecked -PathToRemove $targetSidecarDir -Label "legacy sidecar"
Remove-TargetChecked -PathToRemove $targetPluginDir -Label "plugin bundle"
Remove-TargetChecked -PathToRemove (Join-Path $targetSidecarData "agy-context") -Label "legacy sidecar_data"
Remove-TargetChecked -PathToRemove (Join-Path $targetSidecarData "agy-context_context-panel") -Label "sidecar_data"

foreach ($flagName in @("sidecar-runtime.json", "pending-mcp-refresh.flag")) {
    $flagPath = Join-Path $targetPluginData $flagName
    if (Test-Path $flagPath) {
        try {
            Remove-Item -Path $flagPath -Force -ErrorAction Stop
        } catch {
            $script:removeErrors += "Failed to remove $flagPath : $($_.Exception.Message)"
            Write-Host "      [WARN] Could not remove runtime flag ${flagPath}: $($_.Exception.Message)" -ForegroundColor DarkYellow
        }
    }
}

if (Test-Path $cfgPath) {
    try {
        $rawCfg = [System.IO.File]::ReadAllText($cfgPath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
        $cfg = $rawCfg | ConvertFrom-Json
        $changed = $false
        if ($cfg.sidecars -and $cfg.sidecars.'agy-context') {
            $cfg.sidecars.PSObject.Properties.Remove('agy-context')
            $changed = $true
        }
        if ($cfg.sidecars -and $cfg.sidecars.'agy-context/context-panel') {
            $cfg.sidecars.PSObject.Properties.Remove('agy-context/context-panel')
            $changed = $true
        }
        if ($cfg.plugins -and $cfg.plugins.'agy-context') {
            $cfg.plugins.PSObject.Properties.Remove('agy-context')
            $changed = $true
        }
        if ($changed) {
            $json = ($cfg | ConvertTo-Json -Depth 10) + "`n"
            [System.IO.File]::WriteAllText($cfgPath, $json, $utf8NoBom)
            Write-Host "      [OK] Removed agy-context entries from config.json." -ForegroundColor Green
        }
    } catch {
        $msg = "Failed to clean config.json ($cfgPath): $($_.Exception.Message)"
        $removeErrors += $msg
        Write-Host "      [ERROR] $msg" -ForegroundColor Red
    }
}

# 3. Refresh Antigravity MCP server registry AFTER plugin files & config.json entry are deleted
Write-Host "[3/4] Refreshing Antigravity MCP server registry..." -ForegroundColor Yellow
$mcpRefreshed = $false
foreach ($ep in $lsEndpoints) {
    $headers = @{
        "Content-Type" = "application/json"
        "Connect-Protocol-Version" = "1"
        "x-codeium-csrf-token" = $ep.csrf
    }
    $baseLs = "$($ep.protocol)://127.0.0.1:$($ep.port)/exa.language_server_pb.LanguageServerService"
    try {
        $null = Invoke-LocalJsonRequest -Uri "$baseLs/RefreshMcpServers" -Method Post -Headers $headers -Body "{}" -TimeoutSec 3
        $mcpRefreshed = $true
        break
    } catch {
        try {
            $mcpBody = (@{ serverName = "agy-context_dashboard" } | ConvertTo-Json -Compress)
            $null = Invoke-LocalJsonRequest -Uri "$baseLs/RefreshMcpServers" -Method Post -Headers $headers -Body $mcpBody -TimeoutSec 3
            $mcpRefreshed = $true
            break
        } catch {}
    }
}
if ($mcpRefreshed) {
    Write-Host "      [OK] Antigravity MCP server registry refreshed." -ForegroundColor Green
} else {
    Write-Host "      [INFO] Restart Antigravity if MCP tools remain listed in the current session." -ForegroundColor Gray
}

# 4. Report preserved persistent user data and external kernel backups
Write-Host "[4/4] Checking persistent user data and kernel backups..." -ForegroundColor Yellow
if (Test-Path $targetPluginData) {
    Write-Host "      [INFO] Preserved persistent plugin data at: $targetPluginData" -ForegroundColor Gray
    Write-Host "             (Contains saved account vault snapshots and token index.)" -ForegroundColor Gray
} else {
    Write-Host "      [OK] No persistent plugin data directory present." -ForegroundColor Green
}

if (Test-Path $backupDataDir) {
    Write-Host "      [INFO] Preserved original kernel backups at: $backupDataDir" -ForegroundColor Gray
    Write-Host "             (Kept so patched Antigravity binaries can still be restored to stock.)" -ForegroundColor Gray
}

Write-Host ""
if ($removeErrors.Count -gt 0) {
    Write-Host "=================================================================" -ForegroundColor Red
    Write-Host "  Uninstallation finished with errors (close Antigravity & retry)" -ForegroundColor Red
    Write-Host "=================================================================" -ForegroundColor Red
    Write-Host ""
    exit 1
}

Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host "  Uninstallation Complete! All plugin components removed.        " -ForegroundColor Green
Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host ""
