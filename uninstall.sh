#!/usr/bin/env bash
# ==============================================================================
# Antigravity Context & Token Inspector (agy-context) Uninstaller for macOS/Linux
# ==============================================================================

USER_DIR="${HOME}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_PLUGIN_DIR="${USER_DIR}/.gemini/config/plugins/agy-context"
TARGET_SIDECAR_DIR="${USER_DIR}/.gemini/config/sidecars/agy-context"
APP_DATA_BASE="${ANTIGRAVITY_APP_DATA_DIR:-${USER_DIR}/.gemini/antigravity}"
TARGET_SIDECAR_DATA="${APP_DATA_BASE}/sidecar_data"
TARGET_PLUGIN_DATA="${APP_DATA_BASE}/plugin_data/agy-context"
TARGET_BACKUP_DIR="${AGY_CONTEXT_BACKUP_DIR:-${USER_DIR}/.gemini/agy-context-backups}"
CFG_PATH="${USER_DIR}/.gemini/config/config.json"

echo "================================================================="
echo "  Antigravity Context Inspector (agy-context) Uninstaller        "
echo "================================================================="
echo ""

# 1. Stop Sidecar first (defer RefreshMcpServers until plugin files & config.json are removed)
echo "[1/4] Stopping background Sidecar daemon..."
STOPPED=0
LS_ENDPOINTS_JSON="[]"
HELPER_ROOT=""
if [ -f "${TARGET_PLUGIN_DIR}/scripts/updater.mjs" ]; then
  HELPER_ROOT="${TARGET_PLUGIN_DIR}"
elif [ -f "${SCRIPT_DIR}/scripts/updater.mjs" ]; then
  HELPER_ROOT="${SCRIPT_DIR}"
fi

