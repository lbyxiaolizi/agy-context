/**
 * @fileoverview Sidecar Web Server for Antigravity Context Inspector
 * Runs in the background continuously when Antigravity starts, providing
 * live real-time context analytics embedded in the Antigravity Auxiliary Pane.
 */

import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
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
  const raw = [];
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(os.homedir(), 'AppData', 'Roaming');
    const localApp = process.env.LOCALAPPDATA || join(os.homedir(), 'AppData', 'Local');
    const cmdPath = join(appData, 'Antigravity', 'bin', 'agy-node.cmd');
    if (existsSync(cmdPath)) {
      try {
        const text = readFileSync(cmdPath, 'utf8');
        const m = text.match(/"([^"]+Antigravity\.exe)"/i);
        if (m && existsSync(m[1])) {
          raw.push({ bin: m[1], isElectron: true });
        }
      } catch {}
    }
    const defaultExe = join(localApp, 'Programs', 'antigravity', 'Antigravity.exe');
    if (existsSync(defaultExe)) {
      raw.push({ bin: defaultExe, isElectron: true });
    }
  } else if (process.platform === 'darwin') {
    const macApps = [
      '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
      join(os.homedir(), 'Applications', 'Antigravity.app', 'Contents', 'MacOS', 'Antigravity')
    ];
    for (const p of macApps) {
      if (existsSync(p)) raw.push({ bin: p, isElectron: true });
    }
  } else {
    for (const p of [
      '/usr/bin/antigravity',
      '/opt/Antigravity/antigravity',
      '/opt/antigravity/antigravity',
      join(os.homedir(), '.local', 'bin', 'antigravity')
    ]) {
      if (existsSync(p)) raw.push({ bin: p, isElectron: true });
    }
  }

  // Fallback: probe sibling / NVM Node >= 22.13 installs
  const nvmRoots = new Set();
  const siblingRoot = process.platform === 'win32'
    ? dirname(dirname(process.execPath))
    : dirname(dirname(dirname(process.execPath)));
  if (siblingRoot) nvmRoots.add(siblingRoot);
  if (process.env.NVM_HOME) nvmRoots.add(process.env.NVM_HOME);
  if (process.env.NVM_DIR) nvmRoots.add(join(process.env.NVM_DIR, 'versions', 'node'));
  nvmRoots.add(join(os.homedir(), '.nvm', 'versions', 'node'));

  for (const installsRoot of nvmRoots) {
    try {
      if (!existsSync(installsRoot)) continue;
      const dirs = readdirSync(installsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => ({ name: d.name, ver: parseSemverTuple(d.name) }))
        .filter((d) => isModernNodeTuple(d.ver))
        .sort((a, b) => (b.ver[0] - a.ver[0]) || (b.ver[1] - a.ver[1]) || (b.ver[2] - a.ver[2]));
      for (const d of dirs) {
        const exe = process.platform === 'win32'
          ? join(installsRoot, d.name, 'node.exe')
          : join(installsRoot, d.name, 'bin', 'node');
        if (existsSync(exe)) raw.push({ bin: exe, isElectron: false });
      }
    } catch {}
  }

  const seen = new Set();
  const unique = [];
  for (const cand of raw) {
    const norm = process.platform === 'win32' ? resolve(cand.bin).toLowerCase() : resolve(cand.bin);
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

function findVerifiedModernRuntime() {
  for (const cand of collectModernRuntimeCandidates()) {
    if (runtimeSupportsNativeSqlite(cand)) return cand;
  }
  return null;
}

if (!hasNativeSqlite() && !process.env.AGY_SIDECAR_REEXEC) {
  const candidate = findVerifiedModernRuntime();
  if (candidate) {
    const env = { ...process.env, AGY_SIDECAR_REEXEC: '1' };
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

    const exitCode = await new Promise((resolveExit) => {
      child.on('exit', (code) => resolveExit(typeof code === 'number' ? code : 0));
      child.on('error', () => resolveExit(1));
    });
    process.exit(exitCode);
  }
}

const [
  {
    analyzeTranscript,
    analyzeGlobalTokensAsync,
    resolveTranscriptPath,
    warmupGlobalTokenIndex,
    getCachedWeeklyTokenSummary,
    flushDiskTokenIndexSync,
    applyPresetToOverview
  },
  {
    checkForUpdates,
    applyOneClickUpdate,
    getLocalVersion,
    restartSidecarService
  },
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
    getSettingsToken,
    CustomizationError,
    resetTargetDiscoveryCache
  },
  {
    fetchAccountQuota,
    readLiveQuotaCache,
    listAccounts,
    captureCurrentAccountSnapshotAsync,
    switchAccountAsync,
    updateAccountAliasAsync,
    deleteAccountAsync,
    restartAntigravityApp
  },
  {
    getTaskMonitorData,
    markTaskRead,
    markAllTasksRead,
    getActivityHeatmapAsync
  },
  {
    writeSidecarRuntime,
    removeSidecarRuntime,
    hasPendingMcpRefresh,
    clearPendingMcpRefresh,
    getSidecarRuntimePath
  },
  { getGoogleFontsCssForHtml }
] = await Promise.all([
  import('../../scripts/context-analyzer.mjs'),
  import('../../scripts/updater.mjs'),
  import('../../scripts/context-unlocker.mjs'),
  import('../../scripts/customization-service.mjs'),
  import('../../scripts/account-manager.mjs'),
  import('../../scripts/task-monitor.mjs'),
  import('../../scripts/sidecar-bridge.mjs'),
  import('../../scripts/font-cache.mjs')
]);

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_JSON_PATH = join(__dirname, '..', '..', 'plugin.json');
const RAW_PORT = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
const PARSED_PORT = RAW_PORT !== undefined && RAW_PORT !== '' ? Number(RAW_PORT) : 5173;
const PORT = Number.isInteger(PARSED_PORT) && PARSED_PORT >= 0 && PARSED_PORT <= 65535 ? PARSED_PORT : 5173;
const ENV_TOKEN = String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '').trim();
const EFFECTIVE_TOKEN = ENV_TOKEN || crypto.randomBytes(24).toString('hex');
const HOST = '127.0.0.1';
const APP_DATA_DIR = process.env.ANTIGRAVITY_APP_DATA_DIR || join(os.homedir(), '.gemini', 'antigravity');

