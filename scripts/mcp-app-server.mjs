/**
 * @fileoverview Zero-dependency stdio MCP App Server for Antigravity Context Inspector.
 * Exposes the full-page Left Sidebar dashboard (`global` entrypoint), app-only backend
 * tools, and model-visible diagnostic tools sharing the exact same scripts/*.mjs engine.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';

function hasNativeSqlite() {
  try {
    const req = createRequire(import.meta.url);
    const mod = req('node:sqlite');
    return Boolean(mod && mod.DatabaseSync);
  } catch {
    return false;
  }
}

function parseSemverTuple(verDirName) {
  const m = String(verDirName || '').match(/^v?(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function isModernNodeTuple(t) {
  if (!t) return false;
  return t[0] > 22 || (t[0] === 22 && t[1] >= 13);
}

function collectModernRuntimeCandidates() {
  const candidates = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const cmdPath = path.join(appData, 'Antigravity', 'bin', 'agy-node.cmd');
    if (fs.existsSync(cmdPath)) {
      try {
        const text = fs.readFileSync(cmdPath, 'utf8');
        const m = text.match(/"([^"]+Antigravity\.exe)"/i);
        if (m && fs.existsSync(m[1])) {
          candidates.push({ bin: m[1], isElectron: true });
        }
      } catch {}
    }
    const defaultExe = path.join(localApp, 'Programs', 'antigravity', 'Antigravity.exe');
    if (fs.existsSync(defaultExe)) {
      candidates.push({ bin: defaultExe, isElectron: true });
    }
  } else if (process.platform === 'darwin') {
    const macApps = [
      '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
      path.join(os.homedir(), 'Applications', 'Antigravity.app', 'Contents/MacOS/Antigravity')
    ];
    for (const macExe of macApps) {
      if (fs.existsSync(macExe)) candidates.push({ bin: macExe, isElectron: true });
    }
  } else {
    for (const p of [
      '/usr/bin/antigravity',
      '/opt/Antigravity/antigravity',
      '/opt/antigravity/antigravity',
      path.join(os.homedir(), '.local/bin/antigravity')
    ]) {
      if (fs.existsSync(p)) candidates.push({ bin: p, isElectron: true });
    }
  }

  // Fallback: probe sibling / NVM Node >= 22.13 installs (e.g. when default global NVM is Node 16)
  const nvmRoots = new Set();
  const siblingRoot = process.platform === 'win32'
    ? path.dirname(path.dirname(process.execPath))
    : path.dirname(path.dirname(path.dirname(process.execPath)));
  if (siblingRoot) nvmRoots.add(siblingRoot);
  if (process.env.NVM_HOME) nvmRoots.add(process.env.NVM_HOME);
  if (process.env.NVM_DIR) nvmRoots.add(path.join(process.env.NVM_DIR, 'versions', 'node'));
  nvmRoots.add(path.join(os.homedir(), '.nvm', 'versions', 'node'));

  for (const installsRoot of nvmRoots) {
    try {
      if (!fs.existsSync(installsRoot)) continue;
      const dirs = fs.readdirSync(installsRoot, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => ({ name: d.name, ver: parseSemverTuple(d.name) }))
        .filter(d => isModernNodeTuple(d.ver))
        .sort((a, b) => (b.ver[0] - a.ver[0]) || (b.ver[1] - a.ver[1]) || (b.ver[2] - a.ver[2]));
      for (const d of dirs) {
        const exe = process.platform === 'win32'
          ? path.join(installsRoot, d.name, 'node.exe')
          : path.join(installsRoot, d.name, 'bin', 'node');
        if (fs.existsSync(exe)) candidates.push({ bin: exe, isElectron: false });
      }
    } catch {}
  }

  const seen = new Set();
  const unique = [];
  for (const cand of candidates) {
    const norm = process.platform === 'win32' ? path.resolve(cand.bin).toLowerCase() : path.resolve(cand.bin);
    if (seen.has(norm)) continue;
    seen.add(norm);
    unique.push(cand);
  }
  return unique;
}

function runtimeSupportsNativeSqlite(cand) {
  try {
    const env = { ...process.env };
    if (cand.isElectron) env.ELECTRON_RUN_AS_NODE = '1';
    else env.NODE_NO_WARNINGS = '1';
    const probe = spawnSync(
      cand.bin,
      ['-e', "const { DatabaseSync } = require('node:sqlite'); if (!DatabaseSync) process.exit(1);"],
      { env, stdio: 'ignore', timeout: 3500, windowsHide: true }
    );
    return probe.status === 0;
  } catch {
    return false;
  }
}

function findModernRuntimeCandidate() {
  for (const cand of collectModernRuntimeCandidates()) {
    if (runtimeSupportsNativeSqlite(cand)) return cand;
  }
  return null;
}

if (!hasNativeSqlite() && !process.env.AGY_MCP_REEXEC) {
  const candidate = findModernRuntimeCandidate();
  if (candidate) {
    const env = { ...process.env, AGY_MCP_REEXEC: '1' };
    if (candidate.isElectron) env.ELECTRON_RUN_AS_NODE = '1';
    else env.NODE_NO_WARNINGS = '1';

    const child = spawn(candidate.bin, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
      stdio: 'inherit',
      windowsHide: true,
      env
    });

    const forwardSignal = (sig) => {
      try { child.kill(sig); } catch {}
    };
    process.on('SIGINT', () => forwardSignal('SIGINT'));
    process.on('SIGTERM', () => forwardSignal('SIGTERM'));

    const exitCode = await new Promise((resolve) => {
      child.on('exit', (code) => resolve(typeof code === 'number' ? code : 0));
      child.on('error', () => resolve(1));
    });
    process.exit(exitCode);
  }
}

const [
  {
    analyzeTranscript,
    analyzeGlobalTokensAsync,
    resolveTranscriptPath,
    getCachedWeeklyTokenSummary,
    flushDiskTokenIndexSync,
    applyPresetToOverview
  },
  {
    getTaskMonitorData,
    markTaskRead,
    markAllTasksRead,
    getActivityHeatmapAsync
  },
  {
    fetchAccountQuota,
    listAccounts,
    captureCurrentAccountSnapshotAsync,
    switchAccountAsync,
    updateAccountAliasAsync,
    deleteAccountAsync,
    restartAntigravityApp,
    readLiveQuotaCache
  },
  { callSidecarApiDetailed, markPendingMcpRefresh },
  { getGoogleFontsCssForHtml },
  {
    getOverallUnlockStatus,
    applyUnlock,
    restoreOriginal,
    savePreset,
    getSavedPreset,
    clearUnlockCaches,
    PRESET_LIMITS
  },
  {
    listTargets,
    inspectTarget,
    applyCustomization,
    resetTargetDiscoveryCache
  },
  {
    getBackupDir
  },
  {
    checkForUpdates,
    applyOneClickUpdate,
    getLocalVersion
  }
] = await Promise.all([
  import('./context-analyzer.mjs'),
  import('./task-monitor.mjs'),
  import('./account-manager.mjs'),
  import('./sidecar-bridge.mjs'),
  import('./font-cache.mjs'),
  import('./context-unlocker.mjs'),
  import('./customization-service.mjs'),
  import('./customization-service.mjs'),
  import('./updater.mjs')
]);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const APP_DATA_DIR = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
const DASHBOARD_URI = 'ui://agy-context/dashboard.html';
const DASHBOARD_MIME = 'text/html;profile=mcp-app';
const LOGO_PATH = path.join(PLUGIN_ROOT, 'assets', 'logo.svg');
const PLUGIN_JSON_PATH = path.join(PLUGIN_ROOT, 'plugin.json');
const DEFAULT_HTML_PATH = path.join(PLUGIN_ROOT, 'mcp-app', 'dashboard.html');
const IS_ISOLATED_TEST_MODE = Boolean(
  process.env.AGY_CONTEXT_TEST_MODE === '1' ||
  process.env.AGY_CONTEXT_CONFIG_DIR ||
  process.env.AGY_CONTEXT_BACKUP_DIR
);

const APP_ONLY_META = {
  ui: { visibility: ['app'] }
};
const MODEL_AND_APP_META = {
  ui: { visibility: ['model', 'app'] }
};

const VALID_RANGES = ['today', 'yesterday', '3d', '7d', '30d', 'custom'];
const VALID_PRESETS = ['256k', '512k', '900k', 'dynamic'];
const VALID_CONTEXT_MODES = ['stock', '512k', '900k', 'dynamic'];

const TOOLS = [
  {
    name: 'open_context_dashboard',
    title: 'Context Inspector',
    description: 'Open the full-screen Antigravity Context Inspector dashboard (multi-task monitor, activity heatmap, token analytics, accounts, and unlock controls).',
    inputSchema: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          enum: ['overview', 'tasks', 'analytics', 'accounts', 'sessions', 'system'],
          description: 'Optional initial section: overview, tasks, analytics, accounts, sessions, system'
        }
      }
    },
    _meta: {
      ui: {
        resourceUri: DASHBOARD_URI
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'global',
            title: 'Context Inspector'
          }
        ]
      }
    }
  },
  {
    name: 'app_get_tasks',
    title: 'Get Monitored Tasks',
    description: 'Fetch running tasks, completed-unread conversations, step progress, and recent sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionLimit: { type: 'number', minimum: 1, maximum: 200 },
        force: { type: 'boolean' }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'app_jump_conversation',
    title: 'Jump To Conversation',
    description: 'Relay a native conversation switch command to the active Antigravity Sidecar UI.',
    inputSchema: {
      type: 'object',
      required: ['conversationId'],
      properties: {
        conversationId: { type: 'string' }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'app_mark_task_read',
    title: 'Mark Task Read',
    description: 'Mark one or all completed-unread conversations as read in the dashboard monitor.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
        updateTimeMs: { type: 'number' },
        all: { type: 'boolean' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              conversationId: { type: 'string' },
              updateTimeMs: { type: 'number' }
            }
          }
        }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'app_get_heatmap',
    title: 'Get Activity Heatmap',
    description: 'Fetch 365-day activity heatmap, streaks, peak day, and aggregate summary metrics.',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', minimum: 30, maximum: 365 },
        force: { type: 'boolean' }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'app_get_global_tokens',
    title: 'Get Global Token Analytics',
    description: 'Fetch token usage, cost estimates, hourly/daily histogram, and model distribution.',
    inputSchema: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: VALID_RANGES },
        start: { type: 'string' },
        end: { type: 'string' },
        force: { type: 'boolean' }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'app_get_session_detail',
    title: 'Get Session Context Detail',
    description: 'Analyze a specific conversation transcript for context window usage, timeline, breakdown, and performance.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'app_get_accounts_quota',
    title: 'Get Accounts And Quota',
    description: 'Fetch live account quota groups and saved multi-account snapshots.',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean' }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'app_account_action',
    title: 'Manage Accounts',
    description: 'Capture, switch, alias, delete saved account snapshots, or restart Antigravity.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['capture', 'switch', 'alias', 'delete', 'restart'] },
        accountId: { type: 'string' },
        alias: { type: 'string' }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'app_unlock_action',
    title: 'Manage Context Unlock',
    description: 'Inspect unlock status, set preset budget, apply binary unlock, or restore backup.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['status', 'preset', 'unlock', 'restore'] },
        force: { type: 'boolean' },
        preset: { type: 'string', enum: VALID_PRESETS },
        target: { type: 'string' }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'app_update_action',
    title: 'Manage Plugin Updates',
    description: 'Check GitHub releases or trigger one-click update.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['check', 'apply'] },
        force: { type: 'boolean' }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'app_customization_list',
    title: 'List Kernel Customization Targets',
    description: 'List discovered Antigravity binaries and backup directory for kernel customization.',
    inputSchema: {
      type: 'object',
      properties: {}
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'app_customization_inspect',
    title: 'Inspect Kernel Target',
    description: 'Inspect a specific Antigravity binary target for context gates, SHA-256 hash, backup status, and built-in prompt templates.',
    inputSchema: {
      type: 'object',
      required: ['targetId'],
      properties: {
        targetId: { type: 'string' }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'app_customization_apply',
    title: 'Apply Kernel Customization',
    description: 'Apply context mode, prompt template edits, prompt reset, rebaseline, or full backup restore to a specific target binary.',
    inputSchema: {
      type: 'object',
      required: ['targetId', 'expectedHash'],
      properties: {
        targetId: { type: 'string' },
        expectedHash: { type: 'string' },
        contextMode: { type: 'string', enum: VALID_CONTEXT_MODES },
        templates: { type: 'object', additionalProperties: { type: 'string' } },
        prompts: { type: 'object', additionalProperties: { type: 'string' } },
        restorePrompts: { type: 'boolean' },
        restoreAll: { type: 'boolean' },
        rebaseline: { type: 'boolean' }
      }
    },
    _meta: APP_ONLY_META
  },
  {
    name: 'get_context_summary',
    title: 'Get Context Summary',
    description: 'Read-only diagnostic summary of current or specified conversation context window usage, cache hit ratio, cost, and component breakdown.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string', description: 'Optional conversation ID; defaults to the latest active conversation.' }
      }
    },
    _meta: MODEL_AND_APP_META
  },
  {
    name: 'get_token_usage',
    title: 'Get Token Usage',
    description: 'Read-only diagnostic summary of global token usage, estimated cost, cache hit ratio, and top models.',
    inputSchema: {
      type: 'object',
      properties: {
        range: { type: 'string', enum: VALID_RANGES },
        start: { type: 'string', description: 'YYYY-MM-DD when range is custom' },
        end: { type: 'string', description: 'YYYY-MM-DD when range is custom' }
      }
    },
    _meta: MODEL_AND_APP_META
  },
  {
    name: 'get_account_quota',
    title: 'Get Account Quota',
    description: 'Read-only diagnostic summary of active Antigravity account quota tiers and saved account count (sanitized, without credentials).',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean' }
      }
    },
    _meta: MODEL_AND_APP_META
  }
];

const DASHBOARD_UI_META = {
  prefersBorder: false,
  csp: {
    resourceDomains: [
      'https://fonts.googleapis.com',
      'https://fonts.gstatic.com'
    ]
  }
};

let cachedHtmlEntry = null;
const warmCache = {
  heatmap: null,
  tasks: null,
  accounts: null,
  unlockStatus: null,
  updatedAt: 0
};
let inFlightWarmup = null;
let lastToolActivityAt = 0;

function extractConvIdFromTranscriptPath(transcriptPath) {
  if (!transcriptPath) return '';
  try {
    const rel = path.relative(path.join(APP_DATA_DIR, 'brain'), transcriptPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const seg = rel.split(/[/\\]/)[0];
      if (seg && /^[a-zA-Z0-9_-]+$/.test(seg)) return seg;
    }
  } catch {}
  const anchored = transcriptPath.match(/(?:^|[/\\])brain[/\\]([^/\\]+)[/\\]\.system_generated[/\\]/);
  return anchored ? anchored[1] : '';
}

function readDashboardHtml() {
  const customPath = process.env.AGY_CONTEXT_DASHBOARD_HTML;
  const htmlPath = customPath && fs.existsSync(customPath) ? customPath : DEFAULT_HTML_PATH;
  const htmlMtimeMs = fs.statSync(htmlPath).mtimeMs;
  const hasLogo = fs.existsSync(LOGO_PATH);
  const logoMtimeMs = hasLogo ? fs.statSync(LOGO_PATH).mtimeMs : 0;
  const pluginMtimeMs = fs.existsSync(PLUGIN_JSON_PATH) ? fs.statSync(PLUGIN_JSON_PATH).mtimeMs : 0;
  const { css: fontsCss, mtimeMs: fontsMtimeMs } = getGoogleFontsCssForHtml();

  if (
    cachedHtmlEntry &&
    cachedHtmlEntry.htmlPath === htmlPath &&
    cachedHtmlEntry.htmlMtimeMs === htmlMtimeMs &&
    cachedHtmlEntry.logoMtimeMs === logoMtimeMs &&
    cachedHtmlEntry.pluginMtimeMs === pluginMtimeMs &&
    cachedHtmlEntry.fontsMtimeMs === fontsMtimeMs
  ) {
    return cachedHtmlEntry.html;
  }

  let html = fs.readFileSync(htmlPath, 'utf8');
  if (html.includes('/* __AGY_GOOGLE_FONTS_CSS__ */')) {
    html = html.replace('/* __AGY_GOOGLE_FONTS_CSS__ */', () => fontsCss);
  }
  if (html.includes('__AGY_PLUGIN_VERSION__')) {
    html = html.replaceAll('__AGY_PLUGIN_VERSION__', getLocalVersion());
  }
  if (hasLogo && html.includes('__AGY_LOGO_DATA_URI__')) {
    const svg = fs.readFileSync(LOGO_PATH, 'utf8');
    const dataUri = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
    html = html.replaceAll('__AGY_LOGO_DATA_URI__', dataUri);
  }
  cachedHtmlEntry = { html, htmlPath, htmlMtimeMs, logoMtimeMs, pluginMtimeMs, fontsMtimeMs };
  return html;
}

