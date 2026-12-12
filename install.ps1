# ==============================================================================
# Antigravity Context & Token Inspector (agy-context) Installer for Windows
# ==============================================================================

$ErrorActionPreference = "Stop"
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)

$userDir = $env:USERPROFILE
$targetPluginDir = Join-Path $userDir ".gemini\config\plugins\agy-context"
$legacySidecarDir = Join-Path $userDir ".gemini\config\sidecars\agy-context"
$appDataBase = if ($env:ANTIGRAVITY_APP_DATA_DIR) { $env:ANTIGRAVITY_APP_DATA_DIR } else { Join-Path $userDir ".gemini\antigravity" }
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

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
            $endpoints += @{ Protocol = "http"; Port = $addrPort; Csrf = $env:ANTIGRAVITY_CSRF_TOKEN }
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
                    $logPort = $matchesAll[$matchesAll.Count - 1].Groups[1].Value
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
            $endpoints += @{ Protocol = "https"; Port = $logPort; Csrf = $useCsrf }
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
                        $endpoints += @{ Protocol = $proto; Port = $c.LocalPort; Csrf = $procToken }
                        break
                    }
                } catch {}
            }
        }
    }
    return $endpoints
}

Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host "  Antigravity Context & Token Inspector (agy-context) Installer  " -ForegroundColor Cyan
Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Environment Pre-flight Check
Write-Host "[1/4] Running Environment Pre-flight Check..." -ForegroundColor Yellow

$convDir = Join-Path $appDataBase "conversations"
if (Test-Path $convDir) {
    $dbCount = (Get-ChildItem -Path $convDir -Filter "*.db" -ErrorAction SilentlyContinue).Count
    Write-Host "      [OK] Antigravity Conversation Storage: $dbCount database(s) found" -ForegroundColor Green
} elseif (Test-Path $appDataBase) {
    Write-Host "      [INFO] Antigravity Storage: Initialized (conversation databases will appear after first chat)" -ForegroundColor Gray
} else {
    Write-Host "      [INFO] Antigravity directory ($appDataBase) will be auto-created on launch" -ForegroundColor Gray
}

# 1.2 Check Node.js in PATH (required by mcp_config.json) & Antigravity Embedded Runtime
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$agyNodePath = Join-Path $env:APPDATA "Antigravity\bin\agy-node.cmd"
$hasWinSqlite = Test-Path "$env:SystemRoot\System32\winsqlite3.dll"
$hasSqliteCli = [bool](Get-Command sqlite3 -ErrorAction SilentlyContinue)

if ($nodeCmd) {
    $nodeVer = ""
    try { $nodeVer = (& node -v 2>$null).Trim() } catch {}
    Write-Host "      [OK] System Node.js in PATH: Found ($nodeVer at $($nodeCmd.Source))" -ForegroundColor Green
} else {
    Write-Host "      [WARN] 'node' was not found in PATH." -ForegroundColor DarkYellow
    Write-Host "             The Fullscreen MCP App Dashboard (mcp_config.json) requires 'node' in PATH." -ForegroundColor DarkYellow
    Write-Host "             Install Node.js >= 18 or add Antigravity's Node binary directory to PATH." -ForegroundColor DarkYellow
}

if (Test-Path $agyNodePath) {
    Write-Host "      [OK] Antigravity Embedded Node (agy-node): Detected (node:sqlite enabled)" -ForegroundColor Green
} else {
    Write-Host "      [INFO] Antigravity runtime (agy-node) will be linked automatically by the IDE" -ForegroundColor Gray
}

if ($hasWinSqlite) {
    Write-Host "      [OK] Windows Native SQLite (winsqlite3.dll): Available" -ForegroundColor Green
} elseif ($hasSqliteCli) {
    Write-Host "      [OK] System sqlite3 CLI: Found in PATH" -ForegroundColor Green
} else {
    Write-Host "      [INFO] Neither winsqlite3.dll nor sqlite3 CLI found; embedded node:sqlite will be used." -ForegroundColor Gray
}

# 2. Build (if source edited) & Install Lean Runtime Plugin Bundle
Write-Host "[2/4] Installing Lean Runtime Plugin Bundle..." -ForegroundColor Yellow