const IS_ISOLATED_TEST_MODE = Boolean(
  process.env.AGY_CONTEXT_TEST_MODE === '1' ||
  process.env.AGY_CONTEXT_CONFIG_DIR ||
  process.env.AGY_CONTEXT_BACKUP_DIR
);
const DEFAULT_REAL_PLUGIN_DATA_DIR = resolve(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-context');
const ACTIVE_PLUGIN_DATA_DIR = dirname(getSidecarRuntimePath());
const HAS_ISOLATED_PLUGIN_DIR = Boolean(
  (process.env.AGY_CONTEXT_PLUGIN_DATA_DIR || process.env.ANTIGRAVITY_APP_DATA_DIR) &&
  resolve(ACTIVE_PLUGIN_DATA_DIR) !== DEFAULT_REAL_PLUGIN_DATA_DIR
);
const ALLOW_SIDECAR_RUNTIME_IO = !IS_ISOLATED_TEST_MODE || HAS_ISOLATED_PLUGIN_DIR;

const staticFileCache = new Map();
let cachedIndexHtml = null;
let lastClientActivityAt = 0;

const SHARED_CACHE_TTL = {
  heatmap: 60000,
  tasks: 5000,
  accounts: 15000,
  unlock: 60000,
  update: 180000
};

const sharedCache = {
  heatmap: null,
  heatmapAt: 0,
  heatmapGen: 0,
  heatmapPromise: null,
  tasks: null,
  tasksAt: 0,
  tasksLimit: 0,
  tasksGen: 0,
  tasksPromise: null,
  tasksPromiseLimit: 0,
  accounts: null,
  accountsAt: 0,
  accountsGen: 0,
  accountsPromise: null,
  unlock: null,
  unlockAt: 0,
  unlockGen: 0,
  unlockPromise: null,
  update: null,
  updateAt: 0,
  updateGen: 0,
  updatePromise: null,
  warmedAt: 0,
  warmingPromise: null,
  p1WarmingPromise: null
};

// ---------------------------------------------------------------------------
// SSE Clients & Bounded FIFO Jump Command Queue
// ---------------------------------------------------------------------------
const MAX_SSE_CLIENTS = 32;
const MAX_UI_POLLERS = 32;
const MAX_JUMP_QUEUE = 16;
const SSE_KEEPALIVE_MS = 25000;

const sseClients = new Set();
const waitingUiPollers = new Set();
const pendingJumpQueue = [];

let lastTasksSignature = '';
let lastAccountsSignature = '';

function formatSseMessage(eventName, data) {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

function emitSseEvent(eventName, data = {}) {
  if (sseClients.size === 0) return 0;
  const frame = formatSseMessage(eventName, data);
  let delivered = 0;
  for (const client of Array.from(sseClients)) {
    if (!client || client.closed || client.res.writableEnded || client.res.destroyed) {
      client?.cleanup?.();
      continue;
    }
    try {
      client.res.write(frame);
      delivered += 1;
    } catch {
      client.cleanup?.();
    }
  }
  return delivered;
}

function pruneExpiredJumpCommands(now = Date.now()) {
  while (pendingJumpQueue.length > 0 && pendingJumpQueue[0].expiresAt <= now) {
    pendingJumpQueue.shift();
  }
  for (let i = pendingJumpQueue.length - 1; i >= 0; i--) {
    if (pendingJumpQueue[i].expiresAt <= now) {
      pendingJumpQueue.splice(i, 1);
    }
  }
}

function enqueueJumpCommand(conversationId, onDelivered = null) {
  pruneExpiredJumpCommands();
  if (pendingJumpQueue.length >= MAX_JUMP_QUEUE) {
    pendingJumpQueue.shift();
  }
  const entry = {
    type: 'jump-conversation',
    conversationId,
    expiresAt: Date.now() + 15000,
    onDelivered: typeof onDelivered === 'function' ? onDelivered : null
  };
  pendingJumpQueue.push(entry);
  return entry;
}

function peekNextJumpCommand() {
  pruneExpiredJumpCommands();
  if (pendingJumpQueue.length === 0) return null;
  const cmd = pendingJumpQueue[0];
  return { type: 'jump-conversation', conversationId: cmd.conversationId };
}

function ackFrontJumpCommand() {
  const cmd = pendingJumpQueue.shift();
  if (cmd && typeof cmd.onDelivered === 'function') {
    try { cmd.onDelivered(); } catch {}
  }
}

function dispatchPendingJumpQueue() {
  pruneExpiredJumpCommands();
  if (pendingJumpQueue.length === 0) return false;
  const waiters = Array.from(waitingUiPollers).reverse();
  let deliveredAny = false;
  for (const waiter of waiters) {
    const preview = peekNextJumpCommand();
    if (!preview) break;
    if (waiter.deliver(preview)) {
      ackFrontJumpCommand();
      deliveredAny = true;
    }
  }
  return deliveredAny;
}

function invalidateSharedHeatmap() {
  sharedCache.heatmapGen += 1;
  sharedCache.heatmap = null;
  sharedCache.heatmapAt = 0;
  sharedCache.heatmapPromise = null;
}

function invalidateSharedTasks() {
  sharedCache.tasksGen += 1;
  sharedCache.tasks = null;
  sharedCache.tasksAt = 0;
  sharedCache.tasksLimit = 0;
  sharedCache.tasksPromise = null;
  sharedCache.tasksPromiseLimit = 0;
}

function invalidateSharedAccounts() {
  sharedCache.accountsGen += 1;
  sharedCache.accounts = null;
  sharedCache.accountsAt = 0;
  sharedCache.accountsPromise = null;
}

function invalidateSharedUnlock() {
  sharedCache.unlockGen += 1;
  sharedCache.unlock = null;
  sharedCache.unlockAt = 0;
  sharedCache.unlockPromise = null;
}

function invalidateSharedUpdate() {
  sharedCache.updateGen += 1;
  sharedCache.update = null;
  sharedCache.updateAt = 0;
  sharedCache.updatePromise = null;
}

function buildTasksSignature(data) {
  if (!data) return '';
  const top = Array.isArray(data.sessions) && data.sessions[0] ? `${data.sessions[0].id}:${data.sessions[0].updateTimeMs}` : '';
  return `${data.counts?.running ?? 0}|${data.counts?.unread ?? 0}|${top}`;
}

function buildAccountsSignature(bundle) {
  if (!bundle) return '';
  const q = bundle.quota;
  const a = bundle.accounts;
  const firstPct = q?.groups?.[0]?.effectivePercent ?? q?.groups?.[0]?.remainingPercent ?? '';
  return `${q?.available ? 1 : 0}|${q?.account?.email || ''}|${firstPct}|${a?.activeAccountId || ''}|${a?.accounts?.length ?? 0}`;
}

async function getSharedHeatmap({ days = 365, force = false } = {}) {
  const spanDays = Math.max(30, Math.min(365, Number(days) || 365));
  if (spanDays !== 365) {
    return getActivityHeatmapAsync({ days: spanDays, force: Boolean(force) });
  }
  const now = Date.now();
  if (!force && sharedCache.heatmap && now - sharedCache.heatmapAt < SHARED_CACHE_TTL.heatmap) {
    return sharedCache.heatmap;
  }
  if (!force && sharedCache.heatmapPromise) {
    return sharedCache.heatmapPromise;
  }
  if (force) {
    sharedCache.heatmapGen += 1;
  }
  const myGen = sharedCache.heatmapGen;
  const p = (async () => {
    const data = await getActivityHeatmapAsync({ days: 365, force: Boolean(force) });
    if (myGen === sharedCache.heatmapGen) {
      sharedCache.heatmap = data;
      sharedCache.heatmapAt = Date.now();
    }
    return data;
  })();
  sharedCache.heatmapPromise = p;
  try {
    return await p;
  } finally {
    if (sharedCache.heatmapPromise === p) sharedCache.heatmapPromise = null;
  }
}

function sliceTasksPayload(data, limit) {
  if (!data || !Array.isArray(data.sessions) || data.sessions.length <= limit) {
    return data;
  }
  const sessions = data.sessions.slice(0, limit);
  return {
    ...data,
    counts: data.counts ? { ...data.counts, totalSessions: sessions.length } : data.counts,
    sessions
  };
}

async function getSharedTasks({ sessionLimit = 30, force = false } = {}) {
  const limit = Math.max(1, Math.min(200, Number(sessionLimit) || 30));
  const now = Date.now();
  if (!force && sharedCache.tasks && sharedCache.tasksLimit >= limit && now - sharedCache.tasksAt < SHARED_CACHE_TTL.tasks) {
    return sliceTasksPayload(sharedCache.tasks, limit);
  }
  if (!force && sharedCache.tasksPromise && sharedCache.tasksPromiseLimit >= limit) {
    const data = await sharedCache.tasksPromise;
    return sliceTasksPayload(data, limit);
  }

  if (force) {
    sharedCache.tasksGen += 1;
  }
  const myGen = sharedCache.tasksGen;
  const fetchLimit = Math.max(limit, 60);
  const p = (async () => {
    const data = await getTaskMonitorData({ sessionLimit: fetchLimit, force: Boolean(force) });
    if (myGen === sharedCache.tasksGen) {
      sharedCache.tasks = data;
      sharedCache.tasksAt = Date.now();
      sharedCache.tasksLimit = fetchLimit;
      const sig = buildTasksSignature(data);
      if (lastTasksSignature && sig !== lastTasksSignature) {
        emitSseEvent('tasks-changed', { counts: data?.counts || null });
      }
      lastTasksSignature = sig;
    }
    return data;
  })();
  sharedCache.tasksPromise = p;
  sharedCache.tasksPromiseLimit = fetchLimit;
  try {
    const data = await p;
    return sliceTasksPayload(data, limit);
  } finally {
    if (sharedCache.tasksPromise === p) {
      sharedCache.tasksPromise = null;
      sharedCache.tasksPromiseLimit = 0;
    }
  }
}

async function getSharedAccountsBundle({ force = false } = {}) {
  const now = Date.now();
  if (!force && sharedCache.accounts && now - sharedCache.accountsAt < SHARED_CACHE_TTL.accounts) {
    return sharedCache.accounts;
  }
  if (!force && sharedCache.accountsPromise) {
    return sharedCache.accountsPromise;
  }
  if (force) {
    sharedCache.accountsGen += 1;
  }
  const myGen = sharedCache.accountsGen;
  const p = (async () => {
    let quota = await fetchAccountQuota({ forceRefresh: Boolean(force) }).catch((err) => ({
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
    const bundle = { quota, accounts };
    if (myGen === sharedCache.accountsGen) {
      sharedCache.accounts = bundle;
      sharedCache.accountsAt = Date.now();
      const sig = buildAccountsSignature(bundle);
      if (lastAccountsSignature && sig !== lastAccountsSignature) {
        emitSseEvent('quota-changed', { currentEmail });
      }
      lastAccountsSignature = sig;
    }
    return bundle;
  })();
  sharedCache.accountsPromise = p;
  try {
    return await p;
  } finally {
    if (sharedCache.accountsPromise === p) sharedCache.accountsPromise = null;
  }
}

async function getSharedUnlockStatus({ force = false } = {}) {
  const now = Date.now();
  if (!force && sharedCache.unlock && now - sharedCache.unlockAt < SHARED_CACHE_TTL.unlock) {
    return sharedCache.unlock;
  }
  if (!force && sharedCache.unlockPromise) {
    return sharedCache.unlockPromise;
  }
  if (force) {
    sharedCache.unlockGen += 1;
  }
  const myGen = sharedCache.unlockGen;
  const p = (async () => {
    const data = await getOverallUnlockStatus({ forceRefresh: Boolean(force) });
    if (myGen === sharedCache.unlockGen) {
      sharedCache.unlock = data;
      sharedCache.unlockAt = Date.now();
    }
    return data;
  })();
  sharedCache.unlockPromise = p;
  try {
    return await p;
  } finally {
    if (sharedCache.unlockPromise === p) sharedCache.unlockPromise = null;
  }
}

async function getSharedUpdateCheck({ force = false } = {}) {
  const now = Date.now();
  if (!force && sharedCache.update && now - sharedCache.updateAt < SHARED_CACHE_TTL.update) {
    return sharedCache.update;
  }
  if (!force && sharedCache.updatePromise) {
    return sharedCache.updatePromise;
  }
  if (force) {
    sharedCache.updateGen += 1;
  }
  const myGen = sharedCache.updateGen;
  const p = (async () => {
    const data = await checkForUpdates();
    if (myGen === sharedCache.updateGen) {
      sharedCache.update = data;
      sharedCache.updateAt = Date.now();
    }
    return data;
  })();
  sharedCache.updatePromise = p;
  try {
    return await p;
  } finally {
    if (sharedCache.updatePromise === p) sharedCache.updatePromise = null;
  }
}

async function warmSharedSidecarP0() {
  if (sharedCache.warmingPromise) return sharedCache.warmingPromise;
  const p = (async () => {
    await warmupGlobalTokenIndex().catch(() => null);
    await Promise.allSettled([
      getSharedHeatmap({ days: 365, force: false }).catch(() => null),
      getSharedTasks({ sessionLimit: 60, force: false }).catch(() => null)
    ]);
    sharedCache.warmedAt = Date.now();
  })();
  sharedCache.warmingPromise = p;
  try {
    await p;
  } finally {
    if (sharedCache.warmingPromise === p) sharedCache.warmingPromise = null;
  }
}

async function warmSharedSidecarP1() {
  if (sharedCache.p1WarmingPromise) return sharedCache.p1WarmingPromise;
  const p = (async () => {
    await Promise.allSettled([
      getSharedAccountsBundle({ force: false }).catch(() => null),
      getSharedUnlockStatus({ force: false }).catch(() => null)
    ]);
  })();
  sharedCache.p1WarmingPromise = p;
  try {
    await p;
  } finally {
    if (sharedCache.p1WarmingPromise === p) sharedCache.p1WarmingPromise = null;
  }
}

function readStaticCached(filePath, encoding = null) {
  const mtimeMs = statSync(filePath).mtimeMs;
  const cached = staticFileCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.content;
  }
  const content = encoding ? readFileSync(filePath, encoding) : readFileSync(filePath);
  staticFileCache.set(filePath, { mtimeMs, content });
  return content;
}

// Read preload.js if available from sidecar_sdk under APP_DATA_DIR, or use token-aware fallback
let preloadJs = '';
const sdkPreload = join(APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js');
try {
  if (existsSync(sdkPreload)) {
    preloadJs = readFileSync(sdkPreload, 'utf8');
  }
} catch {}
if (!preloadJs) {
  preloadJs = `(function () {
  function toPlainHeaders(raw) {
    var out = {};
    if (!raw) return out;
    if (typeof Headers !== 'undefined' && raw instanceof Headers) {
      raw.forEach(function (v, k) { out[k] = v; });
      return out;
    }
    if (Array.isArray(raw)) {
      for (var i = 0; i < raw.length; i++) {
        if (raw[i] && raw[i].length >= 2) out[String(raw[i][0])] = String(raw[i][1]);
      }
      return out;
    }
    var keys = Object.keys(raw);
    for (var j = 0; j < keys.length; j++) out[keys[j]] = raw[keys[j]];
    return out;
  }
  function hasHeaderCI(headers, name) {
    var target = name.toLowerCase();
    return Object.keys(headers).some(function (k) { return k.toLowerCase() === target; });
  }
  window.sidecar = {
    conversationId: new URLSearchParams(window.location.search).get('conversationId') || '',
    fetch: function (url, opts) {
      var nextOpts = Object.assign({}, opts || {});
      var method = String(nextOpts.method || 'GET').toUpperCase();
      var headers = toPlainHeaders(nextOpts.headers);
      if (!hasHeaderCI(headers, 'X-Sidecar-Token')) {
        headers['X-Sidecar-Token'] = window.__AGY_SIDECAR_TOKEN__ || '';
      }
      if (method === 'POST') {
        if (!hasHeaderCI(headers, 'Content-Type')) {
          headers['Content-Type'] = 'application/json';
        }
        if (nextOpts.body === undefined) {
          nextOpts.body = '{}';
        }
      }
      nextOpts.headers = headers;
      return fetch(url, nextOpts);
    }
  };
})();\n`;
}

// ---------------------------------------------------------------------------
// Uniform Security, Host/Origin/CORS & Body Helpers
// ---------------------------------------------------------------------------
const MAX_CUSTOMIZATION_BODY_BYTES = 2 * 1024 * 1024;
const PUBLIC_STATIC_GET_PATHS = new Set([
  '/',
  '/index.html',
  '/preload.js',
  '/logo.svg',
  '/assets/logo.svg',
  '/theme.css',
  '/assets/theme.css',
  '/sidecar.css',
  '/assets/sidecar.css'
]);

function isAllowedOrigin(origin, parsedHost = null) {
  if (!origin) return true;
  if (typeof origin !== 'string') return false;
  const trimmed = origin.trim();
  if (!trimmed || trimmed === 'null') return false;
  if (/^(vscode-webview|antigravity|file):\/\//i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const h = parsed.hostname.toLowerCase();
    if (h !== '127.0.0.1' && h !== 'localhost' && h !== '[::1]') return false;
    if (parsedHost && parsed.host.toLowerCase() !== parsedHost.host) return false;
    return true;
  } catch {
    return false;
  }
}

function isAllowedReferer(referer, parsedHost = null) {
  if (!referer) return true;
  if (typeof referer !== 'string') return false;
  const trimmed = referer.trim();
  if (!trimmed) return false;
  if (/^(vscode-webview|antigravity|file):\/\//i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const h = parsed.hostname.toLowerCase();
    if (h !== '127.0.0.1' && h !== 'localhost' && h !== '[::1]') return false;
    if (parsedHost && parsed.host.toLowerCase() !== parsedHost.host) return false;
    return true;
  } catch {
    return false;
  }
}

function getCorsHeaders(req) {
  const origin = req?.headers?.origin;
  const parsedHost = parseLoopbackHostHeader(req?.headers?.host);
  if (!origin || !isAllowedOrigin(origin, parsedHost)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin'
  };
}

let serverRef = null;
function getActualPort() {
  const addr = serverRef?.address?.();
  if (addr && typeof addr === 'object' && Number.isInteger(addr.port) && addr.port > 0) {
    return addr.port;
  }
  return PORT;
}

function parseLoopbackHostHeader(rawValue) {
  if (!rawValue || typeof rawValue !== 'string') return null;
  let trimmed = rawValue.trim().toLowerCase();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('@') || trimmed.includes('?') || trimmed.includes('#')) {
    return null;
  }
  if (trimmed === '::1') {
    trimmed = '[::1]';
  }
  let parsed;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== HOST && hostname !== 'localhost' && hostname !== '[::1]') {
    return null;
  }
  const boundPort = getActualPort();
  return {
    host: parsed.host.toLowerCase(),
    hostname,
    port: parsed.port || String(boundPort || 80)
  };
}

function sendJson(res, status, data, req = null, cacheNoStore = true, onFlushed = null) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    ...getCorsHeaders(req)
  };
  if (cacheNoStore) {
    headers['Cache-Control'] = 'no-cache';
  }
  if (status === 413) {
    headers['Connection'] = 'close';
  }
  res.writeHead(status, headers);
  const body = req?.method === 'HEAD' ? '' : JSON.stringify(data);
  if (typeof onFlushed === 'function') {
    res.end(body, onFlushed);
  } else {
    res.end(body);
  }
}

function sendCustomizationJson(res, status, payload, req = null) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...getCorsHeaders(req)
  };
  if (status === 413) {
    headers['Connection'] = 'close';
  }
  res.writeHead(status, headers);
  const body = req?.method === 'HEAD' ? '' : JSON.stringify(payload);
  res.end(body);
}