async function fetchTasksPayload(sessionLimit = 60, { force = false } = {}) {
  const limit = Math.max(1, Math.min(200, Number(sessionLimit) || 60));
  const res = await callSidecarApiDetailed(
    `/api/tasks?sessionLimit=${limit}${force ? '&force=1' : ''}`,
    { timeoutMs: force ? 8000 : 3000 }
  );
  if (res.ok && res.data && Array.isArray(res.data.running)) {
    const data = { ...res.data, viaSidecarBridge: true };
    warmCache.tasks = data;
    return data;
  }
  if (!res.networkError) {
    throw new Error(res.error || `Sidecar tasks request failed (${res.status})`);
  }
  const data = await getTaskMonitorData({ sessionLimit: limit, force: Boolean(force) });
  warmCache.tasks = data;
  return data;
}

async function fetchHeatmapPayload(days = 365, force = false) {
  const spanDays = Math.max(30, Math.min(365, Number(days) || 365));
  const res = await callSidecarApiDetailed(
    `/api/heatmap?days=${spanDays}${force ? '&force=1' : ''}`,
    { timeoutMs: force ? 12000 : 6000 }
  );
  if (res.ok && res.data && res.data.summary && Array.isArray(res.data.cells)) {
    const data = { ...res.data, viaSidecarBridge: true };
    if (spanDays >= 365) {
      warmCache.heatmap = data;
    }
    return data;
  }
  if (!res.networkError) {
    throw new Error(res.error || `Sidecar heatmap request failed (${res.status})`);
  }
  const data = await getActivityHeatmapAsync({
    days: spanDays,
    force: Boolean(force)
  });
  if (spanDays >= 365) {
    warmCache.heatmap = data;
  }
  return data;
}