$buildScript = Join-Path $scriptDir "scripts\build-mcp-app.mjs"
$mcpSrcDir = Join-Path $scriptDir "mcp-app\src"
$dashOut = Join-Path $scriptDir "mcp-app\dashboard.html"
if ($nodeCmd -and (Test-Path $buildScript) -and (Test-Path $mcpSrcDir)) {
    $needsBuild = -not (Test-Path $dashOut)
    if (-not $needsBuild) {
        $dashTime = (Get-Item $dashOut).LastWriteTimeUtc
        $watchFiles = @()
        $watchFiles += Get-ChildItem -Path $mcpSrcDir -File -Recurse -ErrorAction SilentlyContinue
        $themeFile = Join-Path $scriptDir "assets\theme.css"
        $vendorFile = Join-Path $scriptDir "mcp-app\vendor\ext-apps-lite.mjs"
        if (Test-Path $themeFile) { $watchFiles += Get-Item $themeFile }
        if (Test-Path $vendorFile) { $watchFiles += Get-Item $vendorFile }
        foreach ($wf in $watchFiles) {
            if ($wf.LastWriteTimeUtc -gt $dashTime) {
                $needsBuild = $true
                break
            }
        }
    }
    if ($needsBuild) {
        Write-Host "      [INFO] Rebuilding mcp-app/dashboard.html from source..." -ForegroundColor Gray
        & node $buildScript
        if ($LASTEXITCODE -ne 0) {
            throw "build-mcp-app.mjs failed with exit code $LASTEXITCODE"
        }
    }
}