function sendMethodNotAllowed(res, allow, req = null) {
  res.writeHead(405, {
    'Content-Type': 'application/json; charset=utf-8',
    'Allow': allow,
    ...getCorsHeaders(req)
  });
  res.end(req?.method === 'HEAD' ? '' : JSON.stringify({ error: `Method not allowed; use ${allow}` }));
}

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function readJsonBody(req, maxBytes = 1024 * 1024, { CustomizationErr = false } = {}) {
  const makeErr = (status, msg) => (CustomizationErr ? new CustomizationError(status, msg) : createHttpError(status, msg));
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectBody(err);
    };

    const onError = (err) => {
      fail(makeErr(400, `Request body read error: ${err?.message || 'stream error'}`));
    };

    const onAborted = () => {
      fail(makeErr(400, 'Request body aborted by client'));
    };

    const onClose = () => {
      if (!settled && !req.complete) {
        fail(makeErr(400, 'Request body connection closed prematurely'));
      }
    };

    const onData = (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        chunks.length = 0;
        req.pause();
        fail(makeErr(413, `Request body exceeds the ${maxBytes} byte limit`));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const bodyStr = Buffer.concat(chunks).toString('utf8').trim();
      if (!bodyStr) return resolveBody({});
      let parsed;
      try {
        parsed = JSON.parse(bodyStr);
      } catch (err) {
        rejectBody(makeErr(400, `Invalid JSON request body: ${err.message}`));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        rejectBody(makeErr(400, 'JSON request body must be an object'));
        return;
      }
      resolveBody(parsed);
    };

    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
    req.on('data', onData);
    req.on('end', onEnd);
  });
}