async function fetchAccountsQuotaPayload(force = false) {
  const suffix = force ? '?force=1' : '';
  const res = await callSidecarApiDetailed(`/api/accounts-bundle${suffix}`, {
    timeoutMs: force ? 8000 : 4500
  });
  if (res.ok && res.data && res.data.quota && res.data.accounts && Array.isArray(res.data.accounts.accounts)) {
    let quota = { ...res.data.quota, viaSidecarBridge: true };
    if (!quota.available) {
      const diskCached = readLiveQuotaCache();
      if (diskCached) quota = diskCached;
    }
    const payload = {
      quota,
      accounts: res.data.accounts,
      viaSidecarBridge: true
    };
    warmCache.accounts = payload;
    return payload;
  }
  if (!res.networkError) {
    throw new Error(res.error || `Sidecar accounts request failed (${res.status})`);
  }

  let quota = await fetchAccountQuota({ forceRefresh: Boolean(force) }).catch(err => ({
    available: false,
    error: err.message
  }));
  if (!quota?.available) {
    const diskCached = readLiveQuotaCache();
    if (diskCached) {
      quota = diskCached;
    }
  }
  const currentEmail = quota?.account?.email || '';
  const accounts = listAccounts({ currentEmail });
  accounts.weeklyTokenSummary = getCachedWeeklyTokenSummary();
  const payload = { quota, accounts };
  warmCache.accounts = payload;
  return payload;
}

async function fetchUnlockStatusPayload(force = false) {
  const res = await callSidecarApiDetailed(
    `/api/context/unlock-status${force ? '?force=1' : ''}`,
    { timeoutMs: 3500 }
  );
  if (res.ok && res.data && 'desktop' in res.data && 'activePreset' in res.data) {
    const data = { ...res.data, viaSidecarBridge: true };
    warmCache.unlockStatus = data;
    return data;
  }
  if (!res.networkError) {
    throw new Error(res.error || `Sidecar unlock-status request failed (${res.status})`);
  }
  const data = await getOverallUnlockStatus({ forceRefresh: Boolean(force) });
  warmCache.unlockStatus = data;
  return data;
}

async function fetchCustomizationSettingsToken() {
  return callSidecarApiDetailed('/api/customization', { timeoutMs: 2500 });
}

