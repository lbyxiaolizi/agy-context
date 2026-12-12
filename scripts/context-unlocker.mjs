/**
 * @fileoverview Pure-Node Context Window Unlocker & Preset Manager (agy-context)
 * Adapts ./customization-service.mjs (zero Python / zero agy-patch.py) to provide
 * inspect, apply, backup-safe restore, and preset management for Sidecar & MCP Dashboard.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  listTargets,
  inspectTarget,
  applyCustomization,
  getConfigPaths,
  getBackupDir,
  resetTargetDiscoveryCache
} from './customization-service.mjs';

export const PRESET_LIMITS = {
  dynamic: null,
  '900k': 900000,
  '512k': 512000,
  '256k': 256000
};

const PRESET_TO_CONTEXT_MODE = {
  '256k': 'stock',
  '512k': '512k',
  '900k': '900k',
  dynamic: 'dynamic'
};

const PRESET_TO_CONFIG_VALUE = {
  '900k': '900K',
  '512k': '512K',
  '256k': '256K',
  dynamic: ''
};

const inspectCache = new Map();

function getPluginDataDir() {
  if (process.env.AGY_CONTEXT_PLUGIN_DATA_DIR) {
    return path.resolve(process.env.AGY_CONTEXT_PLUGIN_DATA_DIR);
  }
  const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(appDataDir, 'plugin_data', 'agy-context');
}

function getSettingsFilePath() {
  return path.join(getPluginDataDir(), 'context-settings.json');
}

function getBackupMetadataMtime() {
  try {
    return fs.statSync(path.join(getBackupDir(), 'metadata.json')).mtimeMs;
  } catch {
    return 0;
  }
}

export function clearUnlockCaches() {
  inspectCache.clear();
  resetTargetDiscoveryCache();
}

function detectShortAppVersion(binaryPath, isDesktop) {
  if (!binaryPath || !isDesktop) return null;
  try {
    // macOS bundle: .../Contents/Resources/bin/language_server
    const infoPlist = path.resolve(binaryPath, '..', '..', '..', 'Info.plist');
    if (fs.existsSync(infoPlist)) {
      const xml = fs.readFileSync(infoPlist, 'utf8');
      const m = xml.match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/);
      if (m && m[1]) return m[1].trim();
    }
    // Electron resources/app/package.json
    const pkgPath = path.resolve(binaryPath, '..', '..', 'app', 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
        return pkg.version.trim();
      }
    }
  } catch {}
  return null;
}

function formatGatesDetails(info) {
  const ctx = info.context || {};
  const lines = [
    `[Target] ${info.targetId} (${info.format || 'unknown'}/${info.arch || 'unknown'}, kind=${ctx.targetKind || 'unknown'})`,
    `[Mode] ${ctx.mode || 'unknown'} | supported=${Boolean(ctx.supported)} | backup=${Boolean(info.backupAvailable)}`
  ];
  if (ctx.reason) {
    lines.push(`[Reason] ${ctx.reason}`);
  }
  if (Array.isArray(ctx.gates) && ctx.gates.length > 0) {
    for (const g of ctx.gates) {
      lines.push(`[Gate] ${g.id}: mode=${g.mode || 'unknown'} @ 0x${Number(g.offset || 0).toString(16)}`);
    }
  }
  if (info.warning) {
    lines.push(`[Warning] ${info.warning}`);
  }
  return lines.join('\n');
}

function selectPrimaryTargets() {
  const allTargets = listTargets();
  if (process.env.AGY_CONTEXT_BINARY) {
    const customTarget = allTargets.find((t) => t.id === 'custom') || null;
    return {
      desktop: customTarget,
      cli: null
    };
  }
  const desktop = allTargets.find((t) => t.exists && !t.id.startsWith('cli')) || null;
  const cli = allTargets.find((t) => t.exists && t.id.startsWith('cli')) || null;
  return { desktop, cli };
}

function resolveRequestedTargets(target = 'all') {
  const { desktop, cli } = selectPrimaryTargets();
  const normalized = String(target || 'all').toLowerCase();
  if (normalized === 'desktop') {
    return desktop ? [{ kind: 'desktop', ...desktop }] : [];
  }
  if (normalized === 'cli') {
    return cli ? [{ kind: 'cli', ...cli }] : [];
  }
  const list = [];
  if (desktop) list.push({ kind: 'desktop', ...desktop });
  if (cli) list.push({ kind: 'cli', ...cli });
  return list;
}

function inspectSingleTarget(target, presetKey) {
  if (!target || !target.path || !fs.existsSync(target.path)) {
    return {
      path: target?.path || null,
      targetId: target?.id || null,
      exists: false,
      isUnlocked: false,
      isOfficialUnpatched: false,
      mode: 'missing',
      supported: false,
      details: 'Binary not found',
      hasBackup: false,
      staleBackup: false,
      canAutoRebaseline: false,
      appVersion: null
    };
  }

  const st = fs.statSync(target.path);
  const metaMtime = getBackupMetadataMtime();
  const cacheKey = `${target.id}|${target.path}`;
  const sig = `${st.mtimeMs}:${st.size}:${presetKey}:${metaMtime}`;
  const cached = inspectCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cached.value;
  }

  const info = inspectTarget(target.id);
  const mode = info.context?.mode || 'unknown';
  const supported = Boolean(info.context?.supported);
  const isDesktop = !target.id.startsWith('cli');

  const value = {
    path: target.path,
    targetId: target.id,
    exists: true,
    isUnlocked: Boolean(supported && mode && mode !== 'stock' && mode !== 'unknown'),
    isOfficialUnpatched: Boolean(mode === 'stock'),
    mode,
    supported,
    details: formatGatesDetails(info),
    hasBackup: Boolean(info.backupAvailable),
    staleBackup: Boolean(info.staleBackup),
    canAutoRebaseline: Boolean(info.canAutoRebaseline),
    appVersion: detectShortAppVersion(target.path, isDesktop)
  };
  inspectCache.set(cacheKey, { sig, value });
  return value;
}

export function getSavedPreset() {
  try {
    const settingsFile = getSettingsFilePath();
    if (fs.existsSync(settingsFile)) {
      const data = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      const rawPreset = data?.preset;
      const preset = Object.prototype.hasOwnProperty.call(PRESET_LIMITS, rawPreset) ? rawPreset : '512k';
      return {
        preset,
        targetLimit: PRESET_LIMITS[preset]
      };
    }
  } catch {}
  return {
    preset: '512k',
    targetLimit: PRESET_LIMITS['512k']
  };
}

export function savePreset(preset, { syncCli = true } = {}) {
  const validKey = Object.prototype.hasOwnProperty.call(PRESET_LIMITS, preset) ? preset : '512k';
  const settingsFile = getSettingsFilePath();
  const dir = path.dirname(settingsFile);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpFile = `${settingsFile}.tmp.${process.pid}.${Date.now()}`;
  const payload = JSON.stringify({
    preset: validKey,
    updatedAt: new Date().toISOString()
  }, null, 2) + '\n';
  try {
    fs.writeFileSync(tmpFile, payload, 'utf8');
    fs.renameSync(tmpFile, settingsFile);
  } catch (err) {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
    throw err;
  }

  let syncedCli = false;
  if (syncCli && (!process.env.AGY_CONTEXT_PLUGIN_DATA_DIR || process.env.AGY_CONTEXT_CONFIG_DIR)) {
    try {
      const { main, cliSettings } = getConfigPaths();
      const targetConfigPath = cliSettings || main;
      if (targetConfigPath && fs.existsSync(targetConfigPath)) {
        const current = JSON.parse(fs.readFileSync(targetConfigPath, 'utf8'));
        if (current && typeof current === 'object' && !Array.isArray(current)) {
          current.contextWindow = PRESET_TO_CONFIG_VALUE[validKey];
          const cfgTmp = `${targetConfigPath}.tmp.${process.pid}.${Date.now()}`;
          try {
            fs.writeFileSync(cfgTmp, JSON.stringify(current, null, 2) + '\n', 'utf8');
            fs.renameSync(cfgTmp, targetConfigPath);
            syncedCli = true;
          } catch {
            try { if (fs.existsSync(cfgTmp)) fs.unlinkSync(cfgTmp); } catch {}
          }
        }
      }
    } catch {}
  }

  return {
    preset: validKey,
    targetLimit: PRESET_LIMITS[validKey],
    syncedCli
  };
}

export async function getOverallUnlockStatus({ forceRefresh = false } = {}) {
  if (forceRefresh) {
    clearUnlockCaches();
  }
  const preset = getSavedPreset();
  const { desktop: desktopTarget, cli: cliTarget } = selectPrimaryTargets();
  const desktop = desktopTarget ? inspectSingleTarget(desktopTarget, preset.preset) : null;
  const cli = cliTarget ? inspectSingleTarget(cliTarget, preset.preset) : null;

  return {
    desktop,
    cli,
    activePreset: preset.preset,
    targetLimit: preset.targetLimit
  };
}

export async function applyUnlock(target = 'all') {
  const { preset } = getSavedPreset();
  const contextMode = PRESET_TO_CONTEXT_MODE[preset] || '512k';
  const targets = resolveRequestedTargets(target).filter((t) => t.exists);

  if (targets.length === 0) {
    return {
      success: false,
      message: '未找到可解锁的 Antigravity 目标程序',
      output: '',
      results: []
    };
  }

  const results = [];
  const messages = [];
  const outputs = [];
  const errors = [];

  for (const t of targets) {
    try {
      const info = inspectTarget(t.id);
      if (info.context?.mode === contextMode && !info.staleBackup) {
        const note = `[${t.id}] 已处于 ${contextMode.toUpperCase()} 模式，无需重复写入`;
        results.push({ targetId: t.id, path: t.path, unchanged: true, mode: contextMode });
        messages.push(note);
        outputs.push(`${note}\n${formatGatesDetails(info)}`);
        continue;
      }

      const applied = await applyCustomization({
        targetId: t.id,
        expectedHash: info.hash,
        contextMode
      });
      const note = `[${t.id}] 已应用 ${contextMode.toUpperCase()} (重启 Antigravity 后生效)`;
      results.push({ targetId: t.id, path: t.path, applied: true, mode: applied.context?.mode || contextMode });
      messages.push(note);
      outputs.push(`${note}\n${applied.message || ''}`.trim());
    } catch (err) {
      const errMsg = `[${t.id}] 失败: ${err.message}`;
      results.push({ targetId: t.id, path: t.path, error: err.message });
      errors.push(errMsg);
      outputs.push(errMsg);
    }
  }

  clearUnlockCaches();
  const anySucceeded = results.some((r) => r.applied || r.unchanged);
  return {
    success: anySucceeded && errors.length === 0,
    message: [...messages, ...errors].join('；'),
    output: outputs.join('\n\n'),
    results
  };
}

export async function restoreOriginal(target = 'all') {
  const targets = resolveRequestedTargets(target).filter((t) => t.exists);
  if (targets.length === 0) {
    return {
      success: false,
      message: '未找到可还原的 Antigravity 目标程序',
      output: '',
      results: []
    };
  }

  const results = [];
  const messages = [];
  const outputs = [];
  const errors = [];
  let anyRestored = false;
  let anyAlreadyStock = false;

  for (const t of targets) {
    try {
      const info = inspectTarget(t.id);
      if (info.backupAvailable) {
        const applied = await applyCustomization({
          targetId: t.id,
          expectedHash: info.hash,
          restoreAll: true
        });
        anyRestored = true;
        const note = `[${t.id}] 已恢复官方原始二进制文件 (需重启生效)`;
        results.push({ targetId: t.id, path: t.path, restored: true });
        messages.push(note);
        outputs.push(`${note}\n${applied.message || ''}`.trim());
      } else if (info.context?.mode === 'stock') {
        anyAlreadyStock = true;
        const note = `[${t.id}] 当前已是官方原版状态`;
        results.push({ targetId: t.id, path: t.path, alreadyStock: true });
        messages.push(note);
        outputs.push(note);
      } else {
        const reason = info.warning || '缺少与当前版本匹配的原始备份，已阻止还原';
        const errMsg = `[${t.id}] ${reason}`;
        results.push({ targetId: t.id, path: t.path, error: reason });
        errors.push(errMsg);
        outputs.push(errMsg);
      }
    } catch (err) {
      const errMsg = `[${t.id}] 还原异常: ${err.message}`;
      results.push({ targetId: t.id, path: t.path, error: err.message });
      errors.push(errMsg);
      outputs.push(errMsg);
    }
  }

  clearUnlockCaches();
  const ok = (anyRestored || anyAlreadyStock) && errors.length === 0;
  if (ok) {
    savePreset('256k', { syncCli: false });
  }

  return {
    success: ok,
    message: [...messages, ...errors].join('；'),
    output: outputs.join('\n\n'),
    results
  };
}