function readCustomizationJsonBody(req, limitBytes = MAX_CUSTOMIZATION_BODY_BYTES) {
  return readJsonBody(req, limitBytes, { CustomizationErr: true });
}

function extractConvIdFromTranscriptPath(transcriptPath) {
  if (!transcriptPath) return '';
  try {
    const rel = relative(join(APP_DATA_DIR, 'brain'), transcriptPath);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      const seg = rel.split(/[/\\]/)[0];
      if (seg && /^[a-zA-Z0-9_-]+$/.test(seg)) return seg;
    }
  } catch {}
  const anchored = transcriptPath.match(/(?:^|[/\\])brain[/\\]([^/\\]+)[/\\]\.system_generated[/\\]/);
  return anchored ? anchored[1] : '';
}

function validateUnlockTargetParam(rawTarget) {
  if (rawTarget === undefined || rawTarget === null) return 'desktop';
  if (typeof rawTarget !== 'string') return null;
  const norm = rawTarget.trim().toLowerCase();
  if (!norm) return null;
  if (norm === 'all' || norm === 'desktop' || norm === 'cli') return norm;
  resetTargetDiscoveryCache();
  const known = listTargets().some((t) => t.id.toLowerCase() === norm);
  return known ? norm : null;
}

function injectTokenIntoHtml(html) {
  const safeTokenLiteral = JSON.stringify(EFFECTIVE_TOKEN)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e');
  const scriptTag = `<script>window.__AGY_SIDECAR_TOKEN__ = ${safeTokenLiteral};</script>`;
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (match) => `${match}\n  ${scriptTag}`);
  }
  if (/<\/head>/i.test(html)) {
    return html.replace(/<\/head>/i, `  ${scriptTag}\n</head>`);
  }
  return `${scriptTag}\n${html}`;
}