$samePluginDir = ($scriptDir.TrimEnd('\/').ToLowerInvariant() -eq $targetPluginDir.TrimEnd('\/').ToLowerInvariant())
if (-not $samePluginDir) {
    foreach ($sub in @("assets", "mcp-app", "scripts", "sidecars\context-panel")) {
        $destSub = Join-Path $targetPluginDir $sub
        if (-not (Test-Path $destSub)) {
            New-Item -ItemType Directory -Force -Path $destSub | Out-Null
        }
    }

    foreach ($f in @("plugin.json", "mcp_config.json", "LICENSE", "README.md", "install.sh", "install.ps1", "uninstall.sh", "uninstall.ps1")) {
        $srcFile = Join-Path $scriptDir $f
        if (Test-Path $srcFile) {
            Copy-Item -Path $srcFile -Destination (Join-Path $targetPluginDir $f) -Force
        }
    }

    foreach ($assetName in @("logo.svg", "theme.css")) {
        $srcAsset = Join-Path $scriptDir "assets\$assetName"
        if (Test-Path $srcAsset) {
            Copy-Item -Path $srcAsset -Destination (Join-Path $targetPluginDir "assets\$assetName") -Force
        }
    }

    if (Test-Path $dashOut) {
        Copy-Item -Path $dashOut -Destination (Join-Path $targetPluginDir "mcp-app\dashboard.html") -Force
    }

    foreach ($sf in @("index.html", "sidecar.css", "server.mjs", "sidecar.json")) {
        $srcSidecar = Join-Path $scriptDir "sidecars\context-panel\$sf"
        if (Test-Path $srcSidecar) {
            Copy-Item -Path $srcSidecar -Destination (Join-Path $targetPluginDir "sidecars\context-panel\$sf") -Force
        }
    }

    Get-ChildItem -Path (Join-Path $scriptDir "scripts") -Filter "*.mjs" -File -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.Name -like "build-*.mjs" -or $_.Name -like "*.test.mjs") { return }
        Copy-Item -Path $_.FullName -Destination (Join-Path $targetPluginDir "scripts\$($_.Name)") -Force
    }
    $psScanner = Join-Path $scriptDir "scripts\native-token-scanner.ps1"
    if (Test-Path $psScanner) {
        Copy-Item -Path $psScanner -Destination (Join-Path $targetPluginDir "scripts\native-token-scanner.ps1") -Force
    }

    $obsoleteItems = @(
        "rules",
        "skills",
        "scripts\agy-patch.py",
        "scripts\__pycache__",
        "scripts\build-artifact.mjs",
        "scripts\build-mcp-app.mjs",
        "sidecars\context-panel\scripts",
        "mcp-app\src",
        "mcp-app\vendor",
        "assets\preview.jpg",
        "assets\preview-modal.jpg",
        "assets\logo.png",
        "assets\logo-readme.svg"
    )
    foreach ($obs in $obsoleteItems) {
        $obsPath = Join-Path $targetPluginDir $obs
        if (Test-Path $obsPath) {
            Remove-Item -Path $obsPath -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    Get-ChildItem -Path (Join-Path $targetPluginDir "scripts") -Filter "*.test.mjs" -File -ErrorAction SilentlyContinue | ForEach-Object {
        Remove-Item -Path $_.FullName -Force -ErrorAction SilentlyContinue
    }

    Write-Host "      [OK] Lean runtime plugin bundle installed to: $targetPluginDir" -ForegroundColor Green
} else {
    foreach ($obs in @("rules", "skills", "scripts\agy-patch.py", "scripts\__pycache__", "sidecars\context-panel\scripts")) {
        $obsPath = Join-Path $targetPluginDir $obs
        if (Test-Path $obsPath) {
            Remove-Item -Path $obsPath -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    Write-Host "      [OK] Plugin directory is current location ($targetPluginDir)" -ForegroundColor Green
}

# 2.2 Ensure plugin is registered & enabled in ~/.gemini/config/config.json (BOM-free UTF-8)
$cfgPath = Join-Path $userDir ".gemini\config\config.json"
if (Test-Path $cfgPath) {
    try {
        $rawCfg = [System.IO.File]::ReadAllText($cfgPath, [System.Text.Encoding]::UTF8).TrimStart([char]0xFEFF)
        $cfg = $rawCfg | ConvertFrom-Json
        $changed = $false
        if (-not $cfg.plugins) {
            $cfg | Add-Member -MemberType NoteProperty -Name "plugins" -Value ([PSCustomObject]@{})
            $changed = $true
        }
        if (-not $cfg.plugins.'agy-context') {
            $cfg.plugins | Add-Member -MemberType NoteProperty -Name "agy-context" -Value ([PSCustomObject]@{ enabled = $true })
            $changed = $true
        } elseif ($cfg.plugins.'agy-context'.enabled -ne $true) {
            $cfg.plugins.'agy-context'.enabled = $true
            $changed = $true
        }
        if ($changed) {
            $json = ($cfg | ConvertTo-Json -Depth 10) + "`n"
            [System.IO.File]::WriteAllText($cfgPath, $json, $utf8NoBom)
            Write-Host "      [OK] Registered agy-context in config.json plugins map." -ForegroundColor Green
        } else {
            Write-Host "      [OK] Plugin agy-context is registered in config.json." -ForegroundColor Green
        }
    } catch {
        Write-Host "      [WARN] Could not update config.json: $($_.Exception.Message)" -ForegroundColor DarkYellow
    }
}

# 3. Clean Legacy Standalone Sidecar (Avoid duplicate items)
Write-Host "[3/4] Checking for legacy standalone sidecar..." -ForegroundColor Yellow
if (Test-Path $legacySidecarDir) {
    Remove-Item -Path $legacySidecarDir -Recurse -Force
    Write-Host "      [OK] Cleaned legacy standalone sidecar." -ForegroundColor Green
} else {
    Write-Host "      [OK] No duplicates found." -ForegroundColor Green
}

# 4. Live Hot-Reload Sidecar (DISABLE -> ENABLE) & MCP Dashboard Server (RefreshMcpServers)
Write-Host "[4/4] Reloading Antigravity Sidecar & MCP Dashboard Server..." -ForegroundColor Yellow
$pluginDataDir = Join-Path $appDataBase "plugin_data\agy-context"
if (-not (Test-Path $pluginDataDir)) {
    New-Item -ItemType Directory -Force -Path $pluginDataDir | Out-Null
}
$pendingFlagPath = Join-Path $pluginDataDir "pending-mcp-refresh.flag"
[System.IO.File]::WriteAllText($pendingFlagPath, ([DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ") + "`n"), $utf8NoBom)

$reloadDone = $false
$updaterPath = Join-Path $targetPluginDir "scripts\updater.mjs"
if ($nodeCmd -and (Test-Path $updaterPath)) {
    try {
        $updaterUrl = [System.Uri]::new($updaterPath).AbsoluteUri
        $jsCmd = "import(process.argv[1]).then(m=>m.reloadPluginServices({mode:'restart',waitForSidecarMs:12000})).then(r=>console.log(JSON.stringify(r||{ok:false}))).catch(e=>console.log(JSON.stringify({ok:false,reason:e?.message||'error'})))"
        $reloadOut = (& node -e $jsCmd $updaterUrl 2>$null) -join "`n"
        if ($reloadOut -and ($reloadOut -match '"ok":true')) {
            $reloadDone = $true
            $method = "rpc"
            if ($reloadOut -match '"method":"([^"]+)"') { $method = $matches[1] }
            Write-Host "      [OK] Sidecar restarted (DISABLE -> ENABLE) & MCP server 'agy-context_dashboard' refreshed via $method." -ForegroundColor Green
        }
    } catch {}
}

if (-not $reloadDone) {
    $endpoints = Find-AntigravityLsEndpoints
    $scOk = $false
    $mcpOk = $false
    foreach ($ep in $endpoints) {
        $headers = @{
            "Content-Type" = "application/json"
            "Connect-Protocol-Version" = "1"
            "x-codeium-csrf-token" = $ep.Csrf
        }
        $baseLs = "$($ep.Protocol)://127.0.0.1:$($ep.Port)/exa.language_server_pb.LanguageServerService"
        if (-not $scOk) {
            $disOk = $false
            try {
                $disBody = (@{ sidecarId = "agy-context/context-panel"; action = "SIDECAR_ACTION_DISABLE" } | ConvertTo-Json -Compress)
                $null = Invoke-LocalJsonRequest -Uri "$baseLs/ManageSidecar" -Method Post -Headers $headers -Body $disBody -TimeoutSec 3
                $disOk = $true
            } catch {}
            if ($disOk) { Start-Sleep -Milliseconds 650 }
            $enOk = $false
            try {
                $enBody = (@{ sidecarId = "agy-context/context-panel"; action = "SIDECAR_ACTION_ENABLE" } | ConvertTo-Json -Compress)
                $null = Invoke-LocalJsonRequest -Uri "$baseLs/ManageSidecar" -Method Post -Headers $headers -Body $enBody -TimeoutSec 3
                $enOk = $true
            } catch {}
            if ($disOk -or $enOk) { $scOk = $true }
        }
        if (-not $mcpOk) {
            try {
                $null = Invoke-LocalJsonRequest -Uri "$baseLs/RefreshMcpServers" -Method Post -Headers $headers -Body "{}" -TimeoutSec 3
                $mcpOk = $true
            } catch {
                try {
                    $mcpBody = (@{ serverName = "agy-context_dashboard" } | ConvertTo-Json -Compress)
                    $null = Invoke-LocalJsonRequest -Uri "$baseLs/RefreshMcpServers" -Method Post -Headers $headers -Body $mcpBody -TimeoutSec 3
                    $mcpOk = $true
                } catch {}
            }
            if ($mcpOk -and (Test-Path $pendingFlagPath)) {
                Remove-Item -Path $pendingFlagPath -Force -ErrorAction SilentlyContinue
            }
        }
        if ($scOk -and $mcpOk) { break }
    }
    if ($scOk -or $mcpOk) {
        $reloadDone = $true
        Write-Host "      [OK] Live reload requested via Connect RPC (Sidecar=$scOk, MCP=$mcpOk)." -ForegroundColor Green
    }
}

if (-not $reloadDone) {
    Write-Host "      [INFO] Could not reach a running Antigravity Language Server from this shell." -ForegroundColor Gray
    Write-Host "             If Antigravity is currently open, restart Antigravity once or refresh 'agy-context_dashboard' in MCP Servers settings." -ForegroundColor Gray
}

Write-Host ""
Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host "  Installation Completed Successfully!                           " -ForegroundColor Green
Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "How to Open (if already open, close & reopen the tab to see latest UI):" -ForegroundColor White
Write-Host "  1. Full-Screen Dashboard: Left Sidebar -> 'Plugins' -> 'Context Inspector'" -ForegroundColor Cyan
Write-Host "  2. Right Side Panel: Top-right '...' -> 'Extensions >' -> 'Context Usage'" -ForegroundColor Cyan
Write-Host "  3. In-chat link: sidecar://agy-context/context-panel/" -ForegroundColor Cyan
Write-Host ""
