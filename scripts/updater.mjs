/**
 * @fileoverview Auto-Update Engine for Antigravity Context Inspector (agy-context)
 * Supports zero-dependency checking, downloading, extracting, atomic updating, and hot restart.
 * @author q1u
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import https from 'node:https';
import http from 'node:http';
import cp from 'node:child_process';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { getLanguageServerAuth } from './context-analyzer.mjs';
import * as sidecarBridge from './sidecar-bridge.mjs';

const stripBom = (text) => (typeof text === 'string' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

function markPendingMcpRefreshSafe() {
  try {
    if (typeof sidecarBridge.markPendingMcpRefresh === 'function') {
      return sidecarBridge.markPendingMcpRefresh();
    }
  } catch {}
  return null;
}

function clearPendingMcpRefreshSafe() {
  try {
    if (typeof sidecarBridge.clearPendingMcpRefresh === 'function') {
      return sidecarBridge.clearPendingMcpRefresh();
    }
  } catch {}
  return false;
}

function getPendingMcpRefreshPathSafe() {
  try {
    if (typeof sidecarBridge.getPendingMcpRefreshPath === 'function') {
      return sidecarBridge.getPendingMcpRefreshPath();
    }
  } catch {}
  return '';
}

function readSidecarRuntimeSafe() {
  try {
    if (typeof sidecarBridge.readSidecarRuntime === 'function') {
      return sidecarBridge.readSidecarRuntime();
    }
  } catch {}
  return null;
}

async function callSidecarBridge(apiPath, opts = {}) {
  if (typeof sidecarBridge.callSidecarApiDetailed === 'function') {
    return sidecarBridge.callSidecarApiDetailed(apiPath, opts);
  }
  if (typeof sidecarBridge.callSidecarApi === 'function') {
    const data = await sidecarBridge.callSidecarApi(apiPath, opts);
    return {
      ok: data !== null,
      status: data !== null ? 200 : 0,
      data,
      error: data !== null ? null : 'Sidecar unavailable',
      networkError: data === null
    };
  }
  return { ok: false, status: 0, data: null, error: 'Sidecar bridge missing', networkError: true };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = path.resolve(__dirname, '..');
export const GITHUB_REPO = 'lbyxiaolizi/agy-context';

/**
 * Compares two Semver version strings (e.g. "1.1.0" vs "1.0.0")
 * @param {string} v1
 * @param {string} v2
 * @returns {number} 1 if v1 > v2, -1 if v1 < v2, 0 if equal
 */