const server = createServer(async (req, res) => {
  const origin = req.headers.origin;
  const referer = req.headers.referer;

  let url;
  try {
    const rawUrl = typeof req.url === 'string' ? req.url : '/';
    if (!rawUrl || /\0/.test(rawUrl) || rawUrl.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawUrl)) {
      sendJson(res, 400, { error: 'Invalid request URL' }, req);
      return;
    }
    url = new URL(rawUrl, `http://${HOST}:${getActualPort() || 80}`);
  } catch {
    sendJson(res, 400, { error: 'Invalid request URL' }, req);
    return;
  }

  const parsedHost = parseLoopbackHostHeader(req.headers.host);

  if (origin && !isAllowedOrigin(origin, parsedHost)) {
    sendJson(res, 403, { error: 'Forbidden origin' }, req);
    return;
  }
  if (!origin && referer && !isAllowedReferer(referer, parsedHost)) {
    sendJson(res, 403, { error: 'Forbidden referer' }, req);
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...getCorsHeaders(req),
      'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Sidecar-Token, X-Context-Settings-Token'
    });
    res.end();
    return;
  }

  // Public static paths: GET/HEAD only (405 otherwise)
  if (PUBLIC_STATIC_GET_PATHS.has(url.pathname)) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD', req);
      return;
    }

    if (url.pathname === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-cache',
        ...getCorsHeaders(req)
      });
      res.end(req.method === 'HEAD' ? '' : preloadJs);
      return;
    }

    if (url.pathname === '/theme.css' || url.pathname === '/assets/theme.css') {
      try {
        const themePath = join(__dirname, '..', '..', 'assets', 'theme.css');
        res.writeHead(200, {
          'Content-Type': 'text/css; charset=utf-8',
          'Cache-Control': 'no-cache',
          ...getCorsHeaders(req)
        });
        res.end(req.method === 'HEAD' ? '' : readStaticCached(themePath, 'utf8'));
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...getCorsHeaders(req) });
        res.end(req.method === 'HEAD' ? '' : 'Theme CSS not found');
      }
      return;
    }

    if (url.pathname === '/sidecar.css' || url.pathname === '/assets/sidecar.css') {
      try {
        const sidecarCssPath = join(__dirname, 'sidecar.css');
        res.writeHead(200, {
          'Content-Type': 'text/css; charset=utf-8',
          'Cache-Control': 'no-cache',
          ...getCorsHeaders(req)
        });
        res.end(req.method === 'HEAD' ? '' : readStaticCached(sidecarCssPath, 'utf8'));
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...getCorsHeaders(req) });
        res.end(req.method === 'HEAD' ? '' : 'Sidecar CSS not found');
      }
      return;
    }

    if (url.pathname === '/logo.svg' || url.pathname === '/assets/logo.svg') {
      try {
        const logoPath = join(__dirname, '..', '..', 'assets', 'logo.svg');
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'no-cache',
          ...getCorsHeaders(req)
        });
        res.end(req.method === 'HEAD' ? '' : readStaticCached(logoPath));
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...getCorsHeaders(req) });
        res.end(req.method === 'HEAD' ? '' : 'Logo not found');
      }
      return;
    }

    // Serve Main Dashboard HTML (/ or /index.html) with injected token & no-cache
    try {
      const htmlPath = join(__dirname, 'index.html');
      const htmlMtimeMs = statSync(htmlPath).mtimeMs;
      const pluginMtimeMs = existsSync(PLUGIN_JSON_PATH) ? statSync(PLUGIN_JSON_PATH).mtimeMs : 0;
      const { css: fontsCss, mtimeMs: fontsMtimeMs } = getGoogleFontsCssForHtml();
      let html;
      if (
        cachedIndexHtml &&
        cachedIndexHtml.htmlMtimeMs === htmlMtimeMs &&
        cachedIndexHtml.pluginMtimeMs === pluginMtimeMs &&
        cachedIndexHtml.fontsMtimeMs === fontsMtimeMs
      ) {
        html = cachedIndexHtml.html;
      } else {
        const rawHtml = readFileSync(htmlPath, 'utf8')
          .replace('/* __AGY_GOOGLE_FONTS_CSS__ */', () => fontsCss)
          .replaceAll('__AGY_PLUGIN_VERSION__', getLocalVersion());
        html = injectTokenIntoHtml(rawHtml);
        cachedIndexHtml = { htmlMtimeMs, pluginMtimeMs, fontsMtimeMs, html };
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        ...getCorsHeaders(req)
      });
      res.end(req.method === 'HEAD' ? '' : html);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', ...getCorsHeaders(req) });
      res.end(req.method === 'HEAD' ? '' : 'Error loading dashboard: ' + err.message);
    }
    return;
  }

  // Uniform Security Enforcement across ALL /api/* endpoints
  if (url.pathname.startsWith('/api/')) {
    if (!parsedHost) {
      sendJson(res, 403, { error: 'Rejected: Host header is not an allowed loopback address' }, req);
      return;
    }

    const headerToken = typeof req.headers['x-sidecar-token'] === 'string'
      ? req.headers['x-sidecar-token'].trim()
      : '';
    const isSseGet = req.method === 'GET' && url.pathname === '/api/events';
    const queryToken = isSseGet ? String(url.searchParams.get('token') || '').trim() : '';
    const providedToken = headerToken || queryToken;
    if (!providedToken || providedToken !== EFFECTIVE_TOKEN) {
      sendJson(res, 401, { error: 'Unauthorized sidecar request' }, req);
      return;
    }

    if (req.method === 'POST') {
      if (url.pathname === '/api/customization/inspect' || url.pathname === '/api/customization/apply') {
        const csrfToken = req.headers['x-context-settings-token'];
        if (!csrfToken || csrfToken !== getSettingsToken()) {
          sendCustomizationJson(res, 403, { error: 'Rejected: missing or invalid X-Context-Settings-Token header' }, req);
          return;
        }
      }
      const contentType = String(req.headers['content-type'] || '').trim().toLowerCase();
      const mimeType = contentType.split(';')[0].trim();
      if (mimeType !== 'application/json') {
        sendJson(res, 415, { error: 'Content-Type must be application/json' }, req);
        return;
      }
    }

    if (
      url.pathname !== '/api/plugin/reload' &&
      url.pathname !== '/api/ui-commands/poll' &&
      url.pathname !== '/api/health'
    ) {
      lastClientActivityAt = Date.now();
    }
  }

  // API: Lightweight Health Endpoint
  if (url.pathname === '/api/health') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD', req);
      return;
    }
    sendJson(res, 200, {
      ok: true,
      version: getLocalVersion(),
      pid: process.pid,
      port: getActualPort(),
      uptimeMs: Math.round(process.uptime() * 1000),
      sseClients: sseClients.size
    }, req);
    return;
  }

  // API: Server-Sent Events Stream (/api/events)
  if (url.pathname === '/api/events') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET', req);
      return;
    }
    if (sseClients.size >= MAX_SSE_CLIENTS) {
      sendJson(res, 503, { error: 'Too many active SSE clients' }, req);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...getCorsHeaders(req)
    });
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const client = {
      res,
      closed: false,
      keepaliveTimer: null,
      cleanup: null
    };

    const cleanup = () => {
      if (client.closed) return;
      client.closed = true;
      if (client.keepaliveTimer) {
        clearInterval(client.keepaliveTimer);
        client.keepaliveTimer = null;
      }
      sseClients.delete(client);
      res.off('close', cleanup);
      res.off('error', cleanup);
    };
    client.cleanup = cleanup;

    client.keepaliveTimer = setInterval(() => {
      if (client.closed || res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }
      try {
        res.write(': keepalive\n\n');
      } catch {
        cleanup();
      }
    }, SSE_KEEPALIVE_MS);
    if (typeof client.keepaliveTimer.unref === 'function') {
      client.keepaliveTimer.unref();
    }

    res.on('close', cleanup);
    res.on('error', cleanup);
    sseClients.add(client);

    try {
      res.write(formatSseMessage('ready', { ok: true, ts: Date.now() }));
      // Flush any queued unexpired jump commands to this newly connected client
      pruneExpiredJumpCommands();
      while (pendingJumpQueue.length > 0 && !client.closed && !res.destroyed) {
        const preview = peekNextJumpCommand();
        if (!preview) break;
        res.write(formatSseMessage('jump-conversation', { ...preview, ts: Date.now() }));
        ackFrontJumpCommand();
      }
    } catch {
      cleanup();
    }
    return;
  }

  // API: Authenticated Plugin Service Reload / Stop / Cache Invalidation
  if (url.pathname === '/api/plugin/reload') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST', req);
      return;
    }
    try {
      const payload = await readJsonBody(req);
      invalidateSharedUpdate();
      emitSseEvent('update-changed', { mode: payload.mode || 'restart' });

      if (payload.mode === 'invalidate-cache') {
        clearUnlockCaches();
        invalidateSharedUnlock();
        sendJson(res, 200, { success: true, mode: 'invalidate-cache', cacheCleared: true }, req, false);
        return;
      }

      if (payload.mode === 'refresh-mcp') {
        if (IS_ISOLATED_TEST_MODE) {
          sendJson(res, 200, { success: false, mode: 'refresh-mcp', mcpRefreshed: false, isolatedTestMode: true }, req, false);
          return;
        }
        const refreshed = await restartSidecarService({ allowSelfRespawn: false, mode: 'refresh-mcp' });
        if (refreshed) {
          clearPendingMcpRefresh();
        }
        sendJson(res, 200, { success: Boolean(refreshed), mode: 'refresh-mcp', mcpRefreshed: Boolean(refreshed) }, req, false);
        return;
      }

      const mode = payload.mode === 'stop' ? 'stop' : 'restart';
      const skipMcp = Boolean(payload.skipMcp);
      if (ALLOW_SIDECAR_RUNTIME_IO) {
        try { flushDiskTokenIndexSync(); } catch {}
      }
      sendJson(
        res,
        200,
        { success: true, mode, reloading: !IS_ISOLATED_TEST_MODE, isolatedTestMode: IS_ISOLATED_TEST_MODE },
        req,
        false,
        () => {
          if (IS_ISOLATED_TEST_MODE) return;
          setTimeout(() => {
            restartSidecarService({ allowSelfRespawn: mode !== 'stop', mode, skipMcp }).catch(() => {});
          }, 30);
        }
      );
    } catch (err) {
      sendJson(res, err.statusCode || 500, { success: false, error: err.message }, req);
    }
    return;
  }

  // API: Get Global Tokens (Aggregated local metrics)
  if (url.pathname === '/api/global-tokens') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET', req);
      return;
    }
    try {
      const range = url.searchParams.get('range') || 'today';
      const start = url.searchParams.get('start') || '';
      const end = url.searchParams.get('end') || '';
      const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
      if (force) {
        invalidateSharedHeatmap();
      }
      const data = await analyzeGlobalTokensAsync(range, { start, end, force });
      sendJson(res, 200, data, req);
    } catch (err) {
      sendJson(res, 500, { error: err.message }, req);
    }
    return;
  }

  // API: Get 365-day Activity Heatmap (Shared Engine Cache)
  if (url.pathname === '/api/heatmap') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET', req);
      return;
    }
    try {
      const days = Math.max(30, Math.min(365, Number(url.searchParams.get('days')) || 365));
      const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
      const data = await getSharedHeatmap({ days, force });
      sendJson(res, 200, data, req);
    } catch (err) {
      sendJson(res, 500, { error: err.message }, req);
    }
    return;
  }

  // API: Unified Dashboard Bootstrap Snapshot (Shared between Left MCP Dashboard & Right Sidecar)
  if (url.pathname === '/api/dashboard-bootstrap') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET', req);
      return;
    }
    try {
      const wait = url.searchParams.get('wait') === '1' || url.searchParams.get('wait') === 'true';
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('sessionLimit')) || 60));
      const now = Date.now();
      const heatmapStale = !sharedCache.heatmap || (now - sharedCache.heatmapAt >= SHARED_CACHE_TTL.heatmap);
      const tasksStale = !sharedCache.tasks || sharedCache.tasksLimit < limit || (now - sharedCache.tasksAt >= SHARED_CACHE_TTL.tasks);
      const accountsStale = !sharedCache.accounts || (now - sharedCache.accountsAt >= SHARED_CACHE_TTL.accounts);
      const unlockStale = !sharedCache.unlock || (now - sharedCache.unlockAt >= SHARED_CACHE_TTL.unlock);

      if (wait) {
        const tasksToAwait = [];
        if (heatmapStale || tasksStale) tasksToAwait.push(warmSharedSidecarP0());
        if (accountsStale) tasksToAwait.push(getSharedAccountsBundle({ force: false }).catch(() => null));
        if (unlockStale) tasksToAwait.push(getSharedUnlockStatus({ force: false }).catch(() => null));
        if (tasksToAwait.length > 0) {
          await Promise.allSettled(tasksToAwait);
        }
      } else {
        if ((heatmapStale || tasksStale) && !sharedCache.warmingPromise) {
          warmSharedSidecarP0().catch(() => {});
        }
        if (accountsStale && !sharedCache.accountsPromise) {
          getSharedAccountsBundle({ force: false }).catch(() => {});
        }
        if (unlockStale && !sharedCache.unlockPromise) {
          getSharedUnlockStatus({ force: false }).catch(() => {});
        }
      }

      const cachedTasks = sliceTasksPayload(sharedCache.tasks, limit);
      const payload = {
        preset: getSavedPreset(),
        tasks: cachedTasks,
        heatmap: sharedCache.heatmap,
        accounts: sharedCache.accounts,
        unlockStatus: sharedCache.unlock,
        warmedAt: sharedCache.warmedAt,
        warming: Boolean(sharedCache.warmingPromise || sharedCache.p1WarmingPromise)
      };
      sendJson(res, 200, payload, req);
    } catch (err) {
      sendJson(res, 500, { error: err.message }, req);
    }
    return;
  }

  // API: Get Single Conversation Context Metrics
  if (url.pathname === '/api/context') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET', req);
      return;
    }
    try {
      const explicitRaw = url.searchParams.get('conversationId');
      const explicitId = typeof explicitRaw === 'string' ? explicitRaw.trim() : '';
      const envId = typeof process.env.ANTIGRAVITY_CONVERSATION_ID === 'string'
        ? process.env.ANTIGRAVITY_CONVERSATION_ID.trim()
        : '';
      let convId = explicitId || envId;

      if (convId && !/^[a-zA-Z0-9_-]+$/.test(convId)) {
        sendJson(res, 400, { error: 'Invalid conversationId' }, req);
        return;
      }

      const transcriptPath = resolveTranscriptPath(convId);
      if (!transcriptPath) {
        sendJson(res, 404, { error: 'No active conversation transcript found' }, req);
        return;
      }
      if (!convId) {
        convId = extractConvIdFromTranscriptPath(transcriptPath);
      }
      const data = await analyzeTranscript(transcriptPath, { conversationId: convId });

      try {
        const presetInfo = getSavedPreset();
        if (data && data.overview) {
          applyPresetToOverview(data.overview, presetInfo);
        }
      } catch {}

      sendJson(res, 200, data, req);
    } catch (err) {
      sendJson(res, 500, { error: err.message }, req);
    }
    return;
  }

  // API: Check for Updates
  if (url.pathname === '/api/update/check') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET', req);
      return;
    }
    try {
      const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
      const data = await getSharedUpdateCheck({ force });
      sendJson(res, 200, data, req);
    } catch (err) {
      sendJson(res, 500, { error: err.message }, req);
    }
    return;
  }

  // API: One-Click Apply Update
  if (url.pathname === '/api/update/apply') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST', req);
      return;
    }
    try {
      await readJsonBody(req);
      if (IS_ISOLATED_TEST_MODE) {
        sendJson(res, 403, { success: false, error: 'Update apply disabled in isolated test mode' }, req);
        return;
      }
      const result = await applyOneClickUpdate();
      invalidateSharedUpdate();
      emitSseEvent('update-changed', { applied: true, newVersion: result?.newVersion || null });
      sendJson(res, 200, result, req, false);
    } catch (err) {
      sendJson(res, err.statusCode || 500, { success: false, error: err.message }, req);
    }
    return;
  }

  // API: Get Context Unlock Status & Preset
  if (url.pathname === '/api/context/unlock-status') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET', req);
      return;
    }
    try {
      const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
      const data = await getSharedUnlockStatus({ force });
      sendJson(res, 200, data, req);
    } catch (err) {
      sendJson(res, 500, { error: err.message }, req);
    }
    return;
  }

  // API: Apply Context Unlock (hot patch binary & resign)
  if (url.pathname === '/api/context/unlock') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST', req);
      return;
    }
    try {
      const payload = await readJsonBody(req);
      const target = validateUnlockTargetParam(payload.target);
      if (!target) {
        sendJson(res, 400, { success: false, error: `Unknown unlock target: ${String(payload.target ?? '')}` }, req);
        return;
      }
      let presetOverride = payload.preset;
      if (presetOverride !== undefined && presetOverride !== null && String(presetOverride).trim() !== '') {
        const normPreset = String(presetOverride).trim().toLowerCase();
        const mappedPreset = normPreset === 'stock' ? '256k' : normPreset;
        if (!Object.prototype.hasOwnProperty.call(PRESET_LIMITS, mappedPreset)) {
          sendJson(res, 400, { success: false, error: `Invalid preset: ${String(presetOverride)}` }, req);
          return;
        }
        presetOverride = mappedPreset;
      } else {
        presetOverride = undefined;
      }
      const result = await applyUnlock(target, presetOverride);
      invalidateSharedUnlock();
      emitSseEvent('unlock-changed', { target, action: 'unlock' });
      sendJson(res, 200, result, req, false);
    } catch (err) {
      sendJson(res, err.statusCode || err.status || 500, { success: false, error: err.message }, req);
    }
    return;
  }

  // API: Restore Original Binary from Backup
  if (url.pathname === '/api/context/restore') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST', req);
      return;
    }
    try {
      const payload = await readJsonBody(req);
      const target = validateUnlockTargetParam(payload.target);
      if (!target) {
        sendJson(res, 400, { success: false, error: `Unknown restore target: ${String(payload.target ?? '')}` }, req);
        return;
      }
      const result = await restoreOriginal(target);
      invalidateSharedUnlock();
      emitSseEvent('unlock-changed', { target, action: 'restore' });
      sendJson(res, 200, result, req, false);
    } catch (err) {
      sendJson(res, err.statusCode || err.status || 500, { success: false, error: err.message }, req);
    }
    return;
  }

  // API: Get or Set Context Preset (e.g. 900k, 512k, 256k, dynamic)
  if (url.pathname === '/api/context/preset') {
    if (req.method === 'GET') {
      try {
        const data = getSavedPreset();
        sendJson(res, 200, data, req);
      } catch (err) {
        sendJson(res, 500, { error: err.message }, req);
      }
      return;
    }
    if (req.method === 'POST') {
      try {
        const payload = await readJsonBody(req);
        const rawPreset = typeof payload.preset === 'string' ? payload.preset.trim().toLowerCase() : '';
        if (!rawPreset || !Object.prototype.hasOwnProperty.call(PRESET_LIMITS, rawPreset)) {
          sendJson(res, 400, { success: false, error: `Invalid preset: ${String(payload.preset ?? '')}` }, req);
          return;
        }
        const result = ALLOW_SIDECAR_RUNTIME_IO
          ? savePreset(rawPreset)
          : { preset: rawPreset, targetLimit: PRESET_LIMITS[rawPreset], syncedCli: false, isolatedTestMode: true };
        invalidateSharedUnlock();
        emitSseEvent('unlock-changed', { preset: rawPreset, action: 'preset' });
        sendJson(res, 200, result, req, false);
      } catch (err) {
        sendJson(res, err.statusCode || 500, { success: false, error: err.message }, req);
      }
      return;
    }
    sendMethodNotAllowed(res, 'GET, POST', req);
    return;
  }

  // API: List customization targets (cheap: existsSync only, no binary reads)
  if (url.pathname === '/api/customization') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendMethodNotAllowed(res, 'GET, HEAD', req);
      return;
    }
    try {
      resetTargetDiscoveryCache();
      sendCustomizationJson(res, 200, { targets: listTargets(), token: getSettingsToken() }, req);
    } catch (err) {
      sendCustomizationJson(res, 500, { error: err.message || 'Failed to list customization targets' }, req);
    }
    return;
  }

  // API: Inspect / Apply binary customizations (POST-only, CSRF-protected, bounded JSON bodies)
  if (url.pathname === '/api/customization/inspect' || url.pathname === '/api/customization/apply') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST', req);
      return;
    }
    let body;
    try {
      body = await readCustomizationJsonBody(req);
    } catch (err) {
      sendCustomizationJson(res, err instanceof CustomizationError ? err.status : (err.statusCode || 400), { error: err.message }, req);
      return;
    }
    try {
      if (url.pathname === '/api/customization/inspect') {
        resetTargetDiscoveryCache();
        sendCustomizationJson(res, 200, inspectTarget(body.targetId), req);
      } else {
        resetTargetDiscoveryCache();
        const result = await applyCustomization(body);
        const targetIdLower = String(body.targetId || '').toLowerCase();
        const isPrimaryNonCliTarget =
          targetIdLower === 'desktop' ||
          targetIdLower === 'desktop_alt' ||
          (targetIdLower === 'custom' && result?.context?.targetKind !== 'cli');
        if (ALLOW_SIDECAR_RUNTIME_IO && isPrimaryNonCliTarget) {
          try {
            if (body.restoreAll || body.contextMode === 'stock') {
              savePreset('256k', { syncCli: false });
            } else if (body.contextMode === '512k' || body.contextMode === '900k' || body.contextMode === 'dynamic') {
              savePreset(body.contextMode, { syncCli: false });
            }
          } catch {}
        }
        clearUnlockCaches();
        invalidateSharedUnlock();
        emitSseEvent('unlock-changed', { targetId: body.targetId, action: 'customization' });
        sendCustomizationJson(res, 200, result, req);
      }
    } catch (err) {
      if (err instanceof CustomizationError) {
        sendCustomizationJson(res, err.status, { error: err.message }, req);
      } else {
        sendCustomizationJson(res, 500, { error: err.message || 'Internal customization error' }, req);
      }
    }
    return;
  }

  // API: Bundled Live Account Quota & Saved Snapshots (Single call avoiding double LS probe)
  if (url.pathname === '/api/accounts-bundle') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET', req);
      return;
    }
    try {
      const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
      const bundle = await getSharedAccountsBundle({ force });
      sendJson(res, 200, bundle, req);
    } catch (err) {
      sendJson(res, 500, { error: err.message }, req);
    }
    return;
  }

  // API: Get Live Account & Model Quotas
  if (url.pathname === '/api/quota') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET', req);
      return;
    }
    try {
      const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
      const debug = url.searchParams.get('debug') === '1' || url.searchParams.get('debug') === 'true';
      if (debug) {
        const data = await fetchAccountQuota({ forceRefresh: force, debug: true });
        sendJson(res, 200, data, req);
        return;
      }
      const bundle = await getSharedAccountsBundle({ force });
      sendJson(res, 200, bundle.quota, req);
    } catch (err) {
      sendJson(res, 500, { available: false, error: err.message }, req);
    }
    return;
  }

  // API: List Captured Account Snapshots
  if (url.pathname === '/api/accounts') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET', req);
      return;
    }
    try {
      const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
      const bundle = await getSharedAccountsBundle({ force });
      sendJson(res, 200, bundle.accounts, req);
    } catch (err) {
      sendJson(res, 500, { error: err.message }, req);
    }
    return;
  }

  // API: Capture Current Account Snapshot Manually
  if (url.pathname === '/api/accounts/capture') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST', req);
      return;
    }
    try {
      await readJsonBody(req);
      const quota = await fetchAccountQuota({ forceRefresh: true, autoCapture: false });
      if (!quota?.available || !quota?.account?.email) {
        sendJson(res, 200, {
          captured: false,
          error: quota?.error || '未能识别当前登录账号，请确认 Antigravity 已登录并运行中。'
        }, req);
        return;
      }
      const captureStatus = await captureCurrentAccountSnapshotAsync(quota);
      const list = listAccounts({ currentEmail: quota.account.email });
      invalidateSharedAccounts();
      emitSseEvent('quota-changed', { action: 'capture', currentEmail: quota.account.email });
      sendJson(res, 200, { ...captureStatus, ...list }, req);
    } catch (err) {
      sendJson(res, err.statusCode || 500, { captured: false, error: err.message }, req);
    }
    return;
  }

  // API: Switch Active Account Credential Snapshot
  if (url.pathname === '/api/accounts/switch') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST', req);
      return;
    }
    try {
      const payload = await readJsonBody(req);
      let quota = await Promise.race([
        fetchAccountQuota({ forceRefresh: true, autoCapture: false }).catch(() => null),
        new Promise((resolveTimer) => setTimeout(() => resolveTimer(null), 2500))
      ]);
      if (!quota?.available) {
        const cachedQuota = await fetchAccountQuota({ forceRefresh: false, autoCapture: false }).catch(() => null);
        if (cachedQuota?.available) quota = cachedQuota;
        else quota = readLiveQuotaCache() || null;
      }
      const result = await switchAccountAsync(payload.accountId, { currentQuota: quota });
      invalidateSharedAccounts();
      emitSseEvent('quota-changed', { action: 'switch', accountId: payload.accountId });
      sendJson(res, result.success ? 200 : 400, result, req);
    } catch (err) {
      sendJson(res, err.statusCode || 500, { success: false, error: err.message }, req);
    }
    return;
  }

  // API: Update Account Alias
  if (url.pathname === '/api/accounts/alias') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST', req);
      return;
    }
    try {
      const payload = await readJsonBody(req);
      const result = await updateAccountAliasAsync(payload.accountId, payload.alias);
      invalidateSharedAccounts();
      emitSseEvent('quota-changed', { action: 'alias', accountId: payload.accountId });
      sendJson(res, result.success ? 200 : 400, result, req);
    } catch (err) {
      sendJson(res, err.statusCode || 500, { success: false, error: err.message }, req);
    }
    return;
  }

  // API: Delete Stored Account Snapshot
  if (url.pathname === '/api/accounts/delete') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST', req);
      return;
    }
    try {
      const payload = await readJsonBody(req);
      const result = await deleteAccountAsync(payload.accountId);
      invalidateSharedAccounts();
      emitSseEvent('quota-changed', { action: 'delete', accountId: payload.accountId });
      sendJson(res, result.success ? 200 : 400, result, req);
    } catch (err) {
      sendJson(res, err.statusCode || 500, { success: false, error: err.message }, req);
    }
    return;
  }

  // API: One-Click Restart Antigravity Client
  if (url.pathname === '/api/app/restart') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST', req);
      return;
    }
    try {
      await readJsonBody(req);
      if (IS_ISOLATED_TEST_MODE) {
        sendJson(res, 200, { success: false, isolatedTestMode: true, error: 'Restart disabled in isolated test mode' }, req);
        return;
      }
      const result = restartAntigravityApp();
      sendJson(res, result.success ? 200 : 400, result, req);
    } catch (err) {
      sendJson(res, err.statusCode || 500, { success: false, error: err.message }, req);
    }
    return;
  }

  // API: Multi-Task Monitor (Running & Completed Unread)
  if (url.pathname === '/api/tasks') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET', req);
      return;
    }
    try {
      const sessionLimit = Math.max(1, Math.min(200, Number(url.searchParams.get('sessionLimit')) || 30));
      const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
      const data = await getSharedTasks({ sessionLimit, force });
      sendJson(res, 200, data, req);
    } catch (err) {
      sendJson(res, 500, { error: err.message }, req);
    }
    return;
  }

  // API: Mark Unread Task(s) Read
  if (url.pathname === '/api/tasks/read') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST', req);
      return;
    }
    try {
      const payload = await readJsonBody(req);
      const result = payload.all
        ? markAllTasksRead(Array.isArray(payload.items) ? payload.items : [])
        : markTaskRead(payload.conversationId, payload.updateTimeMs);
      invalidateSharedTasks();
      emitSseEvent('tasks-changed', { action: 'read' });
      sendJson(res, result.success ? 200 : 400, result, req);
    } catch (err) {
      sendJson(res, err.statusCode || 500, { success: false, error: err.message }, req);
    }
    return;
  }

  // API: Long-Poll for UI Commands (Fallback when SSE is unavailable)
  if (url.pathname === '/api/ui-commands/poll') {
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET', req);
      return;
    }
    const rawWaitMs = url.searchParams.get('waitMs');
    const parsedWaitMs = rawWaitMs === null || rawWaitMs === '' ? 22000 : Number(rawWaitMs);
    const waitMs = Number.isFinite(parsedWaitMs)
      ? Math.max(0, Math.min(25000, Math.trunc(parsedWaitMs)))
      : 22000;

    const immediateCommand = peekNextJumpCommand();
    if (immediateCommand || waitMs <= 0) {
      try {
        sendJson(res, 200, { command: immediateCommand || null }, req, true);
        if (immediateCommand && !res.destroyed) {
          ackFrontJumpCommand();
        }
      } catch {}
      return;
    }

    if (waitingUiPollers.size >= MAX_UI_POLLERS) {
      const oldest = waitingUiPollers.values().next().value;
      oldest?.deliver?.(null);
    }

    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      waitingUiPollers.delete(waiter);
      req.off('close', onReqClose);
      res.off('close', onResClose);
    };

    const onResClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
    };

    const onReqClose = () => {
      if (settled) return;
      if (res.destroyed || !req.complete) {
        settled = true;
        cleanup();
      }
    };

    const waiter = {
      deliver(command) {
        if (settled || res.writableEnded || res.destroyed) {
          if (!settled) {
            settled = true;
            cleanup();
          }
          return false;
        }
        settled = true;
        cleanup();
        try {
          sendJson(res, 200, { command }, req, true);
          return !res.destroyed;
        } catch {
          return false;
        }
      }
    };

    timer = setTimeout(() => {
      waiter.deliver(null);
    }, waitMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    req.on('close', onReqClose);
    res.on('close', onResClose);
    waitingUiPollers.add(waiter);
    return;
  }

  // API: Relay Conversation Switch Command to Active Sidecar UI (SSE first, active long-poll fallback)
  if (url.pathname === '/api/ui-commands/jump-conversation') {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST', req);
      return;
    }
    try {
      const payload = await readJsonBody(req);
      const conversationId = String(payload.conversationId || '').trim();
      if (!conversationId || !/^[a-zA-Z0-9_-]+$/.test(conversationId)) {
        sendJson(res, 400, { success: false, error: '非法的会话 ID' }, req);
        return;
      }

      if (sseClients.size > 0) {
        const activeClients = emitSseEvent('jump-conversation', {
          type: 'jump-conversation',
          conversationId,
          ts: Date.now()
        });
        if (activeClients > 0) {
          sendJson(res, 200, {
            success: true,
            jumped: true,
            delivered: true,
            activeClients,
            transport: 'sse'
          }, req, false);
          return;
        }
      }

      if (waitingUiPollers.size > 0) {
        const delivered = await new Promise((resolveDelivery) => {
          let settled = false;
          let entryRef = null;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            if (entryRef && entryRef.onDelivered === done) {
              entryRef.onDelivered = null;
            }
            resolveDelivery(false);
          }, 1800);
          if (typeof timer.unref === 'function') timer.unref();
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolveDelivery(true);
          };
          entryRef = enqueueJumpCommand(conversationId, done);
          dispatchPendingJumpQueue();
        });
        if (delivered) {
          sendJson(res, 200, {
            success: true,
            jumped: true,
            delivered: true,
            activeClients: 1,
            transport: 'long-poll'
          }, req, false);
          return;
        }
      } else {
        enqueueJumpCommand(conversationId, null);
      }

      sendJson(res, 200, {
        success: true,
        jumped: false,
        delivered: false,
        queued: true,
        activeClients: 0,
        reason: 'no_sidecar_client'
      }, req, false);
    } catch (err) {
      sendJson(res, err.statusCode || 500, { success: false, error: err.message }, req);
    }
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    sendJson(res, 404, { error: 'Unknown API endpoint' }, req);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...getCorsHeaders(req) });
  res.end('Not Found');
});

