/**
 * @fileoverview Local runtime bridge between the MCP App server and this plugin's
 * running Sidecar daemon via a 0o600 runtime descriptor in plugin_data.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

function getPluginDataDir() {
  if (process.env.AGY_CONTEXT_PLUGIN_DATA_DIR) {
    return path.resolve(process.env.AGY_CONTEXT_PLUGIN_DATA_DIR);
  }
  const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(appDataDir, 'plugin_data', 'agy-context');
}

function ensurePrivateDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dir, 0o700); } catch {}
  }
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
  ensurePrivateDir(dir);
  fs.writeFileSync(flagPath, `${new Date().toISOString()}\n`, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try { fs.chmodSync(flagPath, 0o600); } catch {}
  }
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
  ensurePrivateDir(dir);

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

export function callSidecarApiDetailed(apiPath, opts = {}) {
  const {
    method = 'GET',
    body = null,
    timeoutMs = 4500,
    headers: extraHeaders = {}
  } = opts || {};

  const rt = readSidecarRuntime();
  if (!rt) {
    return Promise.resolve({
      ok: false,
      status: 0,
      data: null,
      error: 'Sidecar runtime not available',
      networkError: true
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    const reqMethod = String(method || 'GET').toUpperCase();
    const hasBody = body !== null && body !== undefined;
    const payloadStr = hasBody ? JSON.stringify(body) : null;
    const headers = {};
    if (extraHeaders && typeof extraHeaders === 'object') {
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (v !== undefined && v !== null) {
          headers[k] = String(v);
        }
      }
    }
    const hasHeader = (name) => Object.keys(headers).some((k) => k.toLowerCase() === name.toLowerCase());
    if (rt.token && !hasHeader('x-sidecar-token')) {
      headers['X-Sidecar-Token'] = rt.token;
    }
    if ((reqMethod === 'POST' || hasBody) && !hasHeader('content-type')) {
      headers['Content-Type'] = 'application/json';
    }
    if (payloadStr !== null) {
      headers['Content-Length'] = String(Buffer.byteLength(payloadStr, 'utf8'));
    } else if (reqMethod === 'POST' && !hasHeader('content-length')) {
      headers['Content-Length'] = '0';
    }

    const req = http.request({
      hostname: rt.host,
      port: rt.port,
      path: apiPath,
      method: reqMethod,
      timeout: timeoutMs,
      headers
    }, (res) => {
      const status = Number(res.statusCode) || 0;
      const chunks = [];
      let totalBytes = 0;

      res.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          req.destroy();
          finish({
            ok: false,
            status,
            data: null,
            error: 'Sidecar response exceeded 16 MB limit',
            networkError: false
          });
          return;
        }
        chunks.push(chunk);
      });

      res.on('error', (err) => {
        finish({
          ok: false,
          status,
          data: null,
          error: err?.message || 'Sidecar response stream error',
          networkError: true
        });
      });

      res.on('close', () => {
        if (!settled && !res.complete) {
          finish({
            ok: false,
            status,
            data: null,
            error: 'Sidecar response connection closed prematurely',
            networkError: true
          });
        }
      });

      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = {};
        let parseErr = null;
        if (text) {
          try {
            parsed = JSON.parse(text);
          } catch (err) {
            parseErr = err;
            parsed = null;
          }
        }

        if (status < 200 || status >= 300) {
          const errMsg = (parsed && typeof parsed === 'object' && (parsed.error || parsed.message))
            ? String(parsed.error || parsed.message)
            : (text ? text.slice(0, 300) : `HTTP ${status}`);
          finish({
            ok: false,
            status,
            data: parsed,
            error: errMsg,
            networkError: false
          });
          return;
        }

        if (parseErr) {
          finish({
            ok: false,
            status,
            data: null,
            error: `Invalid JSON response: ${parseErr.message}`,
            networkError: false
          });
          return;
        }

        finish({
          ok: true,
          status,
          data: parsed,
          error: null,
          networkError: false
        });
      });
    });

    req.on('error', (err) => {
      finish({
        ok: false,
        status: 0,
        data: null,
        error: err?.message || 'Sidecar request failed',
        networkError: true
      });
    });
    req.on('timeout', () => {
      req.destroy();
      finish({
        ok: false,
        status: 0,
        data: null,
        error: `Sidecar request timeout after ${timeoutMs}ms`,
        networkError: true
      });
    });
    if (payloadStr !== null) {
      req.write(payloadStr);
    }
    req.end();
  });
}

export async function callSidecarApi(apiPath, opts = {}) {
  const res = await callSidecarApiDetailed(apiPath, opts);
  return res.ok ? res.data : null;
}