export function compareSemver(v1, v2) {
  const parse = (v) => {
    const clean = String(v || '').trim().replace(/^v/i, '').split('+')[0];
    const dashIdx = clean.indexOf('-');
    const coreStr = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
    const preStr = dashIdx >= 0 ? clean.slice(dashIdx + 1) : '';
    const core = coreStr.split('.').map((n) => {
      const parsed = parseInt(n, 10);
      return Number.isFinite(parsed) ? parsed : 0;
    });
    const pre = preStr ? preStr.split('.').filter(Boolean) : [];
    return { core, pre };
  };

  const p1 = parse(v1);
  const p2 = parse(v2);
  for (let i = 0; i < 3; i++) {
    const a = p1.core[i] || 0;
    const b = p2.core[i] || 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }

  if (p1.pre.length === 0 && p2.pre.length === 0) return 0;
  if (p1.pre.length === 0) return 1;
  if (p2.pre.length === 0) return -1;

  const len = Math.max(p1.pre.length, p2.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= p1.pre.length) return -1;
    if (i >= p2.pre.length) return 1;
    const a = p1.pre[i];
    const b = p2.pre[i];
    if (a === b) continue;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) {
      const na = parseInt(a, 10);
      const nb = parseInt(b, 10);
      return na > nb ? 1 : -1;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

/**
 * Reads local version from plugin.json
 * @returns {string}
 */
export function getLocalVersion() {
  try {
    const pPath = path.join(PLUGIN_ROOT, 'plugin.json');
    if (fs.existsSync(pPath)) {
      const data = JSON.parse(stripBom(fs.readFileSync(pPath, 'utf8')));
      return data.version || '1.0.0';
    }
  } catch (e) {}
  return '1.0.0';
}

/**
 * Performs HTTPS GET request with automatic redirect following
 * @param {string} targetUrl
 * @param {object} [options]
 * @param {number} [redirectCount=0]
 * @returns {Promise<{statusCode: number, headers: object, data: Buffer}>}
 */
export function fetchUrl(targetUrl, options = {}, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      return reject(new Error('Too many HTTP redirects'));
    }

    const parsed = new URL(targetUrl);
    const client = parsed.protocol === 'http:' ? http : https;

    const reqOpts = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
      path: parsed.pathname + parsed.search,
      method: 'GET',
      headers: {
        'User-Agent': 'agy-context-updater',
        'Accept': 'application/json, text/plain, */*',
        ...(options.headers || {})
      },
      timeout: options.timeout || 6000
    };

    const req = client.request(reqOpts, res => {
      // Follow redirects (block HTTPS -> HTTP downgrade)
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
        let redirectTarget = res.headers.location;
        if (!redirectTarget.startsWith('http://') && !redirectTarget.startsWith('https://')) {
          redirectTarget = new URL(redirectTarget, targetUrl).toString();
        }
        const nextParsed = new URL(redirectTarget);
        if (parsed.protocol === 'https:' && nextParsed.protocol !== 'https:') {
          res.resume();
          return reject(new Error('Refusing insecure HTTPS -> HTTP redirect downgrade'));
        }
        res.resume();
        return resolve(fetchUrl(redirectTarget, options, redirectCount + 1));
      }

      const chunks = [];
      let settled = false;
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', err => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      res.on('aborted', () => {
        if (!settled) {
          settled = true;
          reject(new Error('Response aborted'));
        }
      });
      res.on('end', () => {
        if (!settled) {
          settled = true;
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            data: Buffer.concat(chunks)
          });
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Connection timeout (${reqOpts.timeout}ms)`));
    });
    req.end();
  });
}

/**
 * Downloads a file to local disk with redirect support
 * @param {string} url
 * @param {string} destPath
 * @param {Function} [onProgress]
 * @returns {Promise<void>}
 */
export async function downloadFile(url, destPath, onProgress, { expectedSha256 } = {}) {
  const dir = path.dirname(destPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const normalizedExpectedSha =
    typeof expectedSha256 === 'string' && /^[0-9a-f]{64}$/i.test(expectedSha256.trim())
      ? expectedSha256.trim().toLowerCase()
      : null;

  const followDownload = (targetUrl, redirectCount = 0) => {
    return new Promise((resolve, reject) => {
      if (redirectCount > 6) return reject(new Error('Too many download redirects'));

      const parsed = new URL(targetUrl);
      const client = parsed.protocol === 'http:' ? http : https;
      let settled = false;
      const fail = (err, fileStream = null, res = null) => {
        if (settled) return;
        settled = true;
        try { req.destroy(); } catch {}
        try { res?.destroy(); } catch {}
        try { fileStream?.destroy(); } catch {}
        try { fs.rmSync(destPath, { force: true }); } catch {}
        reject(err);
      };

      const req = client.request({
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers: { 'User-Agent': 'agy-context-updater' },
        timeout: 25000
      }, res => {
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
          let nextUrl = res.headers.location;
          if (!nextUrl.startsWith('http://') && !nextUrl.startsWith('https://')) {
            nextUrl = new URL(nextUrl, targetUrl).toString();
          }
          const nextParsed = new URL(nextUrl);
          if (parsed.protocol === 'https:' && nextParsed.protocol !== 'https:') {
            res.resume();
            settled = true;
            return reject(new Error('Refusing insecure HTTPS -> HTTP download redirect'));
          }
          res.resume();
          settled = true;
          return resolve(followDownload(nextUrl, redirectCount + 1));
        }

        if (res.statusCode !== 200) {
          res.resume();
          settled = true;
          return reject(new Error(`Download failed with HTTP ${res.statusCode}`));
        }

        const rawLen = res.headers['content-length'];
        const totalBytes = rawLen !== undefined ? parseInt(rawLen, 10) : 0;
        let downloadedBytes = 0;
        const hasher = normalizedExpectedSha ? crypto.createHash('sha256') : null;
        const fileStream = fs.createWriteStream(destPath);

        res.on('data', chunk => {
          downloadedBytes += chunk.length;
          if (hasher) hasher.update(chunk);
          if (onProgress && totalBytes > 0) {
            onProgress(Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)));
          }
        });

        res.on('aborted', () => fail(new Error('Download stream aborted'), fileStream, res));
        res.on('error', err => fail(err, fileStream, res));

        pipeline(res, fileStream, (err) => {
          if (settled) return;
          if (err) return fail(err, fileStream, res);
          if (res.complete === false) {
            return fail(new Error('Download connection closed prematurely'), fileStream, res);
          }
          if (Number.isFinite(totalBytes) && totalBytes > 0 && downloadedBytes !== totalBytes) {
            return fail(
              new Error(`Incomplete download (${downloadedBytes}/${totalBytes} bytes)`),
              fileStream,
              res
            );
          }
          if (hasher) {
            const actualSha = hasher.digest('hex');
            if (actualSha !== normalizedExpectedSha) {
              return fail(
                new Error(`SHA-256 verification failed: expected ${normalizedExpectedSha}, got ${actualSha}`),
                fileStream,
                res
              );
            }
          }
          settled = true;
          resolve();
        });
      });

      req.on('error', err => fail(err));
      req.on('timeout', () => fail(new Error('Download timeout')));
      req.end();
    });
  };

  return followDownload(url);
}

/**
 * Checks for latest updates from GitHub Releases API with graceful fallbacks
 * @returns {Promise<object>}
 */
export async function checkForUpdates() {
  const currentVersion = getLocalVersion();
  let latestVersion = currentVersion;
  let releaseName = `v${currentVersion}`;
  let changelog = '';
  let releaseDate = '';
  let downloadUrl = `https://github.com/${GITHUB_REPO}/archive/refs/heads/master.zip`;
  let htmlUrl = `https://github.com/${GITHUB_REPO}`;
  let expectedSha256 = null;

  // 1. Primary Channel: GitHub Releases API
  let apiSuccess = false;
  try {
    const res = await fetchUrl(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      timeout: 3500,
      headers: { 'Accept': 'application/vnd.github.v3+json' }
    });

    if (res.statusCode === 200) {
      const release = JSON.parse(stripBom(res.data.toString('utf8')));
      latestVersion = (release.tag_name || '').replace(/^v/, '');
      releaseName = release.name || release.tag_name || `v${latestVersion}`;
      changelog = release.body || '';
      releaseDate = release.published_at || '';
      htmlUrl = release.html_url || htmlUrl;

      // Check asset for zipball and SHA-256 digest if provided by GitHub Releases API
      const zipAsset = (release.assets || []).find(a => a.name.endsWith('.zip'));
      if (zipAsset && zipAsset.browser_download_url) {
        downloadUrl = zipAsset.browser_download_url;
        if (typeof zipAsset.digest === 'string' && zipAsset.digest.toLowerCase().startsWith('sha256:')) {
          const hexDigest = zipAsset.digest.slice('sha256:'.length).trim().toLowerCase();
          if (/^[0-9a-f]{64}$/.test(hexDigest)) {
            expectedSha256 = hexDigest;
          }
        }
      } else if (release.zipball_url) {
        downloadUrl = release.zipball_url;
      }
      apiSuccess = true;
    }
  } catch (err) {
    // Fallback to secondary CDN
  }

  // 2. Secondary Channel: Raw GitHub master -> jsDelivr fallback
  if (!apiSuccess) {
    const cdnCandidates = [
      `https://raw.githubusercontent.com/${GITHUB_REPO}/master/plugin.json`,
      `https://cdn.jsdelivr.net/gh/${GITHUB_REPO}@master/plugin.json`
    ];

    for (const cdnUrl of cdnCandidates) {
      try {
        const cdnRes = await fetchUrl(cdnUrl, { timeout: 3000 });
        if (cdnRes.statusCode === 200) {
          const remotePlugin = JSON.parse(stripBom(cdnRes.data.toString('utf8')));
          if (remotePlugin.version) {
            latestVersion = remotePlugin.version.replace(/^v/, '');
            releaseName = `v${latestVersion}`;
            downloadUrl = `https://github.com/${GITHUB_REPO}/archive/refs/heads/master.zip`;
            changelog = '常规性能提升与稳定性优化。';
            break;
          }
        }
      } catch (e) {}
    }
  }

  const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;

  return {
    hasUpdate,
    currentVersion,
    latestVersion,
    releaseName,
    releaseDate,
    changelog: changelog.trim() || '无详细更新说明。',
    downloadUrl,
    expectedSha256,
    htmlUrl
  };
}

