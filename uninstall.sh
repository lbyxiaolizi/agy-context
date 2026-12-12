#!/usr/bin/env bash
# ==============================================================================
# Antigravity Context & Token Inspector (agy-context) Uninstaller for macOS/Linux
# ==============================================================================

USER_DIR="${HOME}"
TARGET_PLUGIN_DIR="${USER_DIR}/.gemini/config/plugins/agy-context"
TARGET_SIDECAR_DIR="${USER_DIR}/.gemini/config/sidecars/agy-context"
TARGET_SIDECAR_DATA="${USER_DIR}/.gemini/antigravity/sidecar_data"
TARGET_PLUGIN_DATA="${USER_DIR}/.gemini/antigravity/plugin_data/agy-context"

echo "================================================================="
echo "  Antigravity Context Inspector (agy-context) Uninstaller        "
echo "================================================================="
echo ""

# 1. Stop Sidecar & MCP Server via Language Server RPC or Sidecar reload bridge
echo "[1/3] Stopping background Sidecar & MCP services..."
STOPPED=0
if command -v node >/dev/null 2>&1 && [ -f "${TARGET_PLUGIN_DIR}/scripts/updater.mjs" ]; then
  STOP_OUT=$(node -e '
    import(process.argv[1])
      .then((m) => m.reloadPluginServices({ mode: "stop" }))
      .then((res) => console.log(JSON.stringify(res || { ok: false })))
      .catch(() => console.log("{\"ok\":false}"));
  ' "file://${TARGET_PLUGIN_DIR}/scripts/updater.mjs" 2>/dev/null || echo '{"ok":false}')
  if echo "${STOP_OUT}" | grep -q '"ok":true'; then
    STOPPED=1
    echo "      [OK] Background services stopped."
  fi
elif [ -n "${ANTIGRAVITY_LS_ADDRESS}" ] && [ -n "${ANTIGRAVITY_CSRF_TOKEN}" ]; then
  for sid in "agy-context/context-panel" "agy-context"; do
    curl -sf -X POST "http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/ManageSidecar" \
      -H "Content-Type: application/json" \
      -H "Connect-Protocol-Version: 1" \
      -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
      -d "{\"sidecarId\":\"${sid}\",\"action\":\"SIDECAR_ACTION_DISABLE\"}" > /dev/null 2>&1 && STOPPED=1 || true
  done
  curl -sf -X POST "http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/RefreshMcpServers" \
    -H "Content-Type: application/json" \
    -H "Connect-Protocol-Version: 1" \
    -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d '{"serverName":"agy-context_dashboard"}' > /dev/null 2>&1 || true
  if [ "${STOPPED}" -eq 1 ]; then
    echo "      [OK] Sidecar stopped."
  fi
fi

if [ "${STOPPED}" -eq 0 ]; then
  echo "      [INFO] No active Language Server connection found; removing files directly."
fi

# 2. Remove plugin & sidecar bundle directories
echo "[2/3] Removing plugin and sidecar files..."
rm -rf "${TARGET_PLUGIN_DIR}"
rm -rf "${TARGET_SIDECAR_DIR}"
rm -rf "${TARGET_SIDECAR_DATA}/agy-context"
rm -rf "${TARGET_SIDECAR_DATA}/agy-context_context-panel"
echo "      [OK] Removed plugin and sidecar directories."

# 3. Inform user about preserved persistent data (accounts vault & unlock backups)
echo "[3/3] Checking persistent plugin data..."
if [ -d "${TARGET_PLUGIN_DATA}" ]; then
  DATA_SIZE=$(du -sh "${TARGET_PLUGIN_DATA}" 2>/dev/null | awk '{print $1}')
  echo "      [INFO] Preserved persistent user data (${DATA_SIZE}) at:"
  echo "             ${TARGET_PLUGIN_DATA}"
  echo "             (Contains saved account snapshots, token index, and context-unlock backups."
  echo "              Delete manually if you want a complete wipe: rm -rf \"${TARGET_PLUGIN_DATA}\")"
else
  echo "      [OK] No persistent plugin data directory present."
fi

echo ""
echo "================================================================="
echo "  Uninstallation Complete!                                       "
echo "================================================================="
echo ""