async function resolveSessionDetail(rawConvIdInput) {
  const rawConvId = typeof rawConvIdInput === 'string' ? rawConvIdInput.trim() : '';
  let transcriptPath = null;
  let resolvedId = '';

  if (rawConvId) {
    if (!/^[a-zA-Z0-9_-]+$/.test(rawConvId)) {
      return { error: '非法的会话 ID' };
    }
    transcriptPath = resolveTranscriptPath(rawConvId);
    if (!transcriptPath) {
      return { error: '未找到该会话的本地上下文日志（transcript.jsonl）' };
    }
    resolvedId = rawConvId;
  } else {
    transcriptPath = resolveTranscriptPath('');
    if (!transcriptPath) {
      return { error: '未找到该会话的本地上下文日志（transcript.jsonl）' };
    }
    resolvedId = extractConvIdFromTranscriptPath(transcriptPath);
  }

  let data = null;
  const res = await callSidecarApiDetailed(`/api/context?conversationId=${encodeURIComponent(resolvedId)}`, {
    timeoutMs: 3500
  });
  if (res.ok && res.data && res.data.overview) {
    data = { ...res.data, viaSidecarBridge: true };
  } else if (!res.networkError) {
    return { error: res.error || res.data?.error || `Sidecar context request failed (${res.status})` };
  } else {
    data = await analyzeTranscript(transcriptPath, { conversationId: resolvedId });
  }

  const presetInfo = getSavedPreset();
  if (data?.overview) {
    applyPresetToOverview(data.overview, presetInfo);
  }
  return { resolvedId, data };
}

async function refreshWarmSnapshot() {
  if (inFlightWarmup) return inFlightWarmup;
  inFlightWarmup = (async () => {
    try {
      await new Promise(r => setImmediate(r));
      try { readDashboardHtml(); } catch {}

      const bootstrapRes = await callSidecarApiDetailed('/api/dashboard-bootstrap?wait=1&sessionLimit=60', {
        timeoutMs: 9000
      });
      const bootstrap = bootstrapRes.ok ? bootstrapRes.data : null;
      if (bootstrap && (bootstrap.heatmap || bootstrap.tasks || bootstrap.accounts || bootstrap.unlockStatus)) {
        if (bootstrap.heatmap) warmCache.heatmap = { ...bootstrap.heatmap, viaSidecarBridge: true };
        if (bootstrap.tasks) warmCache.tasks = { ...bootstrap.tasks, viaSidecarBridge: true };
        if (bootstrap.accounts) warmCache.accounts = { ...bootstrap.accounts, viaSidecarBridge: true };
        if (bootstrap.unlockStatus) warmCache.unlockStatus = { ...bootstrap.unlockStatus, viaSidecarBridge: true };
        warmCache.updatedAt = Date.now();
        if (bootstrap.unlockStatus) return;
      }

      await fetchHeatmapPayload(365, false).catch(() => null);
      await Promise.allSettled([
        fetchTasksPayload(60, { force: false }).catch(() => null),
        fetchAccountsQuotaPayload(false).catch(() => null),
        fetchUnlockStatusPayload(false).catch(() => null)
      ]);
      warmCache.updatedAt = Date.now();
    } finally {
      inFlightWarmup = null;
    }
  })();
  return inFlightWarmup;
}

function sendResponse(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendResponse({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  sendResponse({ jsonrpc: '2.0', id, error: { code, message } });
}

function emitProgress(progressToken, progress, total = 100, message = '') {
  if (progressToken === undefined || progressToken === null) return;
  const params = {
    progressToken,
    progress: Number.isFinite(Number(progress)) ? Number(progress) : 0,
    total: Number.isFinite(Number(total)) ? Number(total) : 100
  };
  if (message) params.message = String(message);
  sendResponse({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params
  });
}

function toolOk(textSummary, structuredContent) {
  return {
    content: [{ type: 'text', text: textSummary }],
    structuredContent
  };
}

function toolError(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: String(message || 'Unknown error') }],
    structuredContent: { error: String(message || 'Unknown error') }
  };
}

function validateUnlockTargetInput(rawTarget) {
  if (rawTarget === undefined || rawTarget === null) return 'desktop';
  if (typeof rawTarget !== 'string') return null;
  const norm = rawTarget.trim().toLowerCase();
  if (!norm) return null;
  if (norm === 'all' || norm === 'desktop' || norm === 'cli') return norm;
  resetTargetDiscoveryCache();
  return listTargets().some(t => t.id.toLowerCase() === norm) ? norm : null;
}

