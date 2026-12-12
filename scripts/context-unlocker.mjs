/**
 * @fileoverview Pure-Node Context Window Unlocker & Preset Manager (agy-context)
 * Adapts ./customization-service.mjs (zero Python / zero agy-patch.py) to provide
 * inspect, apply, backup-safe restore, and preset management for Sidecar & MCP Dashboard.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {
  listTargets,
  inspectTarget,
  applyCustomization,
  getConfigPaths,
  getBackupDir,
  resetTargetDiscoveryCache,
  syncContextWindowConfigs,
  isContextWindowConfigSynced
} from './customization-service.mjs';

const stripBom = (text) => (typeof text === 'string' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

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

function getBackupFileState(target) {
  try {
    const backupDir = getBackupDir();
    const metaPath = path.join(backupDir, 'metadata.json');
    if (!fs.existsSync(metaPath)) return 'nometa';
    const mst = fs.statSync(metaPath);
    const meta = JSON.parse(stripBom(fs.readFileSync(metaPath, 'utf8')));
    const normPath = process.platform === 'win32'
      ? path.resolve(target.path).toLowerCase()
      : path.resolve(target.path);
    const keyHash = crypto.createHash('sha256').update(normPath).digest('hex').slice(0, 16);
    const key = `${target.id}--${keyHash}`;
    let entry = meta?.targets?.[key];
    if (!entry && process.platform === 'win32' && meta?.targets) {
      for (const [k, v] of Object.entries(meta.targets)) {
        if (k.startsWith(`${target.id}--`) && v?.path && path.resolve(v.path).toLowerCase() === normPath) {
          entry = v;
          break;
        }
      }
    }
    const backupFile = entry?.backupFile || '';
    let binState = 'none';
    if (backupFile) {
      const binPath = path.join(backupDir, backupFile);
      if (fs.existsSync(binPath)) {
        const bst = fs.statSync(binPath);
        binState = `${bst.mtimeMs}:${bst.size}`;
      } else {
        binState = 'missing';
      }
    }
    return `${mst.mtimeMs}:${mst.size}:${backupFile}:${binState}`;
  } catch {
    return 'err';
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

function isDesktopTargetId(id) {
  return id === 'desktop' || id === 'desktop_alt';
}

function isCliTargetId(id) {
  return id === 'cli' || id.startsWith('cli_');
}

function selectPrimaryTargets() {
  const allTargets = listTargets();
  if (process.env.AGY_CONTEXT_BINARY) {
    const customTarget = allTargets.find((t) => t.id === 'custom') || null;
    return {
      desktop: null,
      cli: null,
      targets: customTarget ? [customTarget] : []
    };
  }
  const existing = allTargets.filter((t) => t.exists);
  const desktop = existing.find((t) => isDesktopTargetId(t.id)) || null;
  const cli = existing.find((t) => isCliTargetId(t.id)) || null;
  return { desktop, cli, targets: existing };
}

function resolveRequestedTargets(target = 'all') {
  const { targets } = selectPrimaryTargets();
  const normalized = String(target || 'all').trim().toLowerCase();
  if (normalized === 'all') {
    return targets.filter((t) => t.exists);
  }
  if (normalized === 'desktop') {
    return targets.filter((t) => t.exists && isDesktopTargetId(t.id));
  }
  if (normalized === 'cli') {
    return targets.filter((t) => t.exists && isCliTargetId(t.id));
  }
  return targets.filter((t) => t.exists && t.id.toLowerCase() === normalized);
}

function inspectSingleTarget(target, presetKey) {
  if (!target || !target.path || !fs.existsSync(target.path)) {
    return {
      path: target?.path || null,
      targetId: target?.id || null,
      label: target?.label || target?.id || null,
      exists: false,
      isUnlocked: false,
      isOfficialUnpatched: false,
      mode: 'missing',
      supported: false,
      format: null,
      arch: null,
      targetKind: null,
      error: null,
      details: 'Binary not found',
      hasBackup: false,
      staleBackup: false,
      canAutoRebaseline: false,
      appVersion: null
    };
  }

  const st = fs.statSync(target.path);
  const backupState = getBackupFileState(target);
  const cacheKey = `${target.id}|${process.platform === 'win32' ? target.path.toLowerCase() : target.path}`;
  const sig = `${st.mtimeMs}:${st.size}:${presetKey}:${backupState}`;
  const cached = inspectCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cached.value;
  }

  const isDesktop = isDesktopTargetId(target.id);
  try {
    const info = inspectTarget(target.id);
    const mode = info.context?.mode || 'unknown';
    const supported = Boolean(info.context?.supported);

    const value = {
      path: target.path,
      targetId: target.id,
      label: target.label || target.id,
      exists: true,
      isUnlocked: Boolean(supported && mode && mode !== 'stock' && mode !== 'unknown'),
      isOfficialUnpatched: Boolean(mode === 'stock'),
      mode,
      supported,
      format: info.format || null,
      arch: info.arch || null,
      targetKind: info.context?.targetKind || null,
      error: null,
      details: formatGatesDetails(info),
      hasBackup: Boolean(info.backupAvailable),
      staleBackup: Boolean(info.staleBackup),
      canAutoRebaseline: Boolean(info.canAutoRebaseline),
      appVersion: detectShortAppVersion(target.path, isDesktop)
    };
    inspectCache.set(cacheKey, { sig, value });
    return value;
  } catch (err) {
    const errorMsg = err?.message || String(err);
    const value = {
      path: target.path,
      targetId: target.id,
      label: target.label || target.id,
      exists: true,
      isUnlocked: false,
      isOfficialUnpatched: false,
      mode: 'error',
      supported: false,
      format: null,
      arch: null,
      targetKind: null,
      error: errorMsg,
      details: `[Target] ${target.id}\n[Error] ${errorMsg}`,
      hasBackup: false,
      staleBackup: false,
      canAutoRebaseline: false,
      appVersion: detectShortAppVersion(target.path, isDesktop)
    };
    inspectCache.set(cacheKey, { sig, value });
    return value;
  }
}

export function getSavedPreset() {
  try {
    const settingsFile = getSettingsFilePath();
    if (fs.existsSync(settingsFile)) {
      const data = JSON.parse(stripBom(fs.readFileSync(settingsFile, 'utf8')));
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
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); } catch {}
  }
  const tmpFile = `${settingsFile}.tmp.${process.pid}.${Date.now()}`;
  const payload = JSON.stringify({
    preset: validKey,
    updatedAt: new Date().toISOString()
  }, null, 2) + '\n';
  try {
    fs.writeFileSync(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpFile, settingsFile);
  } catch (err) {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch {}
    throw err;
  }

  let syncedCli = false;
  const canSyncConfig =
    syncCli &&
    (!process.env.AGY_CONTEXT_PLUGIN_DATA_DIR || process.env.AGY_CONTEXT_CONFIG_DIR) &&
    (!process.env.AGY_CONTEXT_TEST_MODE || process.env.AGY_CONTEXT_CONFIG_DIR);
  if (canSyncConfig) {
    try {
      const contextMode = PRESET_TO_CONTEXT_MODE[validKey] || '512k';
      const syncResult = syncContextWindowConfigs(contextMode);
      syncedCli = Boolean(syncResult?.synced);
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
  const { desktop: desktopTarget, cli: cliTarget, targets: discovered } = selectPrimaryTargets();
  const targets = discovered.map((t) => inspectSingleTarget(t, preset.preset));
  const byId = new Map(targets.map((item) => [item.targetId, item]));
  const desktop = desktopTarget ? (byId.get(desktopTarget.id) || null) : null;
  const cli = cliTarget ? (byId.get(cliTarget.id) || null) : null;

  return {
    desktop,
    cli,
    targets,
    activePreset: preset.preset,
    targetLimit: preset.targetLimit
  };
}

export async function applyUnlock(target = 'all', presetOverride) {
  let effectivePreset;
  let hasOverride = false;
  if (presetOverride !== undefined && presetOverride !== null && String(presetOverride).trim() !== '') {
    const norm = String(presetOverride).trim().toLowerCase();
    const mapped = norm === 'stock' ? '256k' : norm;
    if (!Object.prototype.hasOwnProperty.call(PRESET_LIMITS, mapped)) {
      return {
        success: false,
        message: `无效上下文预设档位: ${presetOverride}`,
        output: '',
        results: []
      };
    }
    effectivePreset = mapped;
    hasOverride = true;
  } else {
    effectivePreset = getSavedPreset().preset;
  }

  const contextMode = PRESET_TO_CONTEXT_MODE[effectivePreset] || '512k';
  const targets = resolveRequestedTargets(target).filter((t) => t.exists);

  if (targets.length === 0) {
    return {
      success: false,
      message: '未找到可解锁的 Antigravity 目标程序',
      output: '',
      results: []
    };
  }

  const shouldCheckConfigSync =
    (!process.env.AGY_CONTEXT_PLUGIN_DATA_DIR || process.env.AGY_CONTEXT_CONFIG_DIR) &&
    (!process.env.AGY_CONTEXT_TEST_MODE || process.env.AGY_CONTEXT_CONFIG_DIR);

  const results = [];
  const messages = [];
  const outputs = [];
  const errors = [];

  for (const t of targets) {
    try {
      const info = inspectTarget(t.id);
      const configSynced = shouldCheckConfigSync ? isContextWindowConfigSynced(contextMode) : true;
      const hasRequiredBackup = contextMode === 'stock' ? true : Boolean(info.backupAvailable);
      if (info.context?.mode === contextMode && !info.staleBackup && hasRequiredBackup && configSynced) {
        const note = `[${t.id}] 已处于 ${contextMode.toUpperCase()} 模式，无需重复写入`;
        results.push({ targetId: t.id, path: t.path, unchanged: true, mode: contextMode });
        messages.push(note);
        outputs.push(`${note}\n${formatGatesDetails(info)}`);
        continue;
      }

      if (info.context?.mode === 'stock' && contextMode === 'stock' && !info.backupAvailable && !configSynced) {
        syncContextWindowConfigs('stock');
        const note = `[${t.id}] 已同步恢复官方配置 (256K/默认)`;
        results.push({ targetId: t.id, path: t.path, applied: true, mode: 'stock' });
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
  const ok = anySucceeded && errors.length === 0;
  if (hasOverride && ok) {
    savePreset(effectivePreset, { syncCli: false });
  }
  return {
    success: ok,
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
    const normalizedTarget = String(target || 'all').trim().toLowerCase();
    const isAll = normalizedTarget === 'all';
    let anyOtherUnlocked = false;
    if (!isAll) {
      const currentPreset = getSavedPreset().preset;
      const { targets: allRemaining } = selectPrimaryTargets();
      for (const rem of allRemaining) {
        if (!rem.exists) continue;
        const summary = inspectSingleTarget(rem, currentPreset);
        if (summary.isUnlocked) {
          anyOtherUnlocked = true;
          break;
        }
      }
    }
    if (isAll || !anyOtherUnlocked) {
      savePreset('256k', { syncCli: false });
    }
  }

  return {
    success: ok,
    message: [...messages, ...errors].join('；'),
    output: outputs.join('\n\n'),
    results
  };
}
