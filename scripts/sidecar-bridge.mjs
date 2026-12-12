/**
 * @fileoverview Local runtime bridge between the MCP App server and this plugin's
 * running Sidecar daemon via a 0o600 runtime descriptor in plugin_data.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';

function getPluginDataDir() {
  const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(appDataDir, 'plugin_data', 'agy-context');
}

export function getSidecarRuntimePath() {
  return path.join(getPluginDataDir(), 'sidecar-runtime.json');
}

export function getPendingMcpRefreshPath() {
  return path.join(getPluginDataDir(), 'pending-mcp-refresh.flag');
}

export function markPendingMcpRefresh() {
  const flagPath = getPendingMcpRefreshPath();
  const dir = path.dirname(flagPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(dir, 0o700); } catch {}
    }
  }
  fs.writeFileSync(flagPath, `${new Date().toISOString()}\n`, { encoding: 'utf8', mode: 0o600 });
  return flagPath;
}

export function hasPendingMcpRefresh() {
  try {
    return fs.existsSync(getPendingMcpRefreshPath());
  } catch {
    return false;
  }
}

export function clearPendingMcpRefresh() {
  const flagPath = getPendingMcpRefreshPath();
  try {
    if (fs.existsSync(flagPath)) {
      fs.unlinkSync(flagPath);
      return true;
    }
  } catch {}
  return false;
}

export function writeSidecarRuntime({ port, host = '127.0.0.1', token = '' }) {
  const runtimePath = getSidecarRuntimePath();
  const dir = path.dirname(runtimePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(dir, 0o700); } catch {}
    }
  }

  const nowIso = new Date().toISOString();
  const payload = {
    pid: process.pid,
    host: String(host || '127.0.0.1'),
    port: Number(port),
    token: String(token || ''),
    startedAt: nowIso,
    updatedAt: nowIso
  };
  const tmpPath = `${runtimePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, runtimePath);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(runtimePath, 0o600); } catch {}
    }
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
    throw err;
  }
  return payload;
}

export function removeSidecarRuntime() {
  const runtimePath = getSidecarRuntimePath();
  try {
    if (!fs.existsSync(runtimePath)) return false;
    const raw = fs.readFileSync(runtimePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && Number(parsed.pid) === process.pid) {
      fs.unlinkSync(runtimePath);
      return true;
    }
  } catch {}
  return false;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readSidecarRuntime() {
  const runtimePath = getSidecarRuntimePath();
  try {
    if (!fs.existsSync(runtimePath)) return null;
    const raw = fs.readFileSync(runtimePath, 'utf8');
    const parsed = JSON.parse(raw);
    const port = Number(parsed?.port);
    const pid = Number(parsed?.pid);
    const host = String(parsed?.host || '127.0.0.1');
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    if (!isPidAlive(pid)) return null;
    if (host !== '127.0.0.1' && host !== 'localhost') return null;
    return {
      pid,
      host,
      port,
      token: String(parsed?.token || ''),
      startedAt: parsed?.startedAt || null,
      updatedAt: parsed?.updatedAt || null
    };
  } catch {
    return null;
  }
}

export function callSidecarApi(apiPath, { method = 'GET', body = null, timeoutMs = 4500 } = {}) {
  const rt = readSidecarRuntime();
  if (!rt) return Promise.resolve(null);

  return new Promise((resolve) => {
    const reqMethod = String(method || 'GET').toUpperCase();
    const payloadStr = body !== null && body !== undefined ? JSON.stringify(body) : null;
    const headers = {};
    if (rt.token) {
      headers['X-Sidecar-Token'] = rt.token;
    }
    if (payloadStr !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payloadStr, 'utf8'));
    }

    const req = http.request({
      hostname: rt.host,
      port: rt.port,
      path: apiPath,
      method: reqMethod,
      timeout: timeoutMs,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          resolve(null);
          return;
        }
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(text ? JSON.parse(text) : {});
        } catch {
          resolve(null);
        }
      });
    });

    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    if (payloadStr !== null) {
      req.write(payloadStr);
    }
    req.end();
  });
}