async function handleToolCall(name, args = {}, { progressToken } = {}) {
  try {
    switch (name) {
      case 'open_context_dashboard': {
        const version = getLocalVersion();
        const preset = getSavedPreset();
        if (warmCache.updatedAt === 0 || (Date.now() - warmCache.updatedAt > 60000)) {
          const quickRes = await callSidecarApiDetailed('/api/dashboard-bootstrap?wait=0&sessionLimit=60', {
            timeoutMs: 250
          });
          const quickBootstrap = quickRes.ok ? quickRes.data : null;
          if (quickBootstrap && (quickBootstrap.heatmap || quickBootstrap.tasks || quickBootstrap.accounts || quickBootstrap.unlockStatus)) {
            if (quickBootstrap.heatmap) warmCache.heatmap = { ...quickBootstrap.heatmap, viaSidecarBridge: true };
            if (quickBootstrap.tasks) warmCache.tasks = { ...quickBootstrap.tasks, viaSidecarBridge: true };
            if (quickBootstrap.accounts) warmCache.accounts = { ...quickBootstrap.accounts, viaSidecarBridge: true };
            if (quickBootstrap.unlockStatus) warmCache.unlockStatus = { ...quickBootstrap.unlockStatus, viaSidecarBridge: true };
            warmCache.updatedAt = Date.now();
          }
          const hasCompleteBootstrap = Boolean(
            quickBootstrap?.heatmap &&
            quickBootstrap?.tasks &&
            quickBootstrap?.accounts &&
            quickBootstrap?.unlockStatus
          );
          if (!hasCompleteBootstrap && !inFlightWarmup && !IS_ISOLATED_TEST_MODE) {
            refreshWarmSnapshot().catch(() => {});
          }
        }
        const tasks = warmCache.tasks;
        const summaryText = tasks?.counts
          ? `Context Inspector v${version} opened: ${tasks.counts.running ?? 0} running task(s), ${tasks.counts.unread ?? 0} unread completed conversation(s).`
          : `Context Inspector v${version} dashboard opened.`;
        const payload = {
          initialTab: args.tab || 'overview',
          version,
          preset,
          tasks: tasks || null,
          heatmap: warmCache.heatmap || null,
          accounts: warmCache.accounts || null,
          unlockStatus: warmCache.unlockStatus || null
        };
        if (payload.heatmap && Buffer.byteLength(JSON.stringify(payload), 'utf8') > 512 * 1024) {
          payload.heatmap = null;
        }
        return toolOk(summaryText, payload);
      }

      case 'app_get_tasks': {
        const data = await fetchTasksPayload(args.sessionLimit || 60, { force: Boolean(args.force) });
        const running = data?.counts?.running ?? 0;
        const unread = data?.counts?.unread ?? 0;
        return toolOk(`Tasks: ${running} running, ${unread} unread.`, data);
      }

      case 'app_mark_task_read': {
        const items = Array.isArray(args.items)
          ? args.items.map(item => (item && typeof item === 'object' ? { ...item } : item))
          : [];
        const reqBody = args.all
          ? { all: true, items }
          : { conversationId: args.conversationId, updateTimeMs: args.updateTimeMs };
        const res = await callSidecarApiDetailed('/api/tasks/read', {
          method: 'POST',
          body: reqBody,
          timeoutMs: 3000
        });
        let result;
        if (!res.networkError) {
          if (!res.ok) {
            return toolError(res.error || res.data?.error || `Mark read failed (${res.status})`);
          }
          result = res.data;
        } else {
          result = args.all
            ? markAllTasksRead(reqBody.items)
            : markTaskRead(args.conversationId, args.updateTimeMs);
        }
        warmCache.tasks = null;
        return toolOk(result?.success ? 'Marked read.' : (result?.error || 'Failed'), result || {});
      }

      case 'app_jump_conversation': {
        const conversationId = typeof args.conversationId === 'string' ? args.conversationId.trim() : '';
        if (!conversationId || !/^[a-zA-Z0-9_-]+$/.test(conversationId)) {
          return toolError('非法的会话 ID');
        }
        const res = await callSidecarApiDetailed('/api/ui-commands/jump-conversation', {
          method: 'POST',
          body: { conversationId },
          timeoutMs: 2500
        });
        if (!res.networkError) {
          if (!res.ok) {
            return toolError(res.error || res.data?.error || `Jump failed (${res.status})`);
          }
          const payload = res.data || {};
          return toolOk(payload.jumped ? 'Conversation switch dispatched.' : 'Sidecar jump queued.', payload);
        }
        const fallback = { success: false, jumped: false, reason: 'sidecar_unreachable' };
        return toolOk('Sidecar jump fallback.', fallback);
      }

      case 'app_get_heatmap': {
        const data = await fetchHeatmapPayload(args.days || 365, Boolean(args.force));
        const activeDays = data?.summary?.totalActiveDays ?? 0;
        return toolOk(`Heatmap loaded: ${activeDays} active days.`, data);
      }

      case 'app_get_global_tokens': {
        const range = typeof args.range === 'string' && VALID_RANGES.includes(args.range) ? args.range : 'today';
        const start = typeof args.start === 'string' ? args.start : '';
        const end = typeof args.end === 'string' ? args.end : '';
        const force = Boolean(args.force);
        const res = await callSidecarApiDetailed(
          `/api/global-tokens?range=${encodeURIComponent(range)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}${force ? '&force=1' : ''}`,
          { timeoutMs: force ? 12000 : 6000 }
        );
        if (res.ok && res.data && res.data.totalTokens) {
          return toolOk(`Global tokens (${res.data.range || range}): ${res.data.totalTokens?.compact ?? '0'}`, {
            ...res.data,
            viaSidecarBridge: true
          });
        }
        if (!res.networkError) {
          return toolError(res.error || res.data?.error || `Global tokens failed (${res.status})`);
        }
        const data = await analyzeGlobalTokensAsync(range, { start, end, force });
        return toolOk(`Global tokens (${data?.range || range}): ${data?.totalTokens?.compact ?? '0'}`, data);
      }

      case 'app_get_session_detail': {
        const resolved = await resolveSessionDetail(args.conversationId);
        if (resolved.error) {
          return toolError(resolved.error);
        }
        return toolOk(`Session ${resolved.resolvedId} loaded.`, resolved.data);
      }

      case 'app_get_accounts_quota': {
        const payload = await fetchAccountsQuotaPayload(Boolean(args.force));
        const count = Array.isArray(payload?.accounts?.accounts) ? payload.accounts.accounts.length : 0;
        return toolOk(`Accounts loaded (${count}).`, payload);
      }

      case 'app_account_action': {
        const action = String(args.action || '');
        if (action === 'capture') {
          const capRes = await callSidecarApiDetailed('/api/accounts/capture', {
            method: 'POST',
            body: {},
            timeoutMs: 6000
          });
          if (!capRes.networkError) {
            if (!capRes.ok) {
              return toolError(capRes.error || capRes.data?.error || `Capture failed (${capRes.status})`);
            }
            const bridgedCapture = capRes.data || {};
            if (!bridgedCapture.captured && !bridgedCapture.accounts) {
              warmCache.accounts = null;
              return toolOk('Capture failed', bridgedCapture);
            }
            const bundleRes = await callSidecarApiDetailed('/api/accounts-bundle', { timeoutMs: 4000 });
            const quota = bundleRes.ok ? (bundleRes.data?.quota || null) : null;
            const email = quota?.account?.email || bridgedCapture?.currentEmail || '';
            const accounts = bundleRes.ok && bundleRes.data?.accounts
              ? bundleRes.data.accounts
              : listAccounts({ currentEmail: email });
            if (!accounts.weeklyTokenSummary) {
              accounts.weeklyTokenSummary = getCachedWeeklyTokenSummary();
            }
            warmCache.accounts = null;
            return toolOk(bridgedCapture.captured ? 'Account captured.' : 'Capture failed', {
              ...bridgedCapture,
              accounts,
              quota,
              viaSidecarBridge: true
            });
          }

          const quota = await fetchAccountQuota({ forceRefresh: true, autoCapture: false }).catch(() => null);
          if (!quota?.available || !quota?.account?.email) {
            return toolOk('Capture failed', {
              captured: false,
              error: quota?.error || '未能识别当前登录账号，请确认 Antigravity 已登录并运行中。'
            });
          }
          const captureStatus = await captureCurrentAccountSnapshotAsync(quota);
          const accounts = listAccounts({ currentEmail: quota.account.email });
          accounts.weeklyTokenSummary = getCachedWeeklyTokenSummary();
          warmCache.accounts = null;
          return toolOk('Account captured.', { ...captureStatus, accounts, quota });
        }

        if (action === 'switch') {
          const res = await callSidecarApiDetailed('/api/accounts/switch', {
            method: 'POST',
            body: { accountId: args.accountId },
            timeoutMs: 20000
          });
          let result;
          if (!res.networkError) {
            warmCache.accounts = null;
            if (!res.ok) {
              return toolError(res.error || res.data?.error || `Switch failed (${res.status})`);
            }
            result = res.data;
          } else {
            let quota = await Promise.race([
              fetchAccountQuota({ forceRefresh: true, autoCapture: false }).catch(() => null),
              new Promise(resolve => setTimeout(() => resolve(null), 2500))
            ]);
            if (!quota?.available) {
              const cached = await fetchAccountQuota({ forceRefresh: false, autoCapture: false }).catch(() => null);
              quota = cached?.available ? cached : (readLiveQuotaCache() || null);
            }
            result = await switchAccountAsync(args.accountId, { currentQuota: quota });
            warmCache.accounts = null;
          }
          return toolOk(result?.success ? 'Account switched.' : (result?.error || 'Switch failed'), result || {});
        }

        if (action === 'alias') {
          const res = await callSidecarApiDetailed('/api/accounts/alias', {
            method: 'POST',
            body: { accountId: args.accountId, alias: args.alias },
            timeoutMs: 3000
          });
          let result;
          if (!res.networkError) {
            warmCache.accounts = null;
            if (!res.ok) {
              return toolError(res.error || res.data?.error || `Alias update failed (${res.status})`);
            }
            result = res.data;
          } else {
            result = await updateAccountAliasAsync(args.accountId, args.alias);
            warmCache.accounts = null;
          }
          return toolOk(result?.success ? 'Alias updated.' : (result?.error || 'Alias update failed'), result || {});
        }

        if (action === 'delete') {
          const res = await callSidecarApiDetailed('/api/accounts/delete', {
            method: 'POST',
            body: { accountId: args.accountId },
            timeoutMs: 3000
          });
          let result;
          if (!res.networkError) {
            warmCache.accounts = null;
            if (!res.ok) {
              return toolError(res.error || res.data?.error || `Delete failed (${res.status})`);
            }
            result = res.data;
          } else {
            result = await deleteAccountAsync(args.accountId);
            warmCache.accounts = null;
          }
          return toolOk(result?.success ? 'Account deleted.' : (result?.error || 'Delete failed'), result || {});
        }

        if (action === 'restart') {
          if (IS_ISOLATED_TEST_MODE) {
            return toolOk('Restart disabled in isolated test mode.', {
              success: false,
              isolatedTestMode: true,
              error: 'Restart disabled in isolated test mode'
            });
          }
          const result = restartAntigravityApp();
          return toolOk(result?.success ? 'Restart initiated.' : (result?.error || 'Restart failed'), result || {});
        }

        return toolError(`Unsupported account action: ${action}`);
      }

      case 'app_unlock_action': {
        const action = String(args.action || 'status');
        if (action === 'status') {
          const data = await fetchUnlockStatusPayload(Boolean(args.force));
          return toolOk('Unlock status loaded.', data);
        }

        if (action === 'preset') {
          const presetVal = typeof args.preset === 'string' ? args.preset.trim().toLowerCase() : '512k';
          if (!Object.prototype.hasOwnProperty.call(PRESET_LIMITS, presetVal)) {
            return toolError(`Invalid preset: ${String(args.preset ?? '')}`);
          }
          const res = await callSidecarApiDetailed('/api/context/preset', {
            method: 'POST',
            body: { preset: presetVal },
            timeoutMs: 3000
          });
          let result;
          if (!res.networkError) {
            warmCache.unlockStatus = null;
            if (!res.ok) {
              return toolError(res.error || res.data?.error || `Preset save failed (${res.status})`);
            }
            result = res.data;
          } else {
            result = savePreset(presetVal);
            warmCache.unlockStatus = null;
          }
          return toolOk('Preset saved.', result || {});
        }

        if (action === 'unlock') {
          const target = validateUnlockTargetInput(args.target);
          if (!target) {
            return toolError(`Unknown unlock target: ${String(args.target ?? '')}`);
          }
          emitProgress(progressToken, 10, 100, `正在应用上下文解锁 (${target})...`);
          const res = await callSidecarApiDetailed('/api/context/unlock', {
            method: 'POST',
            body: { target, ...(args.preset ? { preset: args.preset } : {}) },
            timeoutMs: 90000
          });
          let result;
          if (!res.networkError) {
            warmCache.unlockStatus = null;
            if (!res.ok) {
              return toolError(res.error || res.data?.error || `Unlock failed (${res.status})`);
            }
            result = res.data;
          } else {
            result = await applyUnlock(target, args.preset);
            warmCache.unlockStatus = null;
          }
          emitProgress(progressToken, 100, 100, result?.message || '解锁处理完成');
          return toolOk(result?.success ? 'Unlock applied.' : (result?.message || 'Unlock failed'), result || {});
        }

        if (action === 'restore') {
          const target = validateUnlockTargetInput(args.target);
          if (!target) {
            return toolError(`Unknown restore target: ${String(args.target ?? '')}`);
          }
          emitProgress(progressToken, 10, 100, `正在恢复官方原始备份 (${target})...`);
          const res = await callSidecarApiDetailed('/api/context/restore', {
            method: 'POST',
            body: { target },
            timeoutMs: 90000
          });
          let result;
          if (!res.networkError) {
            warmCache.unlockStatus = null;
            if (!res.ok) {
              return toolError(res.error || res.data?.error || `Restore failed (${res.status})`);
            }
            result = res.data;
          } else {
            result = await restoreOriginal(target);
            warmCache.unlockStatus = null;
          }
          emitProgress(progressToken, 100, 100, result?.message || '备份还原完成');
          return toolOk(result?.success ? 'Backup restored.' : (result?.message || 'Restore failed'), result || {});
        }

        return toolError(`Unsupported unlock action: ${action}`);
      }

      case 'app_update_action': {
        const action = String(args.action || 'check');
        if (action === 'check') {
          const res = await callSidecarApiDetailed(`/api/update/check${args.force ? '?force=1' : ''}`, {
            timeoutMs: 5000
          });
          if (res.ok && res.data?.currentVersion) {
            return toolOk(`Current v${res.data.currentVersion}, latest v${res.data.latestVersion}`, {
              ...res.data,
              viaSidecarBridge: true
            });
          }
          if (!res.networkError) {
            return toolError(res.error || res.data?.error || `Update check failed (${res.status})`);
          }
          const data = await checkForUpdates();
          return toolOk(`Current v${data.currentVersion}, latest v${data.latestVersion}`, data);
        }

        if (action === 'apply') {
          emitProgress(progressToken, 5, 100, '正在准备检查并下载更新...');
          const result = await applyOneClickUpdate(
            (p) => {
              emitProgress(progressToken, Number(p?.percent) || 50, 100, p?.message || '正在更新...');
            },
            { allowSelfRespawn: false }
          );
          if (result && result.success === false) {
            return toolError(result.error || result.message || 'Update failed.');
          }
          warmCache.heatmap = null;
          warmCache.tasks = null;
          warmCache.accounts = null;
          warmCache.unlockStatus = null;
          warmCache.updatedAt = 0;
          try { markPendingMcpRefresh(); } catch {}
          await callSidecarApiDetailed('/api/plugin/reload', {
            method: 'POST',
            body: { mode: 'invalidate-cache' },
            timeoutMs: 2500
          }).catch(() => null);
          emitProgress(progressToken, 100, 100, result?.message || '更新已应用');
          return toolOk(result?.message || 'Update applied.', result || {});
        }

        return toolError(`Unsupported update action: ${action}`);
      }

      case 'app_customization_list': {
        const res = await fetchCustomizationSettingsToken();
        if (res.ok && Array.isArray(res.data?.targets)) {
          return toolOk(`Found ${res.data.targets.length} customization target(s).`, {
            targets: res.data.targets,
            backupDir: getBackupDir(),
            viaSidecarBridge: true
          });
        }
        if (!res.networkError) {
          return toolError(res.error || res.data?.error || `Failed to list customization targets (${res.status})`);
        }
        resetTargetDiscoveryCache();
        const targets = listTargets();
        return toolOk(`Found ${targets.length} customization target(s).`, {
          targets,
          backupDir: getBackupDir()
        });
      }

      case 'app_customization_inspect': {
        const targetId = typeof args.targetId === 'string' ? args.targetId.trim() : '';
        if (!targetId) {
          return toolError('targetId is required');
        }
        const tokRes = await fetchCustomizationSettingsToken();
        if (tokRes.ok && tokRes.data?.token) {
          const inspectRes = await callSidecarApiDetailed('/api/customization/inspect', {
            method: 'POST',
            headers: { 'X-Context-Settings-Token': tokRes.data.token },
            body: { targetId },
            timeoutMs: 10000
          });
          if (inspectRes.ok && inspectRes.data) {
            return toolOk(`Inspected target ${targetId}.`, { ...inspectRes.data, viaSidecarBridge: true });
          }
          if (!inspectRes.networkError) {
            return toolError(inspectRes.error || inspectRes.data?.error || `Inspect failed (${inspectRes.status})`);
          }
        } else if (!tokRes.networkError) {
          return toolError(tokRes.error || tokRes.data?.error || `Failed to obtain customization token (${tokRes.status})`);
        }

        resetTargetDiscoveryCache();
        const info = inspectTarget(targetId);
        return toolOk(`Inspected target ${targetId}.`, info);
      }

      case 'app_customization_apply': {
        const targetId = typeof args.targetId === 'string' ? args.targetId.trim() : '';
        const expectedHash = typeof args.expectedHash === 'string' ? args.expectedHash.trim() : '';
        if (!targetId) return toolError('targetId is required');
        if (!expectedHash) return toolError('expectedHash is required');

        const applyBody = { targetId, expectedHash };
        if (args.contextMode !== undefined && args.contextMode !== null) {
          applyBody.contextMode = args.contextMode;
        }
        const templatesObj = args.templates !== undefined ? args.templates : args.prompts;
        if (templatesObj !== undefined && templatesObj !== null) {
          applyBody.templates = templatesObj;
        }
        if (args.restorePrompts !== undefined && args.restorePrompts !== null) {
          applyBody.restorePrompts = args.restorePrompts;
        }
        if (args.restoreAll !== undefined && args.restoreAll !== null) {
          applyBody.restoreAll = args.restoreAll;
        }
        if (args.rebaseline !== undefined && args.rebaseline !== null) {
          applyBody.rebaseline = args.rebaseline;
        }

        emitProgress(progressToken, 10, 100, `正在校验并应用内核定制 (${targetId})...`);

        const tokRes = await fetchCustomizationSettingsToken();
        if (tokRes.ok && tokRes.data?.token) {
          const applyRes = await callSidecarApiDetailed('/api/customization/apply', {
            method: 'POST',
            headers: { 'X-Context-Settings-Token': tokRes.data.token },
            body: applyBody,
            timeoutMs: 90000
          });
          if (applyRes.ok && applyRes.data) {
            warmCache.unlockStatus = null;
            emitProgress(progressToken, 100, 100, applyRes.data.message || '内核定制已应用');
            return toolOk(applyRes.data.message || 'Customization applied.', {
              ...applyRes.data,
              viaSidecarBridge: true
            });
          }
          if (!applyRes.networkError) {
            return toolError(applyRes.error || applyRes.data?.error || `Apply failed (${applyRes.status})`);
          }
        } else if (!tokRes.networkError) {
          return toolError(tokRes.error || tokRes.data?.error || `Failed to obtain customization token (${tokRes.status})`);
        }

        resetTargetDiscoveryCache();
        const result = await applyCustomization(applyBody);
        const targetIdLower = targetId.toLowerCase();
        const isPrimaryNonCliTarget =
          targetIdLower === 'desktop' ||
          targetIdLower === 'desktop_alt' ||
          (targetIdLower === 'custom' && result?.context?.targetKind !== 'cli');
        if (isPrimaryNonCliTarget) {
          try {
            if (applyBody.restoreAll || applyBody.contextMode === 'stock') {
              savePreset('256k', { syncCli: false });
            } else if (
              applyBody.contextMode === '512k' ||
              applyBody.contextMode === '900k' ||
              applyBody.contextMode === 'dynamic'
            ) {
              savePreset(applyBody.contextMode, { syncCli: false });
            }
          } catch {}
        }
        clearUnlockCaches();
        warmCache.unlockStatus = null;
        emitProgress(progressToken, 100, 100, result?.message || '内核定制已应用');
        return toolOk(result?.message || 'Customization applied.', result || {});
      }

      // Model-visible read-only diagnostic tools (sanitized)
      case 'get_context_summary': {
        const resolved = await resolveSessionDetail(args.conversationId);
        if (resolved.error) {
          return toolError(resolved.error);
        }
        const data = resolved.data || {};
        const ov = data.overview || {};
        const summary = {
          conversationId: resolved.resolvedId,
          title: data.meta?.title || resolved.resolvedId || 'Active Session',
          model: data.meta?.model || ov.modelName || data.meta?.modelName || '',
          currentTotalContext: ov.currentTotalContext ?? 0,
          effectiveLimit: ov.effectiveLimit ?? null,
          usagePercent: ov.usagePercent ?? 0,
          remainingTokens: ov.remainingTokens ?? null,
          activePreset: ov.activePreset || null,
          totalModelTurns: ov.totalModelTurns ?? 0,
          cacheHitRatio: ov.avgCacheHitRatio ?? ov.cacheHitRatio ?? null,
          estimatedCost: data.cost?.total ?? ov.estimatedCost ?? null,
          healthStatus: ov.healthStatus || null,
          breakdown: data.breakdown || null,
          performance: data.performance
            ? {
                avgLatencySec: data.performance.latency?.avgSeconds ?? data.performance.avgLatencySec ?? null,
                avgThroughputTps: data.performance.bodySpeed?.median ?? data.performance.totalSpeed?.avg ?? data.performance.avgThroughputTps ?? null,
                compactionCount: Array.isArray(data.compactions) ? data.compactions.length : 0
              }
            : null
        };
        const text = `Session ${summary.conversationId || 'active'}: ${summary.currentTotalContext} / ${summary.effectiveLimit ?? 'dynamic'} tokens (${summary.usagePercent}%), cache hit ${summary.cacheHitRatio ?? '--'}%.`;
        return toolOk(text, summary);
      }

      case 'get_token_usage': {
        const range = typeof args.range === 'string' && VALID_RANGES.includes(args.range) ? args.range : 'today';
        const start = typeof args.start === 'string' ? args.start : '';
        const end = typeof args.end === 'string' ? args.end : '';
        const res = await callSidecarApiDetailed(
          `/api/global-tokens?range=${encodeURIComponent(range)}&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`,
          { timeoutMs: 6000 }
        );
        let raw;
        if (res.ok && res.data && res.data.totalTokens) {
          raw = res.data;
        } else if (!res.networkError) {
          return toolError(res.error || res.data?.error || `Failed to get token usage (${res.status})`);
        } else {
          raw = await analyzeGlobalTokensAsync(range, { start, end, force: false });
        }
        const parseCount = (v) => {
          if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
          const n = Number(String(v || '0').replace(/,/g, '').trim());
          return Number.isFinite(n) ? n : 0;
        };
        const summary = {
          range: raw?.range || range,
          startDate: raw?.startDate || start || null,
          endDate: raw?.endDate || end || null,
          totalTokens: raw?.totalTokens || null,
          cost: raw?.costEstimate || raw?.cost || null,
          requests: raw?.costEstimate?.requests || raw?.requests || null,
          cacheHitRatio: raw?.cacheHitRatio ?? raw?.totals?.cacheHitRatio ?? null,
          sessionCount: raw?.sessionCount ?? raw?.totals?.sessionCount ?? null,
          models: Array.isArray(raw?.models)
            ? raw.models.slice(0, 10).map(m => ({
                model: m.model || m.name || 'unknown',
                totalTokens: m.rawTotal ?? m.totalTokens ?? m.total_tokens ?? 0,
                inputTokens: m.rawInput ?? parseCount(m.inputTokens ?? m.input_tokens ?? m.input),
                outputTokens: m.rawOutput ?? parseCount(m.outputTokens ?? m.output_tokens ?? m.output),
                cachedTokens: m.rawCache ?? parseCount(m.cachedTokens ?? m.cached_tokens ?? m.cache),
                requests: m.requests ?? 0,
                isPriced: m.isPriced !== false,
                cost: m.rawCost ?? m.cost ?? null
              }))
            : []
        };
        const text = `Token usage (${summary.range}): ${summary.totalTokens?.compact ?? '0'} tokens.`;
        return toolOk(text, summary);
      }

      case 'get_account_quota': {
        const payload = await fetchAccountsQuotaPayload(Boolean(args.force));
        const rawQuota = payload?.quota || {};
        const rawAccounts = Array.isArray(payload?.accounts?.accounts) ? payload.accounts.accounts : [];
        const rawGroups = Array.isArray(rawQuota.quotaGroups)
          ? rawQuota.quotaGroups
          : (Array.isArray(rawQuota.groups) ? rawQuota.groups : []);
        const sanitizeWindow = (w, capped = false) => w ? {
          remainingPercent: capped ? 0 : (w.effectivePercent ?? w.remainingPercent ?? null),
          resetTime: w.resetTime || null,
          isExhausted: Boolean(capped || w.isExhausted),
          isEstimatedReset: Boolean(w.isEstimatedReset)
        } : null;
        const sanitized = {
          quota: {
            available: Boolean(rawQuota.available),
            stale: Boolean(rawQuota.fromDiskCache || rawQuota.stale),
            source: rawQuota.quotaSource || rawQuota.source || null,
            account: rawQuota.account
              ? {
                  email: rawQuota.account.email || '',
                  tier: rawQuota.account.planName || rawQuota.account.planTier || rawQuota.account.tier || rawQuota.account.plan || ''
                }
              : null,
            groups: rawGroups.map(g => {
              const cappedByWeekly = Boolean(
                g.cappedByWeekly ||
                g.fiveHour?.cappedByWeekly ||
                (g.weekly && !g.weekly.isEstimatedReset && typeof g.weekly.remainingPercent === 'number' && g.weekly.remainingPercent <= 0)
              );
              const fiveHour = sanitizeWindow(g.fiveHour, cappedByWeekly);
              const weekly = sanitizeWindow(g.weekly, false);
              const primaryWin = fiveHour || weekly || g;
              return {
                id: g.key || g.id || g.label || g.title || '',
                label: g.title || g.label || g.key || g.id || '',
                remainingPercent: primaryWin === g
                  ? (g.effectivePercent ?? g.remainingPercent ?? null)
                  : (primaryWin.remainingPercent ?? null),
                resetTime: primaryWin.resetTime || null,
                isEstimatedReset: Boolean(primaryWin.isEstimatedReset),
                cappedByWeekly,
                ...(fiveHour ? { fiveHour } : {}),
                ...(weekly ? { weekly } : {})
              };
            }),
            error: rawQuota.available ? null : (rawQuota.error || null)
          },
          accounts: {
            activeAccountId: rawAccounts.find(a => a.isCurrent)?.id || payload?.accounts?.activeAccountId || null,
            count: rawAccounts.length,
            list: rawAccounts.map(a => ({
              id: a.id || '',
              email: a.email || '',
              alias: a.alias || '',
              isCurrent: Boolean(a.isCurrent),
              tier: a.planName || a.planTier || a.tier || '',
              minQuotaPercent: a.effectiveQuota?.minRemainingPercent ?? a.lastQuota?.minRemainingPercent ?? a.minQuotaPercent ?? null
            }))
          }
        };
        const activeEmail = sanitized.quota.account?.email || 'none';
        return toolOk(`Account quota (${activeEmail}), ${sanitized.accounts.count} saved account(s).`, sanitized);
      }

      default:
        return toolError(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return toolError(err?.message || 'Internal tool execution error');
  }
}

async function handleMessage(msg) {
  let id;
  let isNotification = true;

  try {
    const { id: reqId, method, params } = msg;
    id = reqId;
    isNotification = id === undefined || id === null;

    if (method === 'initialize') {
      const clientVersion = params?.protocolVersion || '2025-03-26';
      sendResult(id, {
        protocolVersion: clientVersion,
        capabilities: {
          tools: {},
          resources: {}
        },
        serverInfo: {
          name: 'agy-context-dashboard',
          version: getLocalVersion()
        }
      });
      return;
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }

    if (method === 'ping') {
      if (!isNotification) sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      lastToolActivityAt = Date.now();
      const progressToken = params?._meta?.progressToken;
      const result = await handleToolCall(params?.name, params?.arguments || {}, { progressToken });
      if (!isNotification) {
        sendResult(id, result);
      }
      return;
    }

    if (method === 'resources/list') {
      sendResult(id, {
        resources: [
          {
            uri: DASHBOARD_URI,
            name: 'Context Inspector Dashboard',
            description: 'Antigravity Context Inspector full-screen dashboard UI',
            mimeType: DASHBOARD_MIME,
            _meta: {
              ui: DASHBOARD_UI_META
            }
          }
        ]
      });
      return;
    }

    if (method === 'resources/read') {
      lastToolActivityAt = Date.now();
      const uri = params?.uri;
      if (uri !== DASHBOARD_URI) {
        sendError(id, -32602, `Unknown resource URI: ${uri}`);
        return;
      }
      const html = readDashboardHtml();
      sendResult(id, {
        contents: [
          {
            uri: DASHBOARD_URI,
            mimeType: DASHBOARD_MIME,
            text: html,
            _meta: {
              ui: DASHBOARD_UI_META
            }
          }
        ]
      });
      return;
    }

    if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (!isNotification) {
      sendError(id, -32603, err?.message || 'Internal server error');
    }
  }
}

const flushOnExit = () => {
  if (IS_ISOLATED_TEST_MODE && !process.env.AGY_CONTEXT_PLUGIN_DATA_DIR && !process.env.ANTIGRAVITY_APP_DATA_DIR) {
    return;
  }
  try { flushDiskTokenIndexSync(); } catch {}
};

let pendingRequests = 0;
let stdinClosed = false;

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, 'Parse error');
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }
  pendingRequests += 1;
  handleMessage(parsed)
    .catch(() => {})
    .finally(() => {
      pendingRequests -= 1;
      if (stdinClosed && pendingRequests === 0) {
        flushOnExit();
        process.exit(0);
      }
    });
});

rl.on('close', () => {
  stdinClosed = true;
  if (pendingRequests === 0) {
    flushOnExit();
    process.exit(0);
  }
});

if (!IS_ISOLATED_TEST_MODE) {
  // Pre-warm Google Fonts CSS disk cache in background if missing/expired (non-blocking)
  getGoogleFontsCssForHtml();

  const warmupTimer = setTimeout(() => {
    refreshWarmSnapshot().catch(() => {});
  }, 600);
  warmupTimer.unref();

  // Refresh warm cache only while the dashboard has been active recently (zero idle polling)
  const warmRefreshInterval = setInterval(() => {
    if (lastToolActivityAt > 0 && Date.now() - lastToolActivityAt < 5 * 60 * 1000) {
      refreshWarmSnapshot().catch(() => {});
    }
  }, 180000);
  warmRefreshInterval.unref();
}

process.on('exit', flushOnExit);
process.on('SIGINT', () => { flushOnExit(); process.exit(0); });
process.on('SIGTERM', () => { flushOnExit(); process.exit(0); });