/**
 * Extracts a ZIP archive using the operating system's native built-in utility
 * @param {string} zipPath
 * @param {string} destDir
 */
export function extractArchive(zipPath, destDir) {
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });

  if (process.platform === 'win32') {
    // Windows 10 (1803+) includes tar.exe by default
    try {
      cp.execFileSync('tar.exe', ['-xf', zipPath, '-C', destDir], { timeout: 15000, windowsHide: true });
      return;
    } catch (e) {
      // Fallback to PowerShell Expand-Archive
      const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
      cp.execFileSync('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-Command',
        `Expand-Archive -LiteralPath ${psQuote(zipPath)} -DestinationPath ${psQuote(destDir)} -Force`
      ], { timeout: 30000, windowsHide: true });
    }
  } else {
    // macOS / Linux: native unzip
    cp.execFileSync('unzip', ['-q', '-o', zipPath, '-d', destDir], { timeout: 15000 });
  }
}

const RUNTIME_ALLOWED_DIRS = new Set([
  'assets',
  'mcp-app',
  'sidecars',
  'sidecars/context-panel',
  'scripts'
]);

const RUNTIME_ALLOWED_FILES = new Set([
  'plugin.json',
  'mcp_config.json',
  'LICENSE',
  'README.md',
  'install.sh',
  'install.ps1',
  'uninstall.sh',
  'uninstall.ps1',
  'assets/logo.svg',
  'assets/theme.css',
  'mcp-app/dashboard.html',
  'sidecars/context-panel/index.html',
  'sidecars/context-panel/sidecar.css',
  'sidecars/context-panel/server.mjs',
  'sidecars/context-panel/sidecar.json'
]);