if command -v node >/dev/null 2>&1 && [ -n "${HELPER_ROOT}" ]; then
  STOP_OUT=$(node -e '
    (async () => {
      const u = await import(process.argv[1]);
      const ca = await import(process.argv[2]);
      const auth = await ca.getLanguageServerAuth(true).catch(() => null);
      const candidates = (auth?.candidates?.length
        ? auth.candidates
        : (auth?.port ? [{ port: auth.port, protocol: auth.protocol || "http", csrf: auth.csrf || "" }] : [])
      ).filter(c => c && c.port && c.csrf);
      const res = await u.reloadPluginServices({ mode: "stop", skipMcp: true });
      console.log(JSON.stringify({ ok: Boolean(res?.ok), candidates }));
    })().catch(() => console.log("{\"ok\":false,\"candidates\":[]}"));
  ' "file://${HELPER_ROOT}/scripts/updater.mjs" "file://${HELPER_ROOT}/scripts/context-analyzer.mjs" 2>/dev/null || echo '{"ok":false,"candidates":[]}')
  LS_ENDPOINTS_JSON=$(echo "${STOP_OUT}" | node -e '
    const fs = require("fs");
    try {
      const d = JSON.parse(fs.readFileSync(0, "utf8"));
      console.log(JSON.stringify(d.candidates || []));
    } catch { console.log("[]"); }
  ' 2>/dev/null || echo '[]')
  if echo "${STOP_OUT}" | grep -q '"ok":true'; then
    STOPPED=1
    echo "      [OK] Background Sidecar stopped."
  fi
elif [ -n "${ANTIGRAVITY_LS_ADDRESS}" ] && [ -n "${ANTIGRAVITY_CSRF_TOKEN}" ]; then
  for sid in "agy-context/context-panel" "agy-context"; do
    curl -sf -X POST "http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/ManageSidecar" \
      -H "Content-Type: application/json" \
      -H "Connect-Protocol-Version: 1" \
      -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
      -d "{\"sidecarId\":\"${sid}\",\"action\":\"SIDECAR_ACTION_DISABLE\"}" > /dev/null 2>&1 && STOPPED=1 || true
  done
  if [ "${STOPPED}" -eq 1 ]; then
    echo "      [OK] Sidecar stopped."
  fi
fi

if [ "${STOPPED}" -eq 0 ]; then
  echo "      [INFO] No active Language Server connection found; proceeding with file removal."
fi

# 2. Remove plugin bundle, legacy sidecars, runtime flags, and config.json registration
echo "[2/4] Removing plugin files and cleaning config.json..."
rm -rf "${TARGET_PLUGIN_DIR}"
rm -rf "${TARGET_SIDECAR_DIR}"
rm -rf "${TARGET_SIDECAR_DATA}/agy-context"
rm -rf "${TARGET_SIDECAR_DATA}/agy-context_context-panel"
rm -f "${TARGET_PLUGIN_DATA}/sidecar-runtime.json" "${TARGET_PLUGIN_DATA}/pending-mcp-refresh.flag" 2>/dev/null || true

if [ -f "${CFG_PATH}" ] && command -v node >/dev/null 2>&1; then
  node -e '
    const fs = require("fs");
    try {
      const p = process.argv[1];
      const raw = fs.readFileSync(p, "utf8");
      const cfg = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
      let changed = false;
      if (cfg.sidecars && Object.prototype.hasOwnProperty.call(cfg.sidecars, "agy-context")) {
        delete cfg.sidecars["agy-context"];
        changed = true;
      }
      if (cfg.sidecars && Object.prototype.hasOwnProperty.call(cfg.sidecars, "agy-context/context-panel")) {
        delete cfg.sidecars["agy-context/context-panel"];
        changed = true;
      }
      if (cfg.plugins && Object.prototype.hasOwnProperty.call(cfg.plugins, "agy-context")) {
        delete cfg.plugins["agy-context"];
        changed = true;
      }
      if (changed) {
        fs.writeFileSync(p, JSON.stringify(cfg, null, 2) + "\n", "utf8");
        console.log("      [OK] Removed agy-context entries from config.json.");
      }
    } catch (e) {}
  ' "${CFG_PATH}" || true
fi
echo "      [OK] Removed plugin and sidecar directories."

# 3. Refresh Antigravity MCP server registry AFTER plugin files & config.json entry are deleted
echo "[3/4] Refreshing Antigravity MCP server registry..."
MCP_REFRESHED=0
if command -v node >/dev/null 2>&1 && [ "${LS_ENDPOINTS_JSON}" != "[]" ]; then
  MCP_OUT=$(node -e '
    const http = require("http");
    const https = require("https");
    const cands = JSON.parse(process.argv[1] || "[]");
    const call = (c, body) => new Promise((resolve) => {
      const client = c.protocol === "https" ? https : http;
      const payload = JSON.stringify(body);
      const req = client.request({
        hostname: "127.0.0.1",
        port: c.port,
        path: "/exa.language_server_pb.LanguageServerService/RefreshMcpServers",
        method: "POST",
        rejectUnauthorized: false,
        timeout: 3000,
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-codeium-csrf-token": c.csrf || "",
          "Content-Length": Buffer.byteLength(payload)
        }
      }, (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300); });
      req.on("error", () => resolve(false));
      req.on("timeout", () => { req.destroy(); resolve(false); });
      req.write(payload);
      req.end();
    });
    (async () => {
      for (const c of cands) {
        if (await call(c, {}) || await call(c, { serverName: "agy-context_dashboard" })) {
          console.log("OK");
          return;
        }
      }
    })();
  ' "${LS_ENDPOINTS_JSON}" 2>/dev/null || echo "")
  if [ "${MCP_OUT}" = "OK" ]; then
    MCP_REFRESHED=1
  fi
elif [ -n "${ANTIGRAVITY_LS_ADDRESS}" ] && [ -n "${ANTIGRAVITY_CSRF_TOKEN}" ]; then
  if curl -sf -X POST "http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/RefreshMcpServers" \
    -H "Content-Type: application/json" \
    -H "Connect-Protocol-Version: 1" \
    -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d '{}' > /dev/null 2>&1 || \
    curl -sf -X POST "http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/RefreshMcpServers" \
    -H "Content-Type: application/json" \
    -H "Connect-Protocol-Version: 1" \
    -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d '{"serverName":"agy-context_dashboard"}' > /dev/null 2>&1; then
    MCP_REFRESHED=1
  fi
fi

if [ "${MCP_REFRESHED}" -eq 1 ]; then
  echo "      [OK] Antigravity MCP server registry refreshed."
else
  echo "      [INFO] Restart Antigravity if MCP tools remain listed in the current session."
fi

# 4. Inform user about preserved persistent data and external kernel backups
echo "[4/4] Checking persistent user data and kernel backups..."
if [ -d "${TARGET_PLUGIN_DATA}" ]; then
  DATA_SIZE=$(du -sh "${TARGET_PLUGIN_DATA}" 2>/dev/null | awk '{print $1}')
  echo "      [INFO] Preserved persistent plugin data (${DATA_SIZE}) at:"
  echo "             ${TARGET_PLUGIN_DATA}"
  echo "             (Contains saved account snapshots and token usage index."
  echo "              Delete manually for complete wipe: rm -rf \"${TARGET_PLUGIN_DATA}\")"
else
  echo "      [OK] No persistent plugin data directory present."
fi

if [ -d "${TARGET_BACKUP_DIR}" ]; then
  BACKUP_SIZE=$(du -sh "${TARGET_BACKUP_DIR}" 2>/dev/null | awk '{print $1}')
  echo "      [INFO] Preserved original kernel backups (${BACKUP_SIZE}) at:"
  echo "             ${TARGET_BACKUP_DIR}"
  echo "             (Kept so patched Antigravity binaries can still be restored to stock."
  echo "              Delete manually if no longer needed: rm -rf \"${TARGET_BACKUP_DIR}\")"
fi

echo ""
echo "================================================================="
echo "  Uninstallation Complete!                                       "
echo "================================================================="
echo ""