serverRef = server;
server.keepAliveTimeout = 5000;
server.headersTimeout = 10000;

let warmRefreshInterval = null;
let ssePollInterval = null;

server.listen(PORT, HOST, () => {
  const actualPort = getActualPort();
  if (ALLOW_SIDECAR_RUNTIME_IO) {
    try {
      writeSidecarRuntime({ port: actualPort, host: HOST, token: EFFECTIVE_TOKEN });
    } catch (err) {
      console.warn('[agy-context] Failed to write sidecar runtime descriptor:', err.message);
    }
  }
  console.log(`[agy-context] Background Sidecar daemon listening on http://${HOST}:${actualPort}`);
  if (IS_ISOLATED_TEST_MODE) {
    return;
  }
  getGoogleFontsCssForHtml();
  const warmupTimer = setTimeout(() => {
    warmSharedSidecarP0().catch(() => {});
  }, 250);
  if (typeof warmupTimer.unref === 'function') {
    warmupTimer.unref();
  }
  const p1WarmupTimer = setTimeout(() => {
    warmSharedSidecarP1().catch(() => {});
  }, 1200);
  if (typeof p1WarmupTimer.unref === 'function') {
    p1WarmupTimer.unref();
  }
  if (hasPendingMcpRefresh()) {
    const pendingMcpTimer = setTimeout(async () => {
      try {
        if (!hasPendingMcpRefresh()) return;
        const refreshed = await restartSidecarService({ allowSelfRespawn: false, mode: 'refresh-mcp' });
        if (refreshed) {
          clearPendingMcpRefresh();
        }
      } catch {}
    }, 600);
    if (typeof pendingMcpTimer.unref === 'function') {
      pendingMcpTimer.unref();
    }
  }

  // Periodic background refresh ONLY when a UI client had real recent activity (zero idle wakeups)
  warmRefreshInterval = setInterval(() => {
    const isRecentlyActive =
      lastClientActivityAt > 0 && Date.now() - lastClientActivityAt < 3 * 60 * 1000;
    if (!isRecentlyActive) return;
    warmSharedSidecarP0()
      .then(() => Promise.allSettled([
        getSharedAccountsBundle({ force: false }).catch(() => null),
        getSharedUnlockStatus({ force: false }).catch(() => null)
      ]))
      .catch(() => {});
  }, 180000);
  if (typeof warmRefreshInterval.unref === 'function') {
    warmRefreshInterval.unref();
  }

  // Lightweight delta poll for SSE subscribers when connected
  ssePollInterval = setInterval(() => {
    if (sseClients.size === 0) return;
    getSharedTasks({ sessionLimit: 30, force: false }).catch(() => {});
    getSharedAccountsBundle({ force: false }).catch(() => {});
  }, 15000);
  if (typeof ssePollInterval.unref === 'function') {
    ssePollInterval.unref();
  }
});

const cleanupSidecarRuntime = () => {
  if (warmRefreshInterval) {
    clearInterval(warmRefreshInterval);
    warmRefreshInterval = null;
  }
  if (ssePollInterval) {
    clearInterval(ssePollInterval);
    ssePollInterval = null;
  }
  for (const client of Array.from(sseClients)) {
    client?.cleanup?.();
  }
  if (!ALLOW_SIDECAR_RUNTIME_IO) return;
  try { flushDiskTokenIndexSync(); } catch {}
  removeSidecarRuntime();
};

process.on('exit', cleanupSidecarRuntime);
process.on('SIGINT', () => {
  cleanupSidecarRuntime();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanupSidecarRuntime();
  process.exit(0);
});