function isRuntimeAllowedPath(relPath, isDir) {
  if (isDir) return RUNTIME_ALLOWED_DIRS.has(relPath);
  if (RUNTIME_ALLOWED_FILES.has(relPath)) return true;
  if (process.platform === 'win32' && relPath === 'scripts/native-token-scanner.ps1') {
    return true;
  }
  if (relPath.startsWith('scripts/')) {
    const base = relPath.slice('scripts/'.length);
    if (!base.includes('/') && base.endsWith('.mjs') && !base.startsWith('build-') && !base.endsWith('.test.mjs')) {
      return true;
    }
  }
  return false;
}

/**
 * Recursively copies directory contents, skipping symlinks and filtering to runtime whitelist when runtimeOnly=true.
 * @param {string} src
 * @param {string} dest
 * @param {{ runtimeOnly?: boolean, relBase?: string }} [options]
 */
export function copyDirSync(src, dest, { runtimeOnly = false, relBase = '' } = {}) {
  try {
    if (fs.lstatSync(dest).isSymbolicLink()) {
      throw new Error(`Refusing to copy into symbolic link: ${dest}`);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });

  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (
      entry.name === '.git' ||
      entry.name === '.update_tmp' ||
      entry.name === '__pycache__' ||
      entry.name === '.DS_Store' ||
      entry.name.endsWith('.pyc')
    ) {
      continue;
    }

    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (runtimeOnly && !isRuntimeAllowedPath(relPath, entry.isDirectory())) {
      continue;
    }

    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    try {
      if (fs.lstatSync(destPath).isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symbolic link: ${destPath}`);
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath, { runtimeOnly, relBase: relPath });
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function pruneNewlyCreatedInRollback(backupDir, targetDir, errors) {
  let entries = [];
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true });
  } catch (err) {
    errors.push(`${targetDir}: ${err.message}`);
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const tPath = path.join(targetDir, entry.name);
    const bPath = path.join(backupDir, entry.name);
    if (!fs.existsSync(bPath)) {
      try {
        fs.rmSync(tPath, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      } catch (err) {
        errors.push(`remove ${tPath}: ${err.message}`);
      }
    } else if (entry.isDirectory()) {
      let bStat = null;
      try { bStat = fs.lstatSync(bPath); } catch {}
      if (bStat && bStat.isDirectory()) {
        pruneNewlyCreatedInRollback(bPath, tPath, errors);
      }
    }
  }
}

function restoreBackedUpTree(backupDir, targetDir, errors) {
  try {
    if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
  } catch (err) {
    errors.push(`mkdir ${targetDir}: ${err.message}`);
    return;
  }
  let entries = [];
  try {
    entries = fs.readdirSync(backupDir, { withFileTypes: true });
  } catch (err) {
    errors.push(`readdir ${backupDir}: ${err.message}`);
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const bPath = path.join(backupDir, entry.name);
    const tPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      restoreBackedUpTree(bPath, tPath, errors);
    } else if (entry.isFile()) {
      try {
        fs.copyFileSync(bPath, tPath);
      } catch (err) {
        errors.push(`restore ${tPath}: ${err.message}`);
      }
    }
  }
}

/**
 * Rolls back criticalItems from backupDir into targetRoot, deleting newly created files
 * and tolerating locked Windows files so remaining files still recover.
 */
export function rollbackPluginFiles(backupDir, targetRoot, criticalItems) {
  const errors = [];
  for (const item of criticalItems) {
    const bSrc = path.join(backupDir, item);
    const rDest = path.join(targetRoot, item);
    if (!fs.existsSync(bSrc)) {
      if (fs.existsSync(rDest)) {
        try {
          fs.rmSync(rDest, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
        } catch (err) {
          errors.push(`remove ${rDest}: ${err.message}`);
        }
      }
      continue;
    }
    let bStat = null;
    try { bStat = fs.lstatSync(bSrc); } catch (err) { errors.push(err.message); continue; }
    if (bStat.isDirectory()) {
      if (fs.existsSync(rDest)) {
        pruneNewlyCreatedInRollback(bSrc, rDest, errors);
      }
      restoreBackedUpTree(bSrc, rDest, errors);
    } else if (bStat.isFile()) {
      try {
        fs.copyFileSync(bSrc, rDest);
      } catch (err) {
        errors.push(`restore ${rDest}: ${err.message}`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function sendLsJsonRpc(cand, methodName, bodyObj, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const client = cand.protocol === 'https' ? https : http;
    const payload = JSON.stringify(bodyObj);
    const req = client.request({
      hostname: '127.0.0.1',
      port: cand.port,
      path: `/exa.language_server_pb.LanguageServerService/${methodName}`,
      method: 'POST',
      rejectUnauthorized: false,
      timeout: timeoutMs,
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': cand.csrf,
        'Content-Length': Buffer.byteLength(payload)
      }
    }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 300);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.write(payload);
    req.end();
  });
}

function spawnDetachedSidecarRpcSequence(cand, actions, delayBetweenMs = 600, pendingFlagPath = '') {
  const helperCode = `
    const fs = require('fs');
    const http = require('http');
    const https = require('https');
    const cfg = JSON.parse(process.env.AGY_RELOAD_CFG || '{}');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const call = (method, body) => new Promise((resolve) => {
      const client = cfg.protocol === 'https' ? https : http;
      const payload = JSON.stringify(body);
      const req = client.request({
        hostname: '127.0.0.1',
        port: cfg.port,
        path: '/exa.language_server_pb.LanguageServerService/' + method,
        method: 'POST',
        rejectUnauthorized: false,
        timeout: 3000,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': cfg.csrf || '',
          'Content-Length': Buffer.byteLength(payload)
        }
      }, (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300); });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
      req.write(payload);
      req.end();
    });
    (async () => {
      await sleep(150);
      for (let i = 0; i < (cfg.steps || []).length; i++) {
        const s = cfg.steps[i];
        let ok = await call(s.method, s.body);
        if (!ok && s.fallbackBody) {
          ok = await call(s.method, s.fallbackBody);
        }
        if (ok && s.clearPendingFlag && cfg.pendingFlagPath) {
          try { if (fs.existsSync(cfg.pendingFlagPath)) fs.unlinkSync(cfg.pendingFlagPath); } catch {}
        }
        if (i + 1 < cfg.steps.length && s.waitMs) await sleep(s.waitMs);
      }
    })().catch(() => {});
  `;

  try {
    const child = cp.spawn(process.execPath, ['-e', helperCode], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        AGY_RELOAD_CFG: JSON.stringify({
          port: cand.port,
          protocol: cand.protocol || 'http',
          csrf: cand.csrf || '',
          pendingFlagPath: pendingFlagPath || '',
          steps: actions.map((a, idx) => ({
            ...a,
            waitMs: idx + 1 < actions.length ? (a.waitMs ?? delayBetweenMs) : 0
          }))
        })
      }
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Refreshes MCP servers via Antigravity Connect-RPC.
 * Tries full config rescan `{}` first so newly re-added plugins (e.g. after uninstall -> install)
 * re-register mcp_config.json, then falls back to targeted serverName refresh.
 */
export async function refreshMcpServerViaLs(cand) {
  if (!cand?.port || !cand?.csrf) return false;
  if (await sendLsJsonRpc(cand, 'RefreshMcpServers', {})) {
    return true;
  }
  return sendLsJsonRpc(cand, 'RefreshMcpServers', { serverName: 'agy-context_dashboard' });
}

/**
 * Restarts (or stops) Sidecar & MCP App services via Antigravity Connect-RPC.
 * Always runs ManageSidecar BEFORE RefreshMcpServers so MCP restart never interrupts Sidecar reload.
 * Safe to invoke from inside the Sidecar process itself (detaches DISABLE->ENABLE->RefreshMcpServers)
 * and from mcp-app-server (falls back to /api/plugin/reload when ManageSidecar is unavailable).
 */
export async function restartSidecarService({ allowSelfRespawn = true, mode = 'restart', skipMcp = false } = {}) {
  const serverScript = path.join(PLUGIN_ROOT, 'sidecars', 'context-panel', 'server.mjs');
  const normPath = (p) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  const isSidecarProcess = normPath(process.argv[1] || '') === normPath(serverScript);

  const auth = await getLanguageServerAuth(true);
  const rawCandidates = auth?.candidates?.length
    ? auth.candidates
    : (auth?.port ? [{ port: auth.port, protocol: auth.protocol || 'http', csrf: auth.csrf || '' }] : []);
  const candidates = rawCandidates.filter(c => c && c.port && c.csrf);

  let mcpRefreshed = false;
  let sidecarManaged = false;

  if (mode === 'refresh-mcp') {
    for (const cand of candidates) {
      try {
        if (await refreshMcpServerViaLs(cand)) {
          clearPendingMcpRefreshSafe();
          return true;
        }
      } catch {}
    }
    return false;
  }

  if (mode === 'stop') {
    for (const cand of candidates) {
      try {
        if (!sidecarManaged) {
          const d1 = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_DISABLE' });
          const d2 = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context', action: 'SIDECAR_ACTION_DISABLE' });
          if (d1 || d2) sidecarManaged = true;
        }
        if (!skipMcp && !mcpRefreshed) {
          if (await refreshMcpServerViaLs(cand)) mcpRefreshed = true;
        }
        if (sidecarManaged && (skipMcp || mcpRefreshed)) break;
      } catch {}
    }
    if (!sidecarManaged && !isSidecarProcess) {
      const bridged = await callSidecarBridge('/api/plugin/reload', {
        method: 'POST',
        body: { mode: 'stop', skipMcp: Boolean(skipMcp || mcpRefreshed) },
        timeoutMs: 4000
      });
      if (bridged.ok && bridged.data?.success) {
        sidecarManaged = true;
      }
    }
    return sidecarManaged || mcpRefreshed;
  }

  // mode === 'restart'
  if (!skipMcp) {
    markPendingMcpRefreshSafe();
  }

  if (isSidecarProcess) {
    const pendingFlagPath = getPendingMcpRefreshPathSafe();
    for (const cand of candidates) {
      try {
        const probeOk = await sendLsJsonRpc(cand, 'ManageSidecar', {
          sidecarId: 'agy-context/context-panel',
          action: 'SIDECAR_ACTION_ENABLE'
        });
        if (!probeOk) continue;

        const steps = [
          { method: 'ManageSidecar', body: { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_DISABLE' }, waitMs: 650 },
          { method: 'ManageSidecar', body: { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_ENABLE' }, waitMs: 400 }
        ];
        if (!skipMcp) {
          steps.push({
            method: 'RefreshMcpServers',
            body: {},
            fallbackBody: { serverName: 'agy-context_dashboard' },
            clearPendingFlag: true
          });
        }
        sidecarManaged = spawnDetachedSidecarRpcSequence(cand, steps, 650, pendingFlagPath);
        if (sidecarManaged) {
          return true;
        }
      } catch {}
    }

    if (!skipMcp) {
      for (const cand of candidates) {
        try {
          if (await refreshMcpServerViaLs(cand)) {
            mcpRefreshed = true;
            clearPendingMcpRefreshSafe();
            break;
          }
        } catch {}
      }
    }

    // When ManageSidecar RPC didn't handle restart, exit cleanly so Antigravity's
    // Sidecar supervisor ("restart_policy": "always") respawns with fresh code.
    if (allowSelfRespawn && !sidecarManaged) {
      setTimeout(() => {
        process.exit(0);
      }, 120);
      return true;
    }

    return mcpRefreshed || sidecarManaged;
  }

  // Running outside Sidecar (e.g. mcp-app-server.mjs with allowSelfRespawn: false):
  // Pass 1: Restart Sidecar via ManageSidecar BEFORE RefreshMcpServers can kill mcp-app-server.
  let preferredCand = null;
  for (const cand of candidates) {
    try {
      const disabled = await sendLsJsonRpc(cand, 'ManageSidecar', {
        sidecarId: 'agy-context/context-panel',
        action: 'SIDECAR_ACTION_DISABLE'
      });
      if (disabled) {
        await new Promise(r => setTimeout(r, 650));
      }
      const enabled = await sendLsJsonRpc(cand, 'ManageSidecar', {
        sidecarId: 'agy-context/context-panel',
        action: 'SIDECAR_ACTION_ENABLE'
      });
      if (disabled || enabled) {
        sidecarManaged = true;
        preferredCand = cand;
        break;
      }
    } catch {}
  }

  // Fallback to authenticated Sidecar HTTP reload bridge if ManageSidecar failed across all candidates
  if (!sidecarManaged) {
    const bridged = await callSidecarBridge('/api/plugin/reload', {
      method: 'POST',
      body: { mode: 'restart', skipMcp: true },
      timeoutMs: 4000
    });
    if (bridged.ok && bridged.data?.success) {
      sidecarManaged = true;
    }
  }

  // Pass 2: Refresh MCP servers AFTER Sidecar reload has been initiated
  if (!skipMcp) {
    const orderedCandidates = preferredCand
      ? [preferredCand, ...candidates.filter(c => c !== preferredCand)]
      : candidates;
    for (const cand of orderedCandidates) {
      try {
        if (await refreshMcpServerViaLs(cand)) {
          mcpRefreshed = true;
          clearPendingMcpRefreshSafe();
          break;
        }
      } catch {}
    }
  }

  return sidecarManaged || mcpRefreshed;
}

/**
 * Invoked by install/uninstall scripts (both inside Antigravity and from external terminals)
 * to restart or stop Sidecar + MCP App services reliably.
 * @param {{ mode?: 'restart'|'stop', waitForSidecarMs?: number, skipMcp?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, method?: string, sidecarOk?: boolean, mcpOk?: boolean, reason?: string }>}
 */
export async function reloadPluginServices({ mode = 'restart', waitForSidecarMs = 0, skipMcp = false } = {}) {
  if (mode === 'restart' && !skipMcp) {
    markPendingMcpRefreshSafe();
  }

  const auth = await getLanguageServerAuth(true);
  const rawCandidates = auth?.candidates?.length
    ? auth.candidates
    : (auth?.port ? [{ port: auth.port, protocol: auth.protocol || 'http', csrf: auth.csrf || '' }] : []);
  const candidates = rawCandidates.filter(c => c && c.port && c.csrf);

  let mcpOk = false;
  let sidecarOk = false;

  for (const cand of candidates) {
    try {
      if (mode === 'stop') {
        if (!sidecarOk) {
          const d1 = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_DISABLE' });
          const d2 = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context', action: 'SIDECAR_ACTION_DISABLE' });
          if (d1 || d2) sidecarOk = true;
        }
        if (!skipMcp && !mcpOk) {
          if (await refreshMcpServerViaLs(cand)) mcpOk = true;
        }
        if (sidecarOk && (skipMcp || mcpOk)) break;
      } else {
        if (!sidecarOk) {
          const disabled = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_DISABLE' });
          if (disabled) {
            await new Promise(r => setTimeout(r, 650));
          }
          const enabled = await sendLsJsonRpc(cand, 'ManageSidecar', { sidecarId: 'agy-context/context-panel', action: 'SIDECAR_ACTION_ENABLE' });
          if (enabled || disabled) sidecarOk = true;
        }
        if (!skipMcp && !mcpOk) {
          if (await refreshMcpServerViaLs(cand)) {
            mcpOk = true;
            clearPendingMcpRefreshSafe();
          }
        }
        if (sidecarOk && (skipMcp || mcpOk)) break;
      }
    } catch {}
  }

  const usedLsRpc = sidecarOk || mcpOk;

  // If LS RPC couldn't reach Sidecar or couldn't refresh MCP, ask running Sidecar bridge to finish the job
  if (!sidecarOk || (!skipMcp && !mcpOk)) {
    const bridged = await callSidecarBridge('/api/plugin/reload', {
      method: 'POST',
      body: { mode, skipMcp: Boolean(skipMcp || mcpOk) },
      timeoutMs: 4000
    });
    if (bridged.ok && bridged.data?.success) {
      return {
        ok: true,
        method: usedLsRpc ? 'ls-rpc+sidecar-bridge' : 'sidecar-bridge',
        sidecarOk: true,
        mcpOk: Boolean(mcpOk || (!skipMcp && (bridged.data.mcpRefreshed ?? true)))
      };
    }
  }

  if (usedLsRpc) {
    return { ok: true, method: 'ls-rpc', sidecarOk, mcpOk };
  }

  // After uninstall -> install, Antigravity's directory watcher takes a moment to respawn Sidecar.
  // Poll for the new runtime descriptor and trigger non-destructive MCP refresh via the Sidecar bridge.
  const waitBudgetMs = Math.max(0, Number(waitForSidecarMs) || 0);
  if (mode === 'restart' && waitBudgetMs > 0) {
    const deadline = Date.now() + waitBudgetMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      if (!readSidecarRuntimeSafe()) continue;
      const bridged = await callSidecarBridge('/api/plugin/reload', {
        method: 'POST',
        body: { mode: 'refresh-mcp' },
        timeoutMs: 4000
      });
      if (bridged.ok && bridged.data?.success) {
        clearPendingMcpRefreshSafe();
        return {
          ok: true,
          method: 'sidecar-bridge-delayed',
          sidecarOk: true,
          mcpOk: true
        };
      }
    }
  }

  return { ok: false, reason: 'ls_unreachable' };
}

/**
 * Executes a full atomic one-click update workflow
 * @param {Function} [onProgress]
 * @param {{ allowSelfRespawn?: boolean }} [options]
 * @returns {Promise<{success: boolean, message: string, oldVersion: string, newVersion: string}>}
 */
let updateInFlight = false;

export async function applyOneClickUpdate(onProgress = () => {}, { allowSelfRespawn = true } = {}) {
  if (updateInFlight) {
    throw new Error('当前已有升级任务正在执行，请勿重复操作');
  }
  updateInFlight = true;

  // Use a unique per-run directory under system temp so Antigravity's plugin watcher
  // never holds handles inside our working dir and Windows DELETE_PENDING paths never collide.
  const tmpDir = path.join(os.tmpdir(), `agy-context-update-${process.pid}-${Date.now()}`);
  const zipPath = path.join(tmpDir, 'package.zip');
  const extractDir = path.join(tmpDir, 'extracted');
  const backupDir = path.join(tmpDir, 'backup');

  try {
    const currentVersion = getLocalVersion();
    const updateInfo = await checkForUpdates();

    if (!updateInfo.downloadUrl || !/^https:\/\//i.test(updateInfo.downloadUrl)) {
      throw new Error('未找到有效的 HTTPS 更新包下载地址');
    }

    fs.mkdirSync(tmpDir, { recursive: true });

    // 1. Download (official GitHub HTTPS only — never route privileged plugin code through unverified proxies)
    onProgress({ stage: 'downloading', percent: 10, message: '正在从 GitHub 下载最新版本...' });
    try {
      await downloadFile(
        updateInfo.downloadUrl,
        zipPath,
        p => {
          onProgress({ stage: 'downloading', percent: Math.round(10 + p * 0.5), message: `下载中 (${p}%)...` });
        },
        { expectedSha256: updateInfo.expectedSha256 || undefined }
      );
    } catch (err) {
      throw new Error(`下载更新失败: ${err.message}（可手动前往 ${updateInfo.htmlUrl} 下载）`);
    }

    // 2. Extract
    onProgress({ stage: 'extracting', percent: 65, message: '正在解压并校验安装包...' });
    extractArchive(zipPath, extractDir);

    // Locate extracted source directory (skip top-level wrapper if exists)
    let sourceDir = extractDir;
    const items = fs.readdirSync(extractDir);
    for (const item of items) {
      const candidate = path.join(extractDir, item);
      if (fs.statSync(candidate).isDirectory() && fs.existsSync(path.join(candidate, 'plugin.json'))) {
        sourceDir = candidate;
        break;
      }
    }

    if (!fs.existsSync(path.join(sourceDir, 'plugin.json'))) {
      throw new Error('更新包损坏：未找到核心配置文件 plugin.json');
    }

    // Read new version from extracted bundle
    const newPluginData = JSON.parse(stripBom(fs.readFileSync(path.join(sourceDir, 'plugin.json'), 'utf8')));
    const newVersion = newPluginData.version || updateInfo.latestVersion;

    // 3. Backup current files
    onProgress({ stage: 'installing', percent: 80, message: '备份当前版本并原子覆写...' });
    fs.mkdirSync(backupDir, { recursive: true });
    const criticalItems = [
      'scripts', 'sidecars', 'mcp-app', 'assets',
      'plugin.json', 'mcp_config.json', 'LICENSE',
      'install.sh', 'install.ps1', 'uninstall.sh', 'uninstall.ps1', 'README.md'
    ];
    for (const item of criticalItems) {
      const src = path.join(PLUGIN_ROOT, item);
      if (fs.existsSync(src)) {
        const dest = path.join(backupDir, item);
        const st = fs.lstatSync(src);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          copyDirSync(src, dest);
        } else if (st.isFile()) {
          fs.copyFileSync(src, dest);
        }
      }
    }

    // 4. Overwrite with new files (trim dev-only files when updating an installed runtime bundle)
    const isDevRepo = fs.existsSync(path.join(PLUGIN_ROOT, '.git'));
    try {
      copyDirSync(sourceDir, PLUGIN_ROOT, { runtimeOnly: !isDevRepo });
    } catch (err) {
      // Rollback from backup on error (delete newly created files & tolerate locked Windows files)
      const rb = rollbackPluginFiles(backupDir, PLUGIN_ROOT, criticalItems);
      const rbSuffix = rb.ok ? '' : `；部分锁定文件未回滚: ${rb.errors.join('; ')}`;
      throw new Error(`文件更新失败，已安全回滚${rbSuffix}: ${err.message}`);
    }

    // 4.1 Clean obsolete directories & dead files from older versions (including legacy PLUGIN_ROOT/.update_tmp)
    const obsoletePaths = [
      '.update_tmp',
      'rules',
      'skills',
      path.join('scripts', 'agy-patch.py'),
      path.join('sidecars', 'context-panel', 'scripts'),
      path.join('scripts', '__pycache__'),
      path.join('mcp-app', 'vendor', 'ext-apps.mjs'),
      path.join('scripts', 'build-artifact.mjs'),
      path.join('assets', 'logo.png')
    ];
    if (!isDevRepo) {
      obsoletePaths.push(
        path.join('mcp-app', 'src'),
        path.join('mcp-app', 'vendor'),
        path.join('scripts', 'build-mcp-app.mjs'),
        path.join('assets', 'preview.jpg'),
        path.join('assets', 'preview-modal.jpg'),
        path.join('assets', 'logo-readme.svg')
      );
    }
    for (const obs of obsoletePaths) {
      const obsPath = path.join(PLUGIN_ROOT, obs);
      if (fs.existsSync(obsPath)) {
        try { fs.rmSync(obsPath, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); } catch (_) {}
      }
    }

    // 5. Trigger Restart
    onProgress({ stage: 'restarting', percent: 95, message: '正在热重载后台服务...' });
    setTimeout(() => {
      restartSidecarService({ allowSelfRespawn }).catch(() => {});
    }, 800);

    return {
      success: true,
      message: `已成功升级至 v${newVersion}`,
      oldVersion: currentVersion,
      newVersion
    };
  } finally {
    updateInFlight = false;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (_) {}
  }
}
